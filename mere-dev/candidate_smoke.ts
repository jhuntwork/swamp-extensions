import { createHash } from "node:crypto";
import { basename, dirname, join, relative } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { pathToFileURL } from "node:url";
import { z } from "npm:zod@4.1.12";
import { parseFingerprint } from "./lib/build.ts";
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
  package: packageName,
});
const smokeArtifact = z.object({
  workspace: absolute,
  repository: absolute,
  publicKey: absolute,
  archive: absolute,
  archiveSha256: sha,
  versionRelease: z.string(),
  /** Other packages of the same build that the candidate repository carries. */
  companions: z.array(z.object({ package: packageName, archiveSha256: sha }))
    .default([]),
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

async function discardBuildRoot(root: string) {
  // A disposable Mere store has read-only directories. Make only directories
  // under this run's private build root removable; never traverse symlinks.
  async function unlock(directory: string) {
    await Deno.chmod(directory, 0o700);
    for await (const entry of Deno.readDir(directory)) {
      if (entry.isDirectory) await unlock(join(directory, entry.name));
    }
  }
  try {
    if (!(await Deno.lstat(root)).isDirectory) {
      throw new Error(`Refusing to clean a non-directory build root: ${root}`);
    }
  } catch (error) {
    if (error instanceof Deno.errors.NotFound) return;
    throw error;
  }
  await unlock(root);
  await Deno.remove(root, { recursive: true });
}

async function selectArchive(root: string, name: string) {
  const outputs = join(root, "mere", "dev", "outputs");
  const matches: { archive: string; versionRelease: string }[] = [];
  for await (const dir of Deno.readDir(outputs)) {
    if (!dir.isDirectory) continue;
    for await (const file of Deno.readDir(join(outputs, dir.name))) {
      if (!file.isFile || !file.name.startsWith(`${name}-`)) continue;
      const match =
        /^([A-Za-z0-9._+~:-]+-[0-9]+)-x86_64-[0-9a-f]{64}\.pkg\.tar\.zst$/.exec(
          file.name.slice(name.length + 1),
        );
      if (match) {
        matches.push({
          archive: join(outputs, dir.name, file.name),
          versionRelease: match[1],
        });
      }
    }
  }
  if (matches.length !== 1) {
    throw new Error(
      `Expected one x86_64 archive for ${name}, found ${matches.length}`,
    );
  }
  return matches[0];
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
    const { package: output } = JSON.parse(
      await Deno.readTextFile(declaration),
    );
    return inspected.parse({
      ...args,
      checkoutPath,
      recipeDir,
      mereBinaryPath,
      package: output,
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
 * resolve to a public one with another version or release. Require that every
 * package of the build that the resolution used has the candidate's content
 * hash, and that the smoked package is among them.
 */
export function assertCandidatesResolved(
  profile: string,
  members: CandidatePackage[],
  smoked: string,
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
    if (hash !== undefined && hash !== member.contentHash) {
      throw new Error(
        `Dependency resolution used a different ${member.name} than this build`,
      );
    }
  }
  const expected = members.find((member) => member.name === smoked);
  if (!expected || used.get(smoked) !== expected.contentHash) {
    throw new Error(
      "Dependency resolution did not select the candidate package",
    );
  }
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
  const members = candidateSet(
    join(built.repository, "repo.db"),
    built.versionRelease,
  );
  const smoked = members.find((member) => member.name === input.package);
  if (!smoked || basename(built.archive) !== smoked.fileName) {
    throw new Error(
      "Cannot resolve dependencies: the candidate archive is not the one the repository metadata names",
    );
  }
  const name = smoked.fileName;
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
    const contentHash = smoked.contentHash;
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
      `profile {\n package "${input.package}" content-hash="${contentHash}"\n}\n`,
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
    assertCandidatesResolved(
      await Deno.readTextFile(resolved),
      members,
      input.package,
    );
    const cache = join(mereDir, "cache");
    const packages = join(cache, "packages");
    if (await digest(join(packages, name)) !== built.archiveSha256) {
      throw new Error(
        "Dependency resolution did not use the recorded candidate archive",
      );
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
        archiveSha256: sha,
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
          "Validated smoke declaration for {recipe}; candidate output is {package}",
          {
            recipe: value.recipe,
            package: value.package,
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
          const outputs = build.outputs.filter((out) =>
            out.package === input.package
          );
          if (outputs.length !== 1) {
            throw new Error(
              `Smoke declaration must name exactly one built output; found ${outputs.length} for ${input.package}`,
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
          const smoked = members.find((member) =>
            member.name === input.package
          );
          if (!smoked) {
            throw new Error(
              "Declared smoke test requires an x86_64 candidate archive",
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
          const archive = join(repositoryPath, "packages", smoked.fileName);
          const output = { sha256: recorded.get(smoked.name)! };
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
              archive,
              archiveSha256: output.sha256,
              versionRelease,
              companions: members.filter((member) => member !== smoked).map((
                member,
              ) => ({
                package: member.name,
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
        "Build a recipe and import all of its packages with a disposable signing key, naming one as the smoke candidate; remove the private home before returning.",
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
          const selected = await selectArchive(root, input.package);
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
          // Identity comes from the signed metadata. Every imported package
          // must be byte-identical to the build output it came from.
          const members = candidateSet(
            join(repository, "repo.db"),
            selected.versionRelease,
          );
          const smoked = members.find((member) =>
            member.name === input.package
          );
          if (!smoked || smoked.fileName !== basename(selected.archive)) {
            throw new Error(
              "Repository metadata does not name the selected archive",
            );
          }
          const sources = dirname(selected.archive);
          const digests = new Map<string, string>();
          for (const member of members) {
            const imported = await digest(
              join(repository, "packages", member.fileName),
            );
            if (imported !== await digest(join(sources, member.fileName))) {
              throw new Error("Import changed the candidate archive");
            }
            digests.set(member.name, imported);
          }
          result = {
            workspace: dir,
            repository,
            publicKey,
            archive: join(repository, "packages", smoked.fileName),
            archiveSha256: digests.get(smoked.name)!,
            versionRelease: selected.versionRelease,
            companions: members.filter((member) => member !== smoked).map((
              member,
            ) => ({
              package: member.name,
              archiveSha256: digests.get(member.name)!,
            })),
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
          "Signed candidate {package} {version}; removed the private signing home and build root",
          {
            package: input.package,
            version: result.versionRelease,
            archiveSha256: result.archiveSha256,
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
        "Run the recipe-local offline QEMU probe against the recorded signed archive.",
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
        context.logger?.info("Testing {package} {version} in offline QEMU", {
          package: input.package,
          version: built.versionRelease,
          archiveSha256: built.archiveSha256,
        });
        await sameInputs(input);
        if (await digest(built.archive) !== built.archiveSha256) {
          throw new Error("Candidate archive changed after build");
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
              "Resolving public runtime dependencies for {package}",
              { package: input.package },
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
              built.archiveSha256,
              ...(dependenciesPath ? ["--deps", dependenciesPath] : []),
              ...built.companions.flatMap((
                companion,
              ) => [
                "--companion",
                `${companion.package}:${companion.archiveSha256}`,
              ]),
            ],
            home,
            attempt,
            "qemu",
            420_000,
            context,
          );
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
            archiveSha256: built.archiveSha256,
            ...(snapshot ? { dependencySnapshot: snapshot } : {}),
            ...evidence,
          },
        );
        context.logger?.info("Candidate smoke result for {package}: {status}", {
          package: input.package,
          status: failure === undefined ? "passed" : "failed",
          resultsPath,
        });
        if (failure !== undefined) throw failure;
        return { dataHandles: [handle] };
      },
    },
  }],
};
