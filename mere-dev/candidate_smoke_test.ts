import { assert, assertEquals, assertRejects } from "jsr:@std/assert@1.0.19";
import { parse } from "jsr:@std/yaml@1.0.12";
import { createHash } from "node:crypto";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { candidateContentHash, extension } from "./candidate_smoke.ts";

Deno.test("dependency preflight pins the archive identity, not a matching version or another architecture", async () => {
  const dir = await Deno.makeTempDir();
  try {
    const path = join(dir, "repo.db");
    using db = new DatabaseSync(path);
    db.exec(
      "CREATE TABLE packages(name TEXT, arch TEXT, archive_hash TEXT, content_hash TEXT)",
    );
    const add = db.prepare("INSERT INTO packages VALUES (?, ?, ?, ?)");
    add.run("python", "aarch64", "a".repeat(64), "b".repeat(64));
    add.run("python", "x86_64", "d".repeat(64), "e".repeat(64));
    add.run("python", "x86_64", "a".repeat(64), "c".repeat(64));
    assertEquals(
      candidateContentHash(path, "python", "a".repeat(64)),
      "c".repeat(64),
    );
    add.run("python", "x86_64", "a".repeat(64), "f".repeat(64));
    await assertRejects(
      async () => {
        await Promise.resolve();
        candidateContentHash(path, "python", "a".repeat(64));
      },
      Error,
      "uniquely identify",
    );
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

const methods = extension.methods[0];

async function smokePreflightTree(declared: boolean): Promise<string> {
  const dir = await Deno.makeTempDir({ prefix: "mere-smoke-preflight-" });
  const recipeDir = join(dir, "recipes", "core", "inih");
  await Deno.mkdir(recipeDir, { recursive: true });
  await Deno.writeTextFile(
    join(recipeDir, "recipe.kdl"),
    await Deno.readTextFile(
      new URL(
        "./testdata/merelinux/recipes/core/inih/recipe.kdl",
        import.meta.url,
      ),
    ),
  );
  if (declared) await Deno.writeTextFile(join(recipeDir, "smoke.json"), "{}");
  return dir;
}

Deno.test("installed smoke preflight rejects missing legacy coverage before a build", async () => {
  const dir = await smokePreflightTree(false);
  const args = {
    checkoutPath: dir,
    recipe: "core/inih",
    legacyPackages: [],
    legacyArgv: [],
  };
  const context = {
    writeResource: (_spec: string, _name: string, value: unknown) =>
      Promise.resolve(value),
  };
  try {
    await assertRejects(
      () => methods.preflightInstalledSmoke.execute(args, context),
      Error,
      "before the build",
    );
    await assertRejects(
      () =>
        methods.preflightInstalledSmoke.execute({
          ...args,
          legacyPackages: ["busybox"],
          legacyArgv: ["pkg-config", "--modversion", "inih"],
        }, context),
      Error,
      "must include an output",
    );
    const result = await methods.preflightInstalledSmoke.execute({
      ...args,
      legacyPackages: ["inih-dev", "pkgconf"],
      legacyArgv: ["pkg-config", "--modversion", "inih"],
    }, context);
    assertEquals(result.dataHandles, [{
      recipe: "core/inih",
      mode: "legacy",
      legacyPackages: ["inih-dev", "pkgconf"],
      legacyArgv: ["pkg-config", "--modversion", "inih"],
    }]);
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("installed smoke preflight accepts a recipe-local declaration without legacy inputs", async () => {
  const dir = await smokePreflightTree(true);
  try {
    const result = await methods.preflightInstalledSmoke.execute({
      checkoutPath: dir,
      recipe: "core/inih",
      legacyPackages: [],
      legacyArgv: [],
    }, {
      writeResource: (_spec: string, _name: string, value: unknown) =>
        Promise.resolve(value),
    });
    assertEquals(result.dataHandles, [{
      recipe: "core/inih",
      mode: "declared",
      legacyPackages: [],
      legacyArgv: [],
    }]);
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

const sha256 = (bytes: Uint8Array) =>
  createHash("sha256").update(bytes).digest("hex");
const publicKey = "fixture public key";
const payload = "fixture candidate archive";

type Mode = "ok" | "build-fails" | "import-changes-archive";

async function withMereFixture(
  mode: Mode,
  run: (
    dir: string,
    input: Parameters<typeof methods.buildSignedCandidate.execute>[0]["input"],
  ) => Promise<void>,
) {
  const dir = await Deno.makeTempDir({ prefix: "mere-candidate-test-" });
  const prior = new Map<string, string | undefined>();
  for (
    const name of [
      "SWAMP_REPO_DIR",
      "MERE_SIGNING_KEY",
      "PKGD_PUBLISH_TOKEN",
      "GITHUB_TOKEN",
    ]
  ) {
    prior.set(name, Deno.env.get(name));
    Deno.env.set(name, name === "SWAMP_REPO_DIR" ? dir : "must-not-reach-mere");
  }
  try {
    const recipe = "extra/htop";
    const recipeDir = join(dir, "recipes", recipe);
    await Deno.mkdir(recipeDir, { recursive: true });
    await Deno.writeTextFile(join(recipeDir, "recipe.kdl"), "fixture recipe");
    await Deno.writeTextFile(
      join(recipeDir, "smoke.json"),
      '{"package":"htop"}',
    );
    const mereBinaryPath = join(dir, "fixture-mere");
    const filename = `htop-1.0-1-x86_64-${"a".repeat(64)}.pkg.tar.zst`;
    // Emulate just filesystem outcomes. The real Mere/QEMU run exercises
    // archive signatures, installed content hashes and command execution.
    await Deno.writeTextFile(
      mereBinaryPath,
      [
        "#!/bin/sh",
        "set -eu",
        '[ -z "${MERE_SIGNING_KEY:-}${PKGD_PUBLISH_TOKEN:-}${GITHUB_TOKEN:-}" ]',
        '[ "$1" = --root ]',
        'root="$2"; shift 3',
        'case "$1 $2" in',
        '  "store init") mkdir -p "$root" ;;',
        '  "dev validate") ;;',
        '  "dev key")',
        '    [ "$3" = generate ]',
        `    printf '%s\\n' "$HOME" > "${join(dir, "signing-home")}"`,
        '    mkdir -p "$HOME/.mere/keys"',
        '    touch "$HOME/.mere/keys/mere.key"',
        `    printf '%s' '${publicKey}' > "$HOME/.mere/keys/mere.pub" ;;`,
        '  "dev build")',
        '    test -f "$HOME/.mere/keys/mere.key"',
        '    mkdir -p "$root/mere/dev/build/run" "$root/mere/dev/outputs/fixture"',
        '    printf "fixture compiler log\\n" > "$root/mere/dev/build/run/build.log"',
        mode === "build-fails"
          ? "    exit 17"
          : `    printf '%s' '${payload}' > "$root/mere/dev/outputs/fixture/${filename}"`,
        "    ;;",
        '  "dev import")',
        '    test -f "$HOME/.mere/keys/mere.key"',
        '    path="$root/mere/dev/repo/local"',
        '    mkdir -p "$path/packages"',
        '    touch "$path/repo.db" "$path/repo.db.sig"',
        mode === "import-changes-archive"
          ? `    printf 'different' > "$path/packages/${filename}" ;;`
          : '    cp "$4" "$path/packages/" ;;',
        "  *) exit 2 ;;",
        "esac",
        "",
      ].join("\n"),
    );
    await Deno.chmod(mereBinaryPath, 0o700);
    await run(dir, {
      checkoutPath: dir,
      recipeDir,
      mereBinaryPath,
      mereBinarySha256: sha256(await Deno.readFile(mereBinaryPath)),
      recipeSha256: sha256(await Deno.readFile(join(recipeDir, "recipe.kdl"))),
      declarationSha256: sha256(
        await Deno.readFile(join(recipeDir, "smoke.json")),
      ),
      recipe,
      package: "htop",
    });
  } finally {
    for (const [name, old] of prior) {
      if (old === undefined) Deno.env.delete(name);
      else Deno.env.set(name, old);
    }
    await Deno.remove(dir, { recursive: true });
  }
}

async function checkCleanup(dir: string): Promise<string> {
  const home = (await Deno.readTextFile(join(dir, "signing-home"))).trim();
  assert(home !== Deno.env.get("HOME"));
  await assertRejects(() => Deno.stat(home), Deno.errors.NotFound);
  const parents = join(dir, ".swamp", "mere-dev", "candidate-smoke");
  const runs = [];
  for await (const run of Deno.readDir(parents)) runs.push(run.name);
  assertEquals(runs.length, 1);
  const run = join(parents, runs[0]);
  await assertRejects(() => Deno.stat(join(run, "root")), Deno.errors.NotFound);
  assertEquals(
    await Deno.readTextFile(join(run, "recipe-build.log")),
    "fixture compiler log\n",
  );
  return run;
}

Deno.test("candidate build retains exact archive and public key but discards build and signing roots", async () => {
  await withMereFixture("ok", async (dir, input) => {
    let saved: Record<string, unknown> | undefined;
    const progress: Record<string, unknown>[] = [];
    await methods.buildSignedCandidate.execute({ input, timeoutMinutes: 1 }, {
      logger: {
        info: (_message, values) => {
          progress.push(values);
        },
      },
      writeResource: (_spec, _name, attributes) => {
        saved = attributes as Record<string, unknown>;
        return Promise.resolve({ name: "signed-candidate" });
      },
    });
    const root = await checkCleanup(dir);
    assert(saved);
    assertEquals(saved.signingHomeRemoved, true);
    assertEquals(progress, [
      { recipe: "extra/htop" },
      { package: "htop", version: "1.0-1", archiveSha256: saved.archiveSha256 },
    ]);
    assertEquals(saved.repository, join(root, "repository"));
    assertEquals(saved.versionRelease, "1.0-1");
    assertEquals(
      saved.archiveSha256,
      sha256(new TextEncoder().encode(payload)),
    );
    assertEquals(await Deno.readTextFile(String(saved.archive)), payload);
    assertEquals(await Deno.readTextFile(String(saved.publicKey)), publicKey);
  });
});

for (
  const [mode, message] of [
    ["build-fails", "build failed (exit 17"],
    ["import-changes-archive", "Import changed the candidate archive"],
  ] as const
) {
  Deno.test(`${mode} fails closed and removes the ephemeral signing key`, async () => {
    await withMereFixture(mode, async (dir, input) => {
      await assertRejects(
        () =>
          methods.buildSignedCandidate.execute({ input, timeoutMinutes: 1 }, {
            writeResource: () =>
              Promise.reject(new Error("Unexpected success resource")),
          }),
        Error,
        message,
      );
      await checkCleanup(dir);
    });
  });
}

Deno.test("installed smoke requires a scoped legacy test only when no declaration exists", async () => {
  await withMereFixture("ok", async (dir, input) => {
    await Deno.remove(join(input.recipeDir, "smoke.json"));
    const args = {
      checkoutPath: dir,
      recipe: input.recipe,
      repository: "local",
      legacyPackages: ["htop"],
      legacyArgv: ["/usr/bin/htop", "--version"],
      build: {
        recipe: input.recipe,
        recipePath: join(input.recipeDir, "recipe.kdl"),
        ok: true as const,
        mereRoot: dir,
        version: "1.0",
        release: 1,
        outputs: [{
          package: "htop",
          fileName: "unused-in-legacy",
          sha256: "a".repeat(64),
        }],
      },
    };
    const context = {
      writeResource: (_spec: string, _name: string, value: unknown) =>
        Promise.resolve(value),
    };
    const result = await methods.planInstalledSmoke.execute(args, context);
    assertEquals(result.dataHandles, [{ mode: "shell" }]);
    await assertRejects(
      () =>
        methods.planInstalledSmoke.execute({
          ...args,
          legacyPackages: ["unrelated"],
        }, context),
      Error,
      "one output",
    );
    await assertRejects(
      () =>
        methods.planInstalledSmoke.execute({
          ...args,
          legacyArgv: ["/usr/bin/true"],
        }, context),
      Error,
      "meaningful",
    );
  });
});

Deno.test("installed QEMU smoke uses the recorded imported archive, not another build", async () => {
  await withMereFixture("ok", async (dir, input) => {
    const oldHome = Deno.env.get("HOME");
    Deno.env.set("HOME", dir);
    try {
      const testDir = join(dir, "test", "qemu");
      await Deno.mkdir(testDir, { recursive: true });
      await Deno.writeTextFile(
        join(testDir, "recipe-smoke"),
        'import sys\nassert sys.argv[1] == "validate"\n',
      );
      const repository = join(dir, "mere", "dev", "repo", "local");
      await Deno.mkdir(join(repository, "packages"), { recursive: true });
      const fileName = `htop-1.0-1-x86_64-${"a".repeat(64)}.pkg.tar.zst`;
      const archive = join(repository, "packages", fileName);
      await Deno.writeTextFile(archive, payload);
      await Deno.mkdir(join(dir, ".mere", "keys"), { recursive: true });
      await Deno.writeTextFile(
        join(dir, ".mere", "keys", "mere.pub"),
        publicKey,
      );
      const args = {
        checkoutPath: dir,
        recipe: input.recipe,
        repository: "local",
        legacyPackages: [],
        legacyArgv: [],
        build: {
          recipe: input.recipe,
          recipePath: join(input.recipeDir, "recipe.kdl"),
          ok: true as const,
          mereRoot: dir,
          mereBinaryPath: input.mereBinaryPath,
          version: "1.0",
          release: 1,
          outputs: [{
            package: "htop",
            fileName,
            sha256: sha256(await Deno.readFile(archive)),
          }],
        },
      };
      const context = {
        writeResource: (_spec: string, _name: string, value: unknown) =>
          Promise.resolve(value),
      };
      const result = await methods.planInstalledSmoke.execute(args, context);
      const planned = result.dataHandles[0] as {
        mode: string;
        built: { archive: string; archiveSha256: string };
      };
      assertEquals(planned.mode, "qemu");
      assertEquals(planned.built.archive, archive);
      assertEquals(planned.built.archiveSha256, args.build.outputs[0].sha256);
      await Deno.writeTextFile(archive, "substituted archive");
      await assertRejects(
        () => methods.planInstalledSmoke.execute(args, context),
        Error,
        "does not match the recorded build SHA-256",
      );
    } finally {
      if (oldHome === undefined) Deno.env.delete("HOME");
      else Deno.env.set("HOME", oldHome);
    }
  });
});

Deno.test("candidate workflow sends the signed build record directly to smoke without delivery", async () => {
  const workflow = parse(
    await Deno.readTextFile(
      new URL("./recipe-candidate-smoke.yaml", import.meta.url),
    ),
  ) as {
    name: string;
    jobs: {
      steps: {
        name: string;
        task: { methodName: string; inputs: Record<string, string> };
      }[];
    }[];
  };
  assertEquals(workflow.name, "@jeremy/mere-dev/recipe-candidate-smoke");
  const steps = workflow.jobs.flatMap((job) => job.steps);
  assertEquals(steps.map((step) => step.task.methodName), [
    "inspectSmokeRecipe",
    "buildSignedCandidate",
    "smokeSignedCandidate",
  ]);
  assert(steps[2].task.inputs.built.includes('"signed-candidate"'));
});
