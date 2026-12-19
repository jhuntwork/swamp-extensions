import {
  assertEquals,
  assertRejects,
  assertStringIncludes,
  assertThrows,
} from "jsr:@std/assert@1.0.19";
import { join } from "node:path";
import {
  developmentSigningKeyPath,
  firstLine,
  model,
  parseBlake3Output,
  parseSha256Sums,
  recipeFile,
  runBounded,
  runCommand,
} from "./mod.ts";

const digest = "a".repeat(64);

Deno.test("developmentSigningKeyPath uses Mere's standard per-user location", () => {
  assertEquals(
    developmentSigningKeyPath("/home/developer"),
    "/home/developer/.mere/keys/mere.key",
  );
});

Deno.test("parseBlake3Output extracts digest from digest-plus-path output", () => {
  assertEquals(
    parseBlake3Output(`${digest}  /tmp/source.tar.gz\n`),
    digest,
  );
});

Deno.test("parseBlake3Output accepts digest-only output and normalizes case", () => {
  assertEquals(parseBlake3Output(`${"A".repeat(64)}\n`), digest);
});

Deno.test("parseBlake3Output rejects output without a canonical digest", () => {
  assertThrows(
    () => parseBlake3Output("not-a-hash /tmp/source.tar.gz\n"),
    Error,
    "Could not parse a BLAKE3 digest",
  );
});

Deno.test("parseBlake3Output rejects truncated digests", () => {
  assertThrows(
    () => parseBlake3Output(`${"a".repeat(63)}  /tmp/source.tar.gz\n`),
    Error,
    "Could not parse a BLAKE3 digest",
  );
});

Deno.test("parseSha256Sums extracts the exact release asset digest", () => {
  assertEquals(
    parseSha256Sums(
      `${"A".repeat(64)}  mere-0.23.0-linux-x86_64\n`,
      "mere-0.23.0-linux-x86_64",
    ),
    "a".repeat(64),
  );
});

Deno.test("parseSha256Sums rejects a missing release asset", () => {
  assertThrows(
    () => parseSha256Sums(`${"a".repeat(64)}  other\n`, "mere"),
    Error,
    "no entry",
  );
});

Deno.test("installed smoke runs in the Mere shell from the root, not the worktree", async () => {
  const smoke = await Deno.readTextFile(
    new URL("./recipe-installed-smoke.yaml", import.meta.url),
  );
  assertStringIncludes(smoke, "methodName: run");
  assertStringIncludes(smoke, "workdir: /");
  assertEquals(smoke.includes("workdir: ${{ inputs.worktreePath }}"), false);
});

Deno.test({
  name: "runCommand terminates a controlled child when its signal aborts",
  permissions: { run: true },
  async fn() {
    const controller = new AbortController();
    const pending = runCommand(Deno.execPath(), {
      args: [
        "eval",
        "await new Promise((resolve) => setTimeout(resolve, 10_000))",
      ],
      stdout: "piped",
      stderr: "piped",
    }, controller.signal);
    setTimeout(() => controller.abort(), 25);
    const output = await pending;
    assertEquals(output.success, false);
  },
});

Deno.test("each result resource is written under its own spec name", async () => {
  // The workflow queries by specName within one run. Writing every spec to the
  // same instance name ("current") makes each write supersede the previous
  // spec's record, so an earlier result (for example validation-result) is
  // unreachable once a later method runs in the same workflow.
  const source = await Deno.readTextFile(new URL("./mod.ts", import.meta.url));
  const writes = [
    ...source.matchAll(/writeResource\(\s*"([a-z-]+)",\s*"([a-z-]+)"/g),
  ];
  assertEquals(writes.length > 0, true);
  for (const [, spec, instance] of writes) {
    assertEquals(instance, spec, `${spec} must not share an instance name`);
  }
});

// --- validate, build and importOutputs against a fake mere binary ----------

const RECIPE = `recipe {
    name "demo"
    version "1.0"
    release 1
    description "A demo recipe"
    url "https://example.org/demo"
    licenses "MIT"
    archs "x86_64"
}

source "https://example.org/demo-\${recipe.version}.tar.gz" {
    blake3 "${"0".repeat(64)}"
}

build {
    script r#"
        true
    "#
}

package "demo" {
    files "usr/bin/demo"
}
`;

type Written = { spec: string; name: string; data: Record<string, unknown> };

/**
 * A scratch HOME (with the development signing key), a mere root, a checkout
 * holding one recipe, and a shell script standing in for the mere binary.
 */
async function fixture(script: string) {
  const base = await Deno.makeTempDir({ prefix: "mere-dev-fake-" });
  const home = join(base, "home");
  await Deno.mkdir(join(home, ".mere", "keys"), { recursive: true });
  await Deno.writeTextFile(join(home, ".mere", "keys", "mere.key"), "k");
  const checkout = join(base, "checkout");
  await Deno.mkdir(join(checkout, "recipes", "core", "demo"), {
    recursive: true,
  });
  await Deno.writeTextFile(
    join(checkout, "recipes", "core", "demo", "recipe.kdl"),
    RECIPE,
  );
  const root = join(base, "root");
  await Deno.mkdir(join(root, "mere", "store"), { recursive: true });
  await Deno.mkdir(join(root, "mere", "keys"), { recursive: true });
  await Deno.writeTextFile(join(root, "mere", "config.kdl"), "");
  await Deno.writeTextFile(join(root, "mere", "keys", "mere.pub"), "p");
  const binary = join(base, "mere");
  await Deno.writeTextFile(binary, `#!/bin/sh\n${script}\n`);
  await Deno.chmod(binary, 0o755);
  const written: Written[] = [];
  const files: string[] = [];
  const context = {
    globalArgs: {
      mereVersion: "latest",
      mereBinaryPath: binary,
      mereRoot: root,
    },
    logger: { info: () => {}, error: () => {} },
    signal: undefined,
    writeResource: (
      spec: string,
      name: string,
      data: Record<string, unknown>,
    ) => {
      written.push({ spec, name, data });
      return Promise.resolve({ name });
    },
    createFileWriter: (spec: string, name: string) => ({
      writeText: (text: string) => {
        files.push(`${spec}/${name}:${text.length}`);
        return Promise.resolve({ name });
      },
    }),
  };
  return {
    base,
    root,
    checkout,
    context,
    written,
    files,
    env: home,
    async run<T>(fn: () => Promise<T>): Promise<T> {
      const previous = Deno.env.get("HOME");
      Deno.env.set("HOME", home);
      try {
        return await fn();
      } finally {
        if (previous === undefined) Deno.env.delete("HOME");
        else Deno.env.set("HOME", previous);
      }
    },
    cleanup: () => Deno.remove(base, { recursive: true }),
  };
}

const exec = (method: "validate" | "build" | "importOutputs") =>
  // deno-lint-ignore no-explicit-any
  (model.methods[method] as any).execute as (
    args: Record<string, unknown>,
    // deno-lint-ignore no-explicit-any
    context: any,
  ) => Promise<unknown>;

Deno.test("validate records the result and succeeds when mere accepts the recipe", async () => {
  const f = await fixture('echo "Recipe valid"; exit 0');
  try {
    await f.run(() =>
      exec("validate")(
        { recipe: "core/demo", checkoutPath: f.checkout },
        f.context,
      )
    );
    assertEquals(f.written.length, 1);
    assertEquals(f.written[0].spec, "validation-result");
    assertEquals(f.written[0].data.ok, true);
    assertEquals(f.written[0].data.success, true);
  } finally {
    await f.cleanup();
  }
});

Deno.test("a root that store init leaves without config or key is an error, never fetched", async () => {
  const f = await fixture("exit 0");
  try {
    await Deno.remove(join(f.root, "mere", "config.kdl"));
    await Deno.remove(join(f.root, "mere", "keys", "mere.pub"));
    let fetched = false;
    const realFetch = globalThis.fetch;
    globalThis.fetch = () => {
      fetched = true;
      return Promise.reject(new Error("must not fetch"));
    };
    try {
      await assertRejects(
        () =>
          f.run(() =>
            exec("validate")(
              { recipe: "core/demo", checkoutPath: f.checkout },
              f.context,
            )
          ),
        Error,
        "store init did not install config.kdl and keys/mere.pub",
      );
    } finally {
      globalThis.fetch = realFetch;
    }
    assertEquals(fetched, false);
  } finally {
    await f.cleanup();
  }
});

Deno.test("a complete root is not re-initialized", async () => {
  const log = await Deno.makeTempFile({ prefix: "mere-calls-" });
  const f = await fixture(`echo "$@" >> '${log}'; exit 0`);
  try {
    await f.run(() =>
      exec("validate")(
        { recipe: "core/demo", checkoutPath: f.checkout },
        f.context,
      )
    );
    const calls = (await Deno.readTextFile(log)).trim().split("\n");
    assertEquals(calls.length, 1);
    assertEquals(calls[0].includes("store init"), false);
    assertEquals(calls[0].includes("dev validate"), true);
  } finally {
    await Deno.remove(log);
    await f.cleanup();
  }
});

Deno.test("validate records the rejection and then throws, so the step fails", async () => {
  const f = await fixture('echo "error: version is required" >&2; exit 1');
  try {
    await assertRejects(
      () =>
        f.run(() =>
          exec("validate")(
            { recipe: "core/demo", checkoutPath: f.checkout },
            f.context,
          )
        ),
      Error,
      "rejected core/demo: error: version is required",
    );
    assertEquals(f.written[0].data.ok, false);
    assertEquals(f.written[0].data.exitCode, 1);
  } finally {
    await f.cleanup();
  }
});

// The fake mere exports one package into <root>/mere/dev/outputs/<tuple>-<arch>.
const exportScript = (root: string, arch: string, name = "demo") =>
  `case "$*" in *build*) d="${root}/mere/dev/outputs/demo-1.0-1-${arch}"; mkdir -p "$d"; echo pkg > "$d/${name}-1.0-1-${arch}-${
    "c".repeat(64)
  }.pkg.tar.zst"; echo built;; esac; exit 0`;

Deno.test("build lists the packages whatever arch directory mere used", async () => {
  for (const arch of ["x86_64", "any", "unknown"]) {
    const f = await fixture("exit 0");
    try {
      await Deno.writeTextFile(
        join(f.base, "mere"),
        `#!/bin/sh\n${exportScript(f.root, arch)}\n`,
      );
      await f.run(() =>
        exec("build")({
          recipe: "core/demo",
          checkoutPath: f.checkout,
          noCache: true,
          timeoutMinutes: 5,
        }, f.context)
      );
      const record = f.written.find((w) => w.spec === "build-result")!.data;
      assertEquals(record.ok, true);
      assertEquals(record.arch, arch);
      assertEquals(record.name, "demo");
      const outputs = record.outputs as { package: string; sha256: string }[];
      assertEquals(outputs.length, 1);
      assertEquals(outputs[0].package, "demo");
      assertEquals(/^[0-9a-f]{64}$/.test(outputs[0].sha256), true);
    } finally {
      await f.cleanup();
    }
  }
});

Deno.test("build records the failing phase and error line, then throws", async () => {
  const f = await fixture(
    'echo "error prepare failed"; echo "error: blake3 mismatch" >&2; exit 2',
  );
  try {
    await assertRejects(
      () =>
        f.run(() =>
          exec("build")({
            recipe: "core/demo",
            checkoutPath: f.checkout,
            noCache: true,
            timeoutMinutes: 5,
          }, f.context)
        ),
      Error,
      "in prepare: error: blake3 mismatch",
    );
    const record = f.written.find((w) => w.spec === "build-result")!.data;
    assertEquals(record.ok, false);
    assertEquals(record.failingPhase, "prepare");
    assertEquals(record.errorLine, "error: blake3 mismatch");
    assertEquals(record.outputs, []);
  } finally {
    await f.cleanup();
  }
});

Deno.test("build treats a success that exported nothing as a failure", async () => {
  const f = await fixture("exit 0");
  try {
    await assertRejects(
      () =>
        f.run(() =>
          exec("build")({
            recipe: "core/demo",
            checkoutPath: f.checkout,
            noCache: false,
            timeoutMinutes: 5,
          }, f.context)
        ),
      Error,
      "produced no packages",
    );
    assertEquals(
      f.written.find((w) => w.spec === "build-result")!.data.ok,
      false,
    );
  } finally {
    await f.cleanup();
  }
});

Deno.test("build does not accept a stale export from an earlier run", async () => {
  const f = await fixture("exit 0");
  try {
    const stale = join(f.root, "mere", "dev", "outputs", "demo-1.0-1-x86_64");
    await Deno.mkdir(stale, { recursive: true });
    await Deno.writeTextFile(
      join(stale, `demo-1.0-1-x86_64-${"d".repeat(64)}.pkg.tar.zst`),
      "old",
    );
    await assertRejects(
      () =>
        f.run(() =>
          exec("build")({
            recipe: "core/demo",
            checkoutPath: f.checkout,
            noCache: true,
            timeoutMinutes: 5,
          }, f.context)
        ),
      Error,
      "produced no packages",
    );
  } finally {
    await f.cleanup();
  }
});

Deno.test("importOutputs records the result and throws when the import fails", async () => {
  const f = await fixture('echo "error: bad signature" >&2; exit 1');
  try {
    await assertRejects(
      () =>
        f.run(() => exec("importOutputs")({ repository: "local" }, f.context)),
      Error,
      "import failed for local: error: bad signature",
    );
    assertEquals(f.written[0].spec, "import-result");
    assertEquals(f.written[0].data.success, false);
  } finally {
    await f.cleanup();
  }
});

Deno.test("recipeFile requires an absolute checkout and builds the recipe path", () => {
  assertEquals(
    recipeFile("/work/tree", "core/zlib-ng"),
    "/work/tree/recipes/core/zlib-ng/recipe.kdl",
  );
  assertThrows(() => recipeFile("relative", "core/x"), Error, "absolute");
  assertEquals(firstLine("\n  \nfirst\nsecond"), "first");
});

Deno.test("recipe names must be <category>/<name>", () => {
  const schema = model.methods.build.arguments;
  assertEquals(
    schema.safeParse({ recipe: "../etc", checkoutPath: "/w" }).success,
    false,
  );
  assertEquals(
    schema.safeParse({ recipe: "core/zlib-ng", checkoutPath: "/w" }).success,
    true,
  );
});

// --- run-scoped repositories and cleanup ------------------------------------

const execMethod = (name: "importOutputs" | "discardBuild" | "gc") =>
  // deno-lint-ignore no-explicit-any
  (model.methods[name] as any).execute as (
    args: Record<string, unknown>,
    // deno-lint-ignore no-explicit-any
    context: any,
  ) => Promise<unknown>;

const RUN = "292642f0-7ff3-48ba-9761-d1e5b87b4252";
const DAY = 24 * 60 * 60 * 1000;

async function makeOld(path: string, days: number) {
  const when = new Date(Date.now() - days * DAY);
  await Deno.utime(path, when, when);
}

async function exportBuild(root: string, tuple: string, arch = "x86_64") {
  const dir = join(root, "mere", "dev", "outputs", `${tuple}-${arch}`);
  await Deno.mkdir(dir, { recursive: true });
  const archive = join(dir, `${tuple}-${arch}-${"a".repeat(64)}.pkg.tar.zst`);
  await Deno.writeTextFile(archive, "archive");
  return archive;
}

Deno.test("importOutputs imports only the named archives into a repository made for the run", async () => {
  const f = await fixture('printf "%s\\n" "$*" >> "$0.log"; exit 0');
  try {
    const archive = await exportBuild(f.root, "demo-1.0-1");
    const repo = join(f.root, "mere", "dev", "repo", "run-292642f0-7ff3");
    await Deno.mkdir(repo, { recursive: true });
    await Deno.writeTextFile(join(repo, "stale"), "an earlier attempt");
    await f.run(() =>
      execMethod("importOutputs")(
        { repository: "", runId: RUN, archives: [archive] },
        f.context,
      )
    );
    assertEquals(
      (await Deno.readTextFile(join(f.base, "mere.log"))).trim(),
      `--root ${f.root} dev import run-292642f0-7ff3 ${archive} --force`,
    );
    assertEquals(f.written[0].data.repository, "run-292642f0-7ff3");
    assertEquals(f.written[0].data.archives, [archive]);
    await assertRejects(() => Deno.stat(join(repo, "stale")));
  } finally {
    await f.cleanup();
  }
});

Deno.test("importOutputs refuses a run repository without archives, a bad run id, and archives from elsewhere", async () => {
  const f = await fixture("exit 0");
  try {
    const archive = await exportBuild(f.root, "demo-1.0-1");
    const run = (args: Record<string, unknown>) =>
      f.run(() => execMethod("importOutputs")(args, f.context));
    await assertRejects(
      () => run({ repository: "", runId: RUN }),
      Error,
      "pass archives",
    );
    await assertRejects(
      () => run({ repository: "run-x", archives: [] }),
      Error,
      "pass archives",
    );
    await assertRejects(
      () => run({ repository: "", runId: "nope", archives: [archive] }),
      Error,
      "workflow run id",
    );
    await assertRejects(
      () => run({ repository: "local", archives: ["/etc/passwd"] }),
      Error,
      "not a package archive",
    );
    assertEquals(f.written.length, 0);
  } finally {
    await f.cleanup();
  }
});

Deno.test("discardBuild removes one build's export, workspaces and run repository and nothing else", async () => {
  const f = await fixture("exit 0");
  try {
    const dev = join(f.root, "mere", "dev");
    await exportBuild(f.root, "demo-1.0-1");
    await exportBuild(f.root, "demo-1.0-10");
    await exportBuild(f.root, "other-2.0-1");
    for (
      const dir of [
        join(dev, "build", "demo-1.0-1-0123456789abcdef"),
        join(dev, "build", "demo-1.0-10-0123456789abcdef"),
        join(dev, "build", "other-2.0-1-0123456789abcdef"),
        join(dev, "repo", "run-292642f0-7ff3"),
        join(dev, "repo", "run-other"),
        join(dev, "repo", "local"),
      ]
    ) await Deno.mkdir(dir, { recursive: true });
    const discard = (repository: string) =>
      f.run(() =>
        execMethod("discardBuild")(
          { name: "demo", version: "1.0", release: 1, repository },
          f.context,
        )
      );
    await discard("run-292642f0-7ff3");
    const left = async (parent: string) => {
      const names: string[] = [];
      for await (const entry of Deno.readDir(join(dev, parent))) {
        names.push(entry.name);
      }
      return names.sort();
    };
    assertEquals(await left("outputs"), [
      "demo-1.0-10-x86_64",
      "other-2.0-1-x86_64",
    ]);
    assertEquals(await left("build"), [
      "demo-1.0-10-0123456789abcdef",
      "other-2.0-1-0123456789abcdef",
    ]);
    assertEquals(await left("repo"), ["local", "run-other"]);
    const result = f.written.at(-1)!;
    assertEquals(result.spec, "discard-result");
    assertEquals(
      (result.data.removed as { category: string }[]).map((r) => r.category)
        .sort(),
      ["build-output", "build-workspace", "run-repository"],
    );
    assertEquals(result.data.repositoryKept, false);
    // A shared repository is never removed.
    await exportBuild(f.root, "demo-1.0-1");
    await discard("local");
    assertEquals(await left("repo"), ["local", "run-other"]);
    assertEquals(f.written.at(-1)!.data.repositoryKept, true);
    await Deno.stat(join(f.root, "mere", "store"));
  } finally {
    await f.cleanup();
  }
});

Deno.test("gc reports by default and, with apply, removes only old build state", async () => {
  const f = await fixture("exit 0");
  const previous = Deno.env.get("SWAMP_REPO_DIR");
  Deno.env.set("SWAMP_REPO_DIR", f.base);
  try {
    const dev = join(f.root, "mere", "dev");
    const evidence = join(f.base, ".swamp", "mere-dev");
    const old = [
      join(dev, "build", "demo-1.0-1-0123456789abcdef"),
      join(dev, "outputs", "demo-1.0-1-x86_64"),
      join(dev, "repo", "run-292642f0-7ff3"),
      join(evidence, "candidate-smoke", "run-abc"),
      join(evidence, "lifecycle", "run-def"),
    ];
    const recent = [
      join(dev, "build", "demo-1.0-2-0123456789abcdef"),
      join(dev, "repo", "run-recent"),
      join(evidence, "candidate-smoke", "run-new"),
    ];
    const never = [
      join(dev, "repo", "local"),
      join(f.root, "mere", "store"),
      join(f.root, "mere", "keys"),
    ];
    for (const dir of [...old, ...recent]) {
      await Deno.mkdir(dir, { recursive: true });
      await Deno.writeTextFile(join(dir, "file"), "x".repeat(2048));
    }
    await Deno.mkdir(join(dev, "repo", "local"), { recursive: true });
    for (const dir of old) await makeOld(dir, 10);
    await makeOld(join(dev, "repo", "local"), 400);
    const gc = (apply: boolean) =>
      f.run(() => execMethod("gc")({ olderThanDays: 7, apply }, f.context));
    const exists = async (path: string) => {
      try {
        await Deno.stat(path);
        return true;
      } catch {
        return false;
      }
    };

    await gc(false);
    const report = f.written.at(-1)!;
    assertEquals(report.spec, "gc-result");
    assertEquals(report.data.apply, false);
    assertEquals(
      (report.data.items as { path: string; removed: boolean }[]).map((i) =>
        i.path
      ).sort(),
      [...old].sort(),
    );
    assertEquals(report.data.removedBytes, 0);
    assertEquals((report.data.bytes as number) >= 5 * 2048, true);
    for (const dir of old) assertEquals(await exists(dir), true);

    await gc(true);
    const done = f.written.at(-1)!;
    assertEquals(done.data.apply, true);
    assertEquals(done.data.removedBytes, done.data.bytes);
    for (const dir of old) assertEquals(await exists(dir), false);
    for (const dir of [...recent, ...never]) {
      assertEquals(await exists(dir), true, dir);
    }
  } finally {
    if (previous === undefined) Deno.env.delete("SWAMP_REPO_DIR");
    else Deno.env.set("SWAMP_REPO_DIR", previous);
    await f.cleanup();
  }
});

Deno.test("gc runs mere store clean only when asked, and as a dry run unless applied", async () => {
  const f = await fixture(
    'printf "%s\\n" "$*" >> "$0.log"; echo cleaned; exit 0',
  );
  const previous = Deno.env.get("SWAMP_REPO_DIR");
  Deno.env.set("SWAMP_REPO_DIR", f.base);
  try {
    await f.run(() =>
      execMethod("gc")({ olderThanDays: 7, cleanStore: true }, f.context)
    );
    assertEquals(
      (await Deno.readTextFile(join(f.base, "mere.log"))).trim(),
      `--root ${f.root} store clean --dry-run`,
    );
    assertEquals(
      (f.written.at(-1)!.data.store as { dryRun: boolean }).dryRun,
      true,
    );
    await f.run(() =>
      execMethod("gc")(
        { olderThanDays: 7, cleanStore: true, apply: true },
        f.context,
      )
    );
    const lines = (await Deno.readTextFile(join(f.base, "mere.log"))).trim()
      .split("\n");
    assertEquals(lines.at(-1), `--root ${f.root} store clean`);
  } finally {
    if (previous === undefined) Deno.env.delete("SWAMP_REPO_DIR");
    else Deno.env.set("SWAMP_REPO_DIR", previous);
    await f.cleanup();
  }
});

Deno.test("runBounded stops a command whose activity stops and reports it as stalled", async () => {
  const started = Date.now();
  const result = await runBounded("sleep", ["30"], {
    timeoutMs: 60_000,
    idle: {
      ms: 200,
      pollMs: 50,
      lastActivity: () => Promise.resolve(undefined),
    },
  });
  assertEquals(result.stalled, true);
  assertEquals(result.exitCode === 0, false);
  assertEquals(Date.now() - started < 10_000, true);
});

Deno.test("runBounded lets a command run while its activity keeps advancing", async () => {
  const result = await runBounded("sleep", ["1"], {
    timeoutMs: 60_000,
    idle: {
      ms: 500,
      pollMs: 50,
      lastActivity: () => Promise.resolve(Date.now()),
    },
  });
  assertEquals(result.stalled, false);
  assertEquals(result.exitCode, 0);
});

Deno.test("runBounded without a watchdog never reports a stall", async () => {
  const result = await runBounded("true", [], { timeoutMs: 60_000 });
  assertEquals(result.stalled, false);
  assertEquals(result.exitCode, 0);
});

Deno.test("build skips cache reads only when noCache is asked for", async () => {
  const log = await Deno.makeTempFile({ prefix: "mere-calls-" });
  const f = await fixture("exit 0");
  try {
    await Deno.writeTextFile(
      join(f.base, "mere"),
      `#!/bin/sh\necho "$@" >> '${log}'\n${exportScript(f.root, "x86_64")}\n`,
    );
    const base = {
      recipe: "core/demo",
      checkoutPath: f.checkout,
      timeoutMinutes: 5,
    };
    await f.run(() => exec("build")(base, f.context));
    await f.run(() => exec("build")({ ...base, noCache: true }, f.context));
    const calls = (await Deno.readTextFile(log)).trim().split("\n");
    assertEquals(calls.length, 2);
    assertEquals(calls[0].includes("--no-cache"), false);
    assertEquals(calls[1].includes("--no-cache"), true);
    const records = f.written.filter((w) => w.spec === "build-result");
    assertEquals(records.map((r) => r.data.noCache), [false, true]);
  } finally {
    await Deno.remove(log);
    await f.cleanup();
  }
});

Deno.test("build links the root's cache to the shared build cache", async () => {
  const f = await fixture("exit 0");
  try {
    await Deno.writeTextFile(
      join(f.base, "mere"),
      `#!/bin/sh\n${exportScript(f.root, "x86_64")}\n`,
    );
    const shared = join(f.base, "shared-cache");
    const context = {
      ...f.context,
      globalArgs: { ...f.context.globalArgs, buildCacheDir: shared },
    };
    await f.run(() =>
      exec("build")(
        { recipe: "core/demo", checkoutPath: f.checkout, timeoutMinutes: 5 },
        context,
      )
    );
    assertEquals(
      await Deno.readLink(join(f.root, "mere", "dev", "cache")),
      shared,
    );
  } finally {
    await f.cleanup();
  }
});

Deno.test("build leaves the root's own cache alone without a shared cache", async () => {
  const f = await fixture("exit 0");
  try {
    await Deno.writeTextFile(
      join(f.base, "mere"),
      `#!/bin/sh\n${exportScript(f.root, "x86_64")}\n`,
    );
    await f.run(() =>
      exec("build")(
        { recipe: "core/demo", checkoutPath: f.checkout, timeoutMinutes: 5 },
        f.context,
      )
    );
    await assertRejects(
      () => Deno.readLink(join(f.root, "mere", "dev", "cache")),
      Error,
      "",
    );
  } finally {
    await f.cleanup();
  }
});

Deno.test("build stops a stalled build, says why, and keeps the failure record", async () => {
  const f = await fixture("exec sleep 30");
  try {
    const started = Date.now();
    await assertRejects(
      () =>
        f.run(() =>
          exec("build")({
            recipe: "core/demo",
            checkoutPath: f.checkout,
            timeoutMinutes: 5,
            idleMinutes: 0.01,
          }, f.context)
        ),
      Error,
      "build.log did not change for 0.01 minutes",
    );
    assertEquals(Date.now() - started < 15_000, true);
    const record = f.written.find((w) => w.spec === "build-result")!.data;
    assertEquals(record.ok, false);
    assertStringIncludes(
      record.errorLine as string,
      "phases that completed stay in the build cache",
    );
  } finally {
    await f.cleanup();
  }
});
