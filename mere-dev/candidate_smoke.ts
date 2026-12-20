import { createHash } from "node:crypto";
import { basename, join, relative } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { pathToFileURL } from "node:url";
import { z } from "npm:zod@4.1.12";
import { findOutputDir, parseFingerprint } from "./lib/build.ts";
import { discardTree as discardBuildRoot } from "./lib/discard.ts";
import { runCommand } from "./lib/runner.ts";
import { parseRecipe } from "./lib/kdl.ts";

const absolute = z.string().startsWith("/");
const sha = z.string().regex(/^[0-9a-f]{64}$/);
const recipeName = z.string().regex(
  /^[a-z0-9][a-z0-9._+-]*\/[a-z0-9][a-z0-9._+-]*$/,
);
const packageName = z.string().regex(/^[a-z0-9][a-z0-9._+-]*$/);
const inspected = z.object({
  checkoutPath: absolute,
  mereBinaryPath: absolute,
  mereBinarySha256: sha,
  recipe: recipeName,
  recipeDir: absolute,
  recipeSha256: sha,
  declarationSha256: sha,
  /** Every package the recipe builds; the declaration has one check for each. */
  packages: z.array(packageName).min(1),
  /** Public packages the declaration adds to the guest profile, such as a shell. */
  tools: z.array(packageName).optional(),
});
/** One package of the candidate build and its archive. */
const candidateArchive = z.object({
  package: packageName,
  archive: absolute,
  archiveSha256: sha,
});
const smokeArtifact = z.object({
  workspace: absolute,
  repository: absolute,
  publicKey: absolute,
  versionRelease: z.string(),
  /** Every package of the build, each installed and checked by the smoke test. */
  packages: z.array(candidateArchive).min(1),
});
const candidate = smokeArtifact.extend({ signingHomeRemoved: z.literal(true) });
const inspectionArgs = inspected.pick({
  checkoutPath: true,
  mereBinaryPath: true,
  recipe: true,
});
const installPlan = z.object({
  mode: z.enum(["qemu", "shell"]),
  input: inspected.optional(),
  built: smokeArtifact.optional(),
});
const planArgs = z.object({
  checkoutPath: absolute,
  recipe: recipeName,
  repository: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/),
  legacyPackages: z.array(packageName),
  legacyArgv: z.array(z.string().min(1)),
  build: z.object({
    recipe: recipeName,
    recipePath: absolute,
    ok: z.literal(true),
    mereRoot: absolute,
    mereBinaryPath: absolute.optional(),
    version: z.string(),
    release: z.number().int().nonnegative(),
    outputs: z.array(
      z.object({ fileName: z.string(), package: packageName, sha256: sha }),
    ),
  }),
});
const preflightArgs = z.object({
  checkoutPath: absolute,
  recipe: recipeName,
  legacyPackages: z.array(packageName),
  legacyArgv: z.array(z.string().min(1)),
});
const smokePreflight = z.object({
  recipe: recipeName,
  mode: z.enum(["declared", "legacy"]),
  legacyPackages: z.array(packageName),
  legacyArgv: z.array(z.string().min(1)),
});

type Context = {
  signal?: AbortSignal;
  logger?: { info(message: string, values: Record<string, unknown>): void };
  writeResource(
    spec: string,
    name: string,
    attributes: unknown,
  ): Promise<unknown>;
};

const PATH = "/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin";

async function digest(path: string): Promise<string> {
  const hash = createHash("sha256");
  const file = await Deno.open(path);
  for await (const chunk of file.readable) hash.update(chunk);
  return hash.digest("hex");
}

async function sameInputs(input: z.infer<typeof inspected>) {
  if (
    await digest(input.mereBinaryPath) !== input.mereBinarySha256 ||
    await digest(join(input.recipeDir, "recipe.kdl")) !== input.recipeSha256 ||
    await digest(join(input.recipeDir, "smoke.json")) !==
      input.declarationSha256
  ) {
    throw new Error(
      "Mere binary, recipe or smoke declaration changed after inspection; start a new run",
    );
  }
}

async function execute(
  command: string,
  args: string[],
  home: string,
  logs: string,
  step: string,
  timeoutMs: number,
  context: Context,
): Promise<void> {
  const result = await runCommand(command, args, {
    cwd: home,
    clearEnv: true,
    isolatedProcessGroup: true,
    env: {
      PATH,
      HOME: home,
      LC_ALL: "C",
      QEMU_DISK_SIZE: "768M",
      QEMU_TIMEOUT: "180",
    },
    logPaths: {
      stdout: join(logs, `${step}.stdout.log`),
      stderr: join(logs, `${step}.stderr.log`),
    },
    maxOutputBytes: 4096,
    timeoutMs,
    signal: context.signal,
  }).catch((error: unknown) => {
    throw new Error(
      `${step} interrupted or could not run (logs: ${logs}): ${String(error)}`,
      { cause: error },
    );
  });
  if (result.exitCode !== 0) {
    const excerpt = result.stderr.trim() || result.stdout.trim();
    throw new Error(
      `${step} failed (exit ${result.exitCode}; logs: ${logs}): ${excerpt}`,
    );
  }
}

async function workspace(): Promise<string> {
  const parent = join(
    Deno.env.get("SWAMP_REPO_DIR") ?? Deno.cwd(),
    ".swamp",
    "mere-dev",
    "candidate-smoke",
  );
  await Deno.mkdir(parent, { recursive: true, mode: 0o700 });
  return await Deno.makeTempDir({ dir: parent, prefix: "run-" });
}

async function retainBuildLog(root: string, workspace: string) {
  const buildDir = join(root, "mere", "dev", "build");
  try {
    for await (const entry of Deno.readDir(buildDir)) {
      if (!entry.isDirectory) continue;
      const log = join(buildDir, entry.name, "build.log");
      if ((await Deno.lstat(log)).isFile) {
        await Deno.copyFile(log, join(workspace, "recipe-build.log"));
        return;
      }
    }
  } catch (error) {
    if (!(error instanceof Deno.errors.NotFound)) throw error;
  }
}

async function inspectDeclaration(
  args: z.infer<typeof inspectionArgs>,
  context: Context,
) {
  if (Deno.build.os !== "linux" || Deno.build.arch !== "x86_64") {
    throw new Error("The declared QEMU smoke test requires Linux x86_64");
  }
  const checkoutPath = await Deno.realPath(args.checkoutPath);
  const recipeDir = await Deno.realPath(
    join(checkoutPath, "recipes", args.recipe),
  );
  if (relative(checkoutPath, recipeDir) !== `recipes/${args.recipe}`) {
    throw new Error("Recipe directory must be inside the checkout");
  }
  const mereBinaryPath = await Deno.realPath(args.mereBinaryPath);
  if (!(await Deno.stat(mereBinaryPath)).isFile) {
    throw new Error("Mere path must be a file");
  }
  const home = await Deno.makeTempDir({ prefix: "mere-inspect-" });
  try {
    await execute(
      "/usr/bin/python3",
      [join(checkoutPath, "test/qemu/recipe-smoke"), "validate", recipeDir],
      home,
      home,
      "declaration",
      30_000,
      context,
    );
    const declaration = join(recipeDir, "smoke.json");
    const spec = JSON.parse(await Deno.readTextFile(declaration));
    // The runner validated that the checks cover every package of the recipe.
    const checks: { package: string }[] = Array.isArray(spec.checks)
      ? spec.checks
      : [{ package: spec.package }];
    return inspected.parse({
      ...args,
      checkoutPath,
      recipeDir,
      mereBinaryPath,
      packages: checks.map((check) => check.package).sort(),
      tools: spec.tools ?? [],
      mereBinarySha256: await digest(mereBinaryPath),
      recipeSha256: await digest(join(recipeDir, "recipe.kdl")),
      declarationSha256: await digest(declaration),
    });
  } finally {
    await Deno.remove(home, { recursive: true });
  }
}

const dependencySnapshot = z.object({
  path: z.union([z.literal(""), absolute]),
  archiveCount: z.number().int().nonnegative(),
  repoSha256: sha,
});

/** One x86_64 package in a signed candidate repository. */
export interface CandidatePackage {
  name: string;
  archiveHash: string;
  contentHash: string;
  /** Canonical archive file name, built from the metadata and never parsed. */
  fileName: string;
}

/**
 * Every x86_64 package in the candidate repository's metadata, which must all
 * be `versionRelease`. Identity comes from the metadata: the specification says
 * file names are not for parsing and gives the canonical name as a function of
 * the tuple. Mere later verifies the signed DB.
 */
export function candidateSet(
  path: string,
  versionRelease: string,
): CandidatePackage[] {
  const split = /^(.+)-([0-9]+)$/.exec(versionRelease);
  if (!split) throw new Error("Expected a version-release such as 1.0-1");
  const database = new DatabaseSync(path, { readOnly: true });
  try {
    database.exec("PRAGMA trusted_schema=OFF");
    const rows = database.prepare(
      "SELECT name, version, release, archive_hash, content_hash FROM packages WHERE arch='x86_64' ORDER BY name",
    ).all();
    const names = new Set<string>();
    return rows.map((row) => {
      const name = packageName.parse(row.name);
      if (names.has(name)) {
        throw new Error(`Repository metadata lists ${name} more than once`);
      }
      names.add(name);
      if (`${row.version}-${row.release}` !== versionRelease) {
        throw new Error(
          `Repository metadata has ${name} ${row.version}-${row.release}, expected ${versionRelease}`,
        );
      }
      const archiveHash = sha.parse(row.archive_hash);
      return {
        name,
        archiveHash,
        contentHash: sha.parse(row.content_hash),
        fileName: `${name}-${split[1]}-${
          split[2]
        }-x86_64-${archiveHash}.pkg.tar.zst`,
      };
    });
  } finally {
    database.close();
  }
}

/**
 * Repository priority only breaks ties, so a package of this build could still
 * resolve to a public one with another version or release. Every package of
 * the build is requested, so require that each is in the resolution with the
 * candidate's content hash.
 */
export function assertCandidatesResolved(
  profile: string,
  members: CandidatePackage[],
): void {
  const used = new Map<string, string>();
  for (const line of profile.split("\n")) {
    const match = /^\s*package "([^"]+)"\s.*content-hash="([0-9a-f]{64})"/.exec(
      line,
    );
    if (match) used.set(match[1], match[2]);
  }
  for (const member of members) {
    const hash = used.get(member.name);
    if (hash === undefined) {
      throw new Error(
        `Dependency resolution did not select the candidate package ${member.name}`,
      );
    }
    if (hash !== member.contentHash) {
      throw new Error(
        `Dependency resolution used a different ${member.name} than this build`,
      );
    }
  }
}

/**
 * The profile resolved on the host to find what the guest must be able to
 * install: every package of the build pinned by content hash, then any
 * declared tools by name, which resolve from the public repository like the
 * build's dependencies do.
 */
export function dependencyRequest(
  members: readonly { name: string; contentHash: string }[],
  tools: readonly string[],
): string {
  return `profile {\n${
    members.map((member) =>
      ` package "${member.name}" content-hash="${member.contentHash}"\n`
    ).join("")
  }${tools.map((tool) => ` package "${tool}"\n`).join("")}}\n`;
}

/**
 * The build's packages as the signed metadata names them, matched one to one
 * with the recorded archives: same names, and each archive at the path the
 * metadata gives with the recorded SHA-256.
 */
async function membersMatch(
  built: z.infer<typeof smokeArtifact>,
): Promise<CandidatePackage[]> {
  const members = candidateSet(
    join(built.repository, "repo.db"),
    built.versionRelease,
  );
  const recorded = new Map(built.packages.map((item) => [item.package, item]));
  if (
    recorded.size !== built.packages.length ||
    members.length !== recorded.size ||
    members.some((member) => !recorded.has(member.name))
  ) {
    throw new Error(
      "The candidate repository does not hold exactly the recorded packages",
    );
  }
  for (const member of members) {
    const item = recorded.get(member.name)!;
    if (
      item.archive !== join(built.repository, "packages", member.fileName) ||
      await digest(item.archive) !== item.archiveSha256
    ) {
      throw new Error(
        `The archive of ${member.name} is not the one the repository metadata names`,
      );
    }
  }
  return members;
}

async function prepareDependencyMirror(
  input: z.infer<typeof inspected>,
  built: z.infer<typeof smokeArtifact>,
  attempt: string,
  home: string,
  context: Context,
): Promise<z.infer<typeof dependencySnapshot>> {
  const root = join(attempt, "resolve-root");
  const mirror = join(attempt, "dependency-snapshot");
  // Identity comes from the repository metadata, not from file names.
  const members = await membersMatch(built);
  const candidateNames = new Set(members.map((member) => member.fileName));
  const mere = (step: string, args: string[], ms = 90_000) =>
    execute(
      input.mereBinaryPath,
      ["--root", root, "--no-color", ...args],
      home,
      attempt,
      step,
      ms,
      context,
    );
  try {
    // `mere dev import` already stored every package of the build in this
    // repository, so it is the candidate repository as it is.
    const local = built.repository;
    await mere("deps-init", ["store", "init"]);
    const mereDir = join(root, "mere");
    const key = join(mereDir, "keys", "candidate.pub");
    if ((await Deno.stat(built.publicKey)).size !== 48) {
      throw new Error("Expected a Mere Ed25519 public key");
    }
    await Deno.copyFile(built.publicKey, key);
    await mere("deps-key", ["dev", "key", "fingerprint", key]);
    const fingerprint = parseFingerprint(
      await Deno.readTextFile(join(attempt, "deps-key.stdout.log")),
    );
    const config = join(mereDir, "config.kdl");
    // Only use the official config bootstrapped by the verified Mere binary.
    await Deno.writeTextFile(
      config,
      `\nrepo "candidate-local" {\n url "${
        pathToFileURL(local).href
      }"\n priority 0\n trusted-fingerprints "${fingerprint}"\n}\n`,
      { append: true },
    );
    const profile = join(attempt, "dependency-request.kdl");
    await Deno.writeTextFile(
      profile,
      dependencyRequest(members, input.tools ?? []),
    );
    await mere("deps-resolve", [
      "profile",
      "apply",
      profile,
      "-p",
      "candidate-deps",
    ], 240_000);
    const resolved = join(
      mereDir,
      "profiles",
      "candidate-deps",
      "root",
      "profile.kdl",
    );
    assertCandidatesResolved(await Deno.readTextFile(resolved), members);
    const cache = join(mereDir, "cache");
    const packages = join(cache, "packages");
    for (const item of built.packages) {
      if (
        await digest(join(packages, basename(item.archive))) !==
          item.archiveSha256
      ) {
        throw new Error(
          `Dependency resolution did not use the recorded candidate archive of ${item.package}`,
        );
      }
    }
    const official = [];
    for await (const entry of Deno.readDir(join(cache, "repos"))) {
      if (entry.isDirectory && entry.name.startsWith("mere-")) {
        official.push(entry.name);
      }
    }
    if (official.length !== 1) {
      throw new Error("Expected one verified public Mere repository cache");
    }
    const signedMetadata = join(cache, "repos", official[0], "current");
    await Deno.mkdir(join(mirror, "packages"), { recursive: true });
    for (const file of ["repo.db", "repo.db.sig"]) {
      await Deno.copyFile(join(signedMetadata, file), join(mirror, file));
    }
    const checksums: string[] = [];
    for await (const entry of Deno.readDir(packages)) {
      if (
        !entry.isFile || candidateNames.has(entry.name) ||
        !entry.name.endsWith(".pkg.tar.zst")
      ) continue;
      await Deno.rename(
        join(packages, entry.name),
        join(mirror, "packages", entry.name),
      );
      checksums.push(
        `${await digest(
          join(mirror, "packages", entry.name),
        )}  packages/${entry.name}`,
      );
    }
    const repoSha256 = await digest(join(mirror, "repo.db"));
    await Deno.writeTextFile(
      join(mirror, "SHA256SUMS"),
      [
        `${repoSha256}  repo.db`,
        `${await digest(join(mirror, "repo.db.sig"))}  repo.db.sig`,
        ...checksums.sort(),
      ].join("\n") + "\n",
    );
    return {
      path: checksums.length ? mirror : "",
      archiveCount: checksums.length,
      repoSha256,
    };
  } catch (error) {
    await discardBuildRoot(mirror);
    throw error;
  } finally {
    await discardBuildRoot(root);
  }
}

/**
 * Each package must have its own passing check in the guest's serial log, so
 * a run that covered fewer packages than the build cannot count as a pass.
 */
export async function checksPassed(
  serialLog: string,
  packages: readonly { package: string }[],
): Promise<void> {
  const results = new Map<string, string>();
  for (const line of (await Deno.readTextFile(serialLog)).split("\n")) {
    const match =
      /^CANDIDATE_CHECK package=([a-z0-9][a-z0-9._+-]*) exit=([0-9]+)\r?$/
        .exec(line);
    if (!match) continue;
    if (results.has(match[1])) {
      throw new Error(`The guest reported ${match[1]} more than once`);
    }
    results.set(match[1], match[2]);
  }
  for (const { package: name } of packages) {
    if (results.get(name) !== "0") {
      throw new Error(
        results.has(name)
          ? `The check of ${name} failed in the guest (exit ${
            results.get(name)
          })`
          : `The guest did not check ${name}`,
      );
    }
  }
  if (results.size !== packages.length) {
    throw new Error("The guest checked packages that are not in this build");
  }
}

export const extension = {
  type: "@jeremy/mere-dev",
  resources: {
    candidateInputs: {
      description: "Reviewed local recipe, declaration and Mere binary paths",
      schema: inspected,
      lifetime: "7d",
      garbageCollection: 5,
    },
    signedCandidate: {
      description: "Exact archive and signed local repository; no private key",
      schema: candidate,
      lifetime: "7d",
      garbageCollection: 5,
    },
    installedSmokePlan: {
      description:
        "Smoke mode and, for QEMU, the exact already-built archive to test",
      schema: installPlan,
      lifetime: "7d",
      garbageCollection: 5,
    },
    installedSmokePreflight: {
      description:
        "Smoke coverage checked before an expensive recipe build starts",
      schema: smokePreflight,
      lifetime: "7d",
      garbageCollection: 5,
    },
    candidateSmoke: {
      description: "Candidate QEMU smoke outcome and local evidence paths",
      schema: z.object({
        ok: z.boolean(),
        resultsPath: absolute,
        /** Every package the run installed and checked, with its archive SHA-256. */
        packages: z.array(
          z.object({ package: packageName, archiveSha256: sha }),
        )
          .min(1),
        serialLogPath: absolute.optional(),
        resolvedProfilePath: absolute.optional(),
        dependencySnapshot: dependencySnapshot.optional(),
      }),
      lifetime: "7d",
      garbageCollection: 5,
    },
  },
  methods: [{
    inspectSmokeRecipe: {
      description:
        "Validate a trusted checkout's recipe-local smoke declaration and record its identity.",
      arguments: inspectionArgs,
      execute: async (
        args: z.infer<typeof inspectionArgs>,
        context: Context,
      ) => {
        context.logger?.info("Inspecting smoke declaration for {recipe}", {
          recipe: args.recipe,
        });
        const value = await inspectDeclaration(args, context);
        context.logger?.info(
          "Validated smoke declaration for {recipe}; checks cover {packages}",
          {
            recipe: value.recipe,
            packages: value.packages.join(", "),
          },
        );
        return {
          dataHandles: [
            await context.writeResource(
              "candidateInputs",
              "candidate-inputs",
              value,
            ),
          ],
        };
      },
    },
    preflightInstalledSmoke: {
      description:
        "Check smoke coverage before a recipe build: accept a recipe-local smoke.json, or require a meaningful legacy command and one output package.",
      arguments: preflightArgs,
      execute: async (
        args: z.infer<typeof preflightArgs>,
        context: Context,
      ) => {
        const recipeDir = join(args.checkoutPath, "recipes", args.recipe);
        const recipeFile = join(recipeDir, "recipe.kdl");
        const parsed = parseRecipe(
          await Deno.readTextFile(recipeFile),
          `recipes/${args.recipe}/recipe.kdl`,
        );
        let declared = false;
        try {
          const entry = await Deno.lstat(join(recipeDir, "smoke.json"));
          if (!entry.isFile) {
            throw new Error("smoke.json must be a regular file");
          }
          declared = true;
        } catch (error) {
          if (!(error instanceof Deno.errors.NotFound)) throw error;
        }
        if (!declared) {
          if (!args.legacyPackages.length || !args.legacyArgv.length) {
            throw new Error(
              "No smoke.json declared; supply smokePackages and a meaningful smokeArgv before the build",
            );
          }
          if (
            ["true", ":", "echo", "test", "["].includes(
              basename(args.legacyArgv[0]),
            )
          ) {
            throw new Error(
              "No smoke.json declared; smokeArgv must be a meaningful package check",
            );
          }
          const outputs = new Set(parsed.packages.map((pkg) => pkg.name));
          if (!args.legacyPackages.some((pkg) => outputs.has(pkg))) {
            throw new Error(
              `Legacy smoke packages must include an output of ${args.recipe}: ${
                [...outputs].join(", ")
              }`,
            );
          }
        }
        const mode = declared ? "declared" : "legacy";
        const handle = await context.writeResource(
          "installedSmokePreflight",
          "installed-smoke-preflight",
          {
            recipe: args.recipe,
            mode,
            legacyPackages: args.legacyPackages,
            legacyArgv: args.legacyArgv,
          },
        );
        return { dataHandles: [handle] };
      },
    },
    planInstalledSmoke: {
      description:
        "Select a declared QEMU smoke for an existing build, or require a scoped legacy argv test when no declaration exists.",
      arguments: planArgs,
      execute: async (args: z.infer<typeof planArgs>, context: Context) => {
        const {
          build,
          recipe,
          checkoutPath,
          repository,
          legacyArgv,
          legacyPackages,
        } = args;
        context.logger?.info("Selecting installed smoke test for {recipe}", {
          recipe,
        });
        const recipeDir = join(checkoutPath, "recipes", recipe);
        if (
          build.recipe !== recipe ||
          await Deno.realPath(build.recipePath) !==
            await Deno.realPath(join(recipeDir, "recipe.kdl"))
        ) {
          throw new Error(
            "Smoke test received a build for a different recipe or checkout",
          );
        }
        let declared = false;
        try {
          const entry = await Deno.lstat(join(recipeDir, "smoke.json"));
          if (!entry.isFile) {
            throw new Error("smoke.json must be a regular file");
          }
          declared = true;
        } catch (error) {
          if (!(error instanceof Deno.errors.NotFound)) throw error;
        }
        let plan: z.infer<typeof installPlan>;
        if (!declared) {
          if (
            !legacyPackages.some((pkg) =>
              build.outputs.some((out) => out.package === pkg)
            )
          ) {
            throw new Error(
              "No smoke.json declared; a legacy smoke test must install at least one output of this build",
            );
          }
          if (
            !legacyArgv.length ||
            ["true", ":", "echo", "test", "["].includes(basename(legacyArgv[0]))
          ) {
            throw new Error(
              "No smoke.json declared; supply a meaningful legacy smokeArgv",
            );
          }
          plan = { mode: "shell" };
        } else {
          if (!build.mereBinaryPath) {
            throw new Error(
              "Build record has no Mere binary path; rebuild with the current mere-dev version",
            );
          }
          const input = await inspectDeclaration({
            checkoutPath,
            recipe,
            mereBinaryPath: build.mereBinaryPath,
          }, context);
          const built = [...new Set(build.outputs.map((out) => out.package))]
            .sort();
          if (
            built.length !== build.outputs.length ||
            built.join("\n") !== input.packages.join("\n")
          ) {
            throw new Error(
              `Smoke checks must cover every built package; built ${
                built.join(", ")
              }, checked ${input.packages.join(", ")}`,
            );
          }
          const versionRelease = `${build.version}-${build.release}`;
          const repositoryPath = join(
            build.mereRoot,
            "mere",
            "dev",
            "repo",
            repository,
          );
          // Package identity comes from the signed repository metadata. Every
          // package in it must be a recorded output of this build, and each
          // archive must match its recorded digest.
          const members = candidateSet(
            join(repositoryPath, "repo.db"),
            versionRelease,
          );
          if (members.length !== build.outputs.length) {
            throw new Error(
              "Declared smoke test requires an x86_64 candidate archive of every built package",
            );
          }
          const recorded = new Map(
            build.outputs.map((out) => [out.package, out.sha256]),
          );
          for (const member of members) {
            const expected = recorded.get(member.name);
            if (expected === undefined) {
              throw new Error(
                `Repository package ${member.name} is not an output of this build`,
              );
            }
            const path = join(repositoryPath, "packages", member.fileName);
            if (await digest(path) !== expected) {
              throw new Error(
                "Imported archive does not match the recorded build SHA-256",
              );
            }
          }
          const home = Deno.env.get("HOME");
          if (!home) {
            throw new Error(
              "HOME is required to locate the build's public Mere key",
            );
          }
          const publicKey = join(home, ".mere", "keys", "mere.pub");
          if (!(await Deno.stat(publicKey)).isFile) {
            throw new Error(
              "The build's Mere public signing key must be a file",
            );
          }
          plan = {
            mode: "qemu",
            input,
            built: {
              workspace: await workspace(),
              repository: repositoryPath,
              publicKey,
              versionRelease,
              packages: members.map((member) => ({
                package: member.name,
                archive: join(repositoryPath, "packages", member.fileName),
                archiveSha256: recorded.get(member.name)!,
              })),
            },
          };
        }
        context.logger?.info("Selected {mode} smoke test for {recipe}", {
          mode: plan.mode,
          recipe,
        });
        return {
          dataHandles: [
            await context.writeResource(
              "installedSmokePlan",
              "installed-smoke-plan",
              plan,
            ),
          ],
        };
      },
    },
    buildSignedCandidate: {
      description:
        "Build a recipe and import all of its packages with a disposable signing key for the smoke test; remove the private home before returning.",
      arguments: z.object({
        input: inspected,
        timeoutMinutes: z.number().int().min(1).max(60),
      }),
      execute: async (
        { input, timeoutMinutes }: {
          input: z.infer<typeof inspected>;
          timeoutMinutes: number;
        },
        context: Context,
      ) => {
        context.logger?.info(
          "Building {recipe} with a disposable signing key",
          { recipe: input.recipe },
        );
        await sameInputs(input);
        const dir = await workspace();
        const root = join(dir, "root");
        const home = await Deno.makeTempDir({ prefix: "mere-candidate-key-" });
        const recipe = join(input.recipeDir, "recipe.kdl");
        const publicKey = join(dir, "candidate.pub");
        const mere = (step: string, args: string[], ms = 90_000) =>
          execute(
            input.mereBinaryPath,
            ["--root", root, "--no-color", ...args],
            home,
            dir,
            step,
            ms,
            context,
          );
        let result: Omit<z.infer<typeof candidate>, "signingHomeRemoved">;
        try {
          await mere("store-init", ["store", "init"]);
          await mere("recipe-validate", ["dev", "validate", recipe]);
          // Key generation output (which includes the key path) stays in the temporary home.
          await execute(
            input.mereBinaryPath,
            ["--root", root, "--no-color", "dev", "key", "generate"],
            home,
            home,
            "keygen",
            30_000,
            context,
          );
          await mere(
            "build",
            ["dev", "build", "--no-cache", recipe],
            timeoutMinutes * 60_000,
          );
          await sameInputs(input);
          // With no archive arguments `mere dev import` imports every output
          // of the build, so a recipe's packages stay together.
          await mere("import", ["dev", "import", "local"]);
          await Deno.copyFile(
            join(home, ".mere", "keys", "mere.pub"),
            publicKey,
          );
          const repository = join(dir, "repository");
          await Deno.rename(
            join(root, "mere", "dev", "repo", "local"),
            repository,
          );
          // Identity comes from the signed metadata, never from file names.
          // The recipe's version and release name the build; sameInputs
          // checked the recipe just after it.
          const parsed = parseRecipe(
            await Deno.readTextFile(recipe),
            `recipes/${input.recipe}/recipe.kdl`,
          );
          const versionRelease = `${parsed.version}-${parsed.release}`;
          const members = candidateSet(
            join(repository, "repo.db"),
            versionRelease,
          );
          const names = members.map((member) => member.name).sort();
          if (names.join("\n") !== input.packages.join("\n")) {
            throw new Error(
              `The build produced ${
                names.join(", ")
              }, but the smoke checks cover ${input.packages.join(", ")}`,
            );
          }
          // Every imported package must be byte-identical to the build
          // output it came from.
          const sources = await findOutputDir(
            join(root, "mere", "dev", "outputs"),
            `${parsed.name}-${versionRelease}`,
          );
          if (!sources) {
            throw new Error(
              `The build left no output directory for ${parsed.name} ${versionRelease}`,
            );
          }
          const packages = [];
          for (const member of members) {
            const archive = join(repository, "packages", member.fileName);
            const imported = await digest(archive);
            if (imported !== await digest(join(sources, member.fileName))) {
              throw new Error("Import changed the candidate archive");
            }
            packages.push({
              package: member.name,
              archive,
              archiveSha256: imported,
            });
          }
          result = {
            workspace: dir,
            repository,
            publicKey,
            versionRelease,
            packages,
          };
        } finally {
          await Deno.remove(home, { recursive: true });
          try {
            await retainBuildLog(root, dir);
          } finally {
            await discardBuildRoot(root);
          }
        }
        context.logger?.info(
          "Signed candidate {packages} {version}; removed the private signing home and build root",
          {
            packages: input.packages.join(", "),
            version: result.versionRelease,
          },
        );
        return {
          dataHandles: [
            await context.writeResource("signedCandidate", "signed-candidate", {
              ...result,
              signingHomeRemoved: true,
            }),
          ],
        };
      },
    },
    smokeSignedCandidate: {
      description:
        "Run the recipe-local offline QEMU probe against every recorded signed archive of the build.",
      arguments: z.object({
        input: inspected,
        built: smokeArtifact,
        dependenciesPath: z.union([z.literal(""), absolute]),
      }),
      execute: async (
        { input, built, dependenciesPath }: {
          input: z.infer<typeof inspected>;
          built: z.infer<typeof smokeArtifact>;
          dependenciesPath: string;
        },
        context: Context,
      ) => {
        context.logger?.info("Testing {packages} {version} in offline QEMU", {
          packages: input.packages.join(", "),
          version: built.versionRelease,
        });
        await sameInputs(input);
        const recorded = built.packages.map((item) => item.package).sort();
        if (recorded.join("\n") !== input.packages.join("\n")) {
          throw new Error(
            "The signed candidate does not hold exactly the declared packages",
          );
        }
        for (const item of built.packages) {
          if (await digest(item.archive) !== item.archiveSha256) {
            throw new Error(
              `Candidate archive of ${item.package} changed after build`,
            );
          }
        }
        const attempt = await Deno.makeTempDir({
          dir: built.workspace,
          prefix: "smoke-",
        });
        const resultsPath = join(attempt, "results");
        const home = await Deno.makeTempDir({
          prefix: "mere-candidate-smoke-",
        });
        let failure: unknown;
        let snapshot: z.infer<typeof dependencySnapshot> | undefined;
        try {
          if (!dependenciesPath) {
            context.logger?.info(
              "Resolving public runtime dependencies for {packages}",
              { packages: input.packages.join(", ") },
            );
            snapshot = await prepareDependencyMirror(
              input,
              built,
              attempt,
              home,
              context,
            );
            dependenciesPath = snapshot.path;
            context.logger?.info(
              "Prepared {count} dependency archives from {snapshot}",
              { count: snapshot.archiveCount, snapshot: snapshot.repoSha256 },
            );
          }
          await execute(
            "/usr/bin/python3",
            [
              join(input.checkoutPath, "test/qemu/recipe-smoke"),
              "run",
              input.mereBinaryPath,
              resultsPath,
              built.repository,
              built.publicKey,
              input.recipeDir,
              built.versionRelease,
              ...(dependenciesPath ? ["--deps", dependenciesPath] : []),
              // A runner that tests only one package rejects --package.
              ...built.packages.flatMap((item) => [
                "--package",
                `${item.package}:${item.archiveSha256}`,
              ]),
            ],
            home,
            attempt,
            "qemu",
            // The runner gives the guest 180 seconds plus the checks' declared
            // time, at most 600 seconds; leave room for preparing the image.
            1_080_000,
            context,
          );
          await checksPassed(join(resultsPath, "serial.log"), built.packages);
        } catch (error) {
          failure = error;
        } finally {
          await Deno.remove(home, { recursive: true });
        }
        const evidence: {
          serialLogPath?: string;
          resolvedProfilePath?: string;
        } = {};
        for (
          const [field, file] of [["serialLogPath", "serial.log"], [
            "resolvedProfilePath",
            "resolved-profile.kdl",
          ]] as const
        ) {
          const path = join(resultsPath, file);
          try {
            if ((await Deno.stat(path)).isFile) evidence[field] = path;
          } catch (error) {
            if (!(error instanceof Deno.errors.NotFound)) throw error;
          }
        }
        const handle = await context.writeResource(
          "candidateSmoke",
          "candidate-smoke",
          {
            ok: failure === undefined,
            resultsPath,
            packages: built.packages.map((item) => ({
              package: item.package,
              archiveSha256: item.archiveSha256,
            })),
            ...(snapshot ? { dependencySnapshot: snapshot } : {}),
            ...evidence,
          },
        );
        context.logger?.info(
          "Candidate smoke result for {packages}: {status}",
          {
            packages: input.packages.join(", "),
            status: failure === undefined ? "passed" : "failed",
            resultsPath,
          },
        );
        if (failure !== undefined) throw failure;
        return { dataHandles: [handle] };
      },
    },
  }],
};
