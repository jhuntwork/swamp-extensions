import { createHash } from "node:crypto";
import { basename, join, relative } from "node:path";
import { z } from "npm:zod@4.1.12";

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
const candidate = z.object({
  workspace: absolute,
  repository: absolute,
  publicKey: absolute,
  archive: absolute,
  archiveSha256: sha,
  versionRelease: z.string(),
  signingHomeRemoved: z.literal(true),
});

type Context = {
  signal?: AbortSignal;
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

function signal(context: Context, milliseconds: number): AbortSignal {
  const timeout = AbortSignal.timeout(milliseconds);
  return context.signal ? AbortSignal.any([context.signal, timeout]) : timeout;
}

async function tail(path: string): Promise<string> {
  using file = await Deno.open(path);
  const { size } = await file.stat();
  await file.seek(Math.max(0, size - 4096), Deno.SeekMode.Start);
  const data = new Uint8Array(Math.min(size, 4096));
  const sizeRead = await file.read(data);
  return new TextDecoder().decode(data.subarray(0, sizeRead ?? 0)).trim();
}

function closeLog(file: Deno.FsFile) {
  try {
    file.close();
  } catch (error) {
    if (!(error instanceof Deno.errors.BadResource)) throw error;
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
  const stdout = join(logs, `${step}.stdout.log`);
  const stderr = join(logs, `${step}.stderr.log`);
  const stdoutFile = await Deno.open(stdout, {
    write: true,
    create: true,
    truncate: true,
    mode: 0o600,
  });
  const stderrFile = await Deno.open(stderr, {
    write: true,
    create: true,
    truncate: true,
    mode: 0o600,
  });
  const runSignal = signal(context, timeoutMs);
  try {
    const child = new Deno.Command(command, {
      args,
      cwd: home,
      clearEnv: true,
      env: {
        PATH,
        HOME: home,
        LC_ALL: "C",
        QEMU_DISK_SIZE: "768M",
        QEMU_TIMEOUT: "180",
      },
      stdin: "null",
      stdout: "piped",
      stderr: "piped",
      signal: runSignal,
    }).spawn();
    const [status] = await Promise.all([
      child.status,
      child.stdout.pipeTo(stdoutFile.writable),
      child.stderr.pipeTo(stderrFile.writable),
    ]);
    if (!status.success || runSignal.aborted) {
      const excerpt = (await tail(stderr)) || (await tail(stdout));
      throw new Error(
        `${step} failed (exit ${status.code}; logs: ${logs}): ${excerpt}`,
      );
    }
  } finally {
    // pipeTo closes its output on completion. These closes also cover a failed spawn.
    closeLog(stdoutFile);
    closeLog(stderrFile);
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
    candidateSmoke: {
      description: "Candidate QEMU smoke outcome and local evidence paths",
      schema: z.object({
        ok: z.boolean(),
        resultsPath: absolute,
        archiveSha256: sha,
        serialLogPath: absolute.optional(),
        resolvedProfilePath: absolute.optional(),
      }),
      lifetime: "7d",
      garbageCollection: 5,
    },
  },
  methods: [{
    inspectSmokeRecipe: {
      description:
        "Validate a trusted checkout's recipe-local smoke declaration and record its identity.",
      arguments: inspected.pick({
        checkoutPath: true,
        mereBinaryPath: true,
        recipe: true,
      }),
      execute: async (
        args: Pick<
          z.infer<typeof inspected>,
          "checkoutPath" | "mereBinaryPath" | "recipe"
        >,
        context: Context,
      ) => {
        if (Deno.build.os !== "linux" || Deno.build.arch !== "x86_64") {
          throw new Error("The candidate runner requires Linux x86_64");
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
            [
              join(checkoutPath, "test/qemu/recipe-smoke"),
              "validate",
              recipeDir,
            ],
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
          const value = inspected.parse({
            ...args,
            checkoutPath,
            recipeDir,
            mereBinaryPath,
            mereBinarySha256: await digest(mereBinaryPath),
            package: output,
            recipeSha256: await digest(join(recipeDir, "recipe.kdl")),
            declarationSha256: await digest(declaration),
          });
          return {
            dataHandles: [
              await context.writeResource(
                "candidateInputs",
                "candidate-inputs",
                value,
              ),
            ],
          };
        } finally {
          await Deno.remove(home, { recursive: true });
        }
      },
    },
    buildSignedCandidate: {
      description:
        "Build and import one smoke candidate with a disposable signing key; remove its private home before returning.",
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
          await mere("import", ["dev", "import", "local", selected.archive]);
          await Deno.copyFile(
            join(home, ".mere", "keys", "mere.pub"),
            publicKey,
          );
          const repository = join(dir, "repository");
          await Deno.rename(
            join(root, "mere", "dev", "repo", "local"),
            repository,
          );
          const archive = join(
            repository,
            "packages",
            basename(selected.archive),
          );
          const archiveSha256 = await digest(archive);
          if (archiveSha256 !== await digest(selected.archive)) {
            throw new Error("Import changed the candidate archive");
          }
          result = {
            workspace: dir,
            repository,
            publicKey,
            archive,
            archiveSha256,
            versionRelease: selected.versionRelease,
          };
        } finally {
          await Deno.remove(home, { recursive: true });
          try {
            await retainBuildLog(root, dir);
          } finally {
            await discardBuildRoot(root);
          }
        }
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
        built: candidate,
        dependenciesPath: z.union([z.literal(""), absolute]),
      }),
      execute: async (
        { input, built, dependenciesPath }: {
          input: z.infer<typeof inspected>;
          built: z.infer<typeof candidate>;
          dependenciesPath: string;
        },
        context: Context,
      ) => {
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
        try {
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
            ...evidence,
          },
        );
        if (failure !== undefined) throw failure;
        return { dataHandles: [handle] };
      },
    },
  }],
};
