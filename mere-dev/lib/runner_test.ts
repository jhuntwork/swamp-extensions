import { assertEquals, assertRejects } from "./assert_test.ts";
import { runChecked, runCommand } from "./runner.ts";

Deno.test("runner drains both pipes and bounds retained output independently", async () => {
  const result = await runCommand(Deno.execPath(), [
    "eval",
    'await Deno.stdout.write(new TextEncoder().encode("a".repeat(200000) + "OUT")); await Deno.stderr.write(new TextEncoder().encode("b".repeat(200000) + "ERR")); Deno.exit(7);',
  ], { maxOutputBytes: 32 });
  assertEquals(result.exitCode, 7);
  assertEquals(result.stdout, "a".repeat(29) + "OUT");
  assertEquals(result.stderr, "b".repeat(29) + "ERR");
  assertEquals(result.stdoutBytes, 200003);
  assertEquals(result.stderrBytes, 200003);
  assertEquals(result.truncated, true);
});

Deno.test("runner passes argv literally without shell expansion", async () => {
  const literal = "$(echo secret); `echo secret` *";
  const result = await runCommand(Deno.execPath(), [
    "eval",
    "console.log(Deno.args[0])",
    literal,
  ]);
  assertEquals(result.stdout.trim(), literal);
  assertEquals(result.truncated, false);
});

Deno.test("runner rejects an already aborted call before spawning", async () => {
  await assertRejects(
    () =>
      runCommand("does-not-exist", [], {
        signal: AbortSignal.abort(new Error("cancelled")),
      }),
    Error,
    "cancelled",
  );
});

Deno.test("runner cancels a live child after it reports readiness", async () => {
  const directory = await Deno.makeTempDir();
  const ready = `${directory}/ready`;
  const controller = new AbortController();
  const pending = runCommand(Deno.execPath(), [
    "eval",
    `await Deno.writeTextFile(Deno.args[0], "ready"); setInterval(() => {}, 1000); await new Promise(() => {});`,
    ready,
  ], { signal: controller.signal });
  try {
    for (;;) {
      try {
        await Deno.stat(ready);
        break;
      } catch (error) {
        if (!(error instanceof Deno.errors.NotFound)) throw error;
      }
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    controller.abort(new Error("cancel live child"));
    await assertRejects(() => pending, Error, "cancel live child");
  } finally {
    controller.abort();
    await pending.catch(() => {});
    await Deno.remove(directory, { recursive: true });
  }
});

Deno.test("runner streams complete logs without inheriting a cleared environment", async () => {
  const dir = await Deno.makeTempDir();
  const name = "MERE_RUNNER_FIXTURE_TOKEN";
  const before = Deno.env.get(name);
  Deno.env.set(name, "not-for-the-child");
  try {
    const logPaths = { stdout: `${dir}/stdout`, stderr: `${dir}/stderr` };
    const result = await runCommand(Deno.execPath(), [
      "eval",
      `if (Deno.env.has(${
        JSON.stringify(name)
      })) Deno.exit(9); console.log("abc".repeat(100)); console.error("err");`,
    ], { clearEnv: true, logPaths, maxOutputBytes: 8 });
    assertEquals(result.exitCode, 0);
    assertEquals(result.stdout, ("abc".repeat(100) + "\n").slice(-8));
    assertEquals(
      await Deno.readTextFile(logPaths.stdout),
      "abc".repeat(100) + "\n",
    );
    assertEquals(await Deno.readTextFile(logPaths.stderr), "err\n");
  } finally {
    if (before === undefined) Deno.env.delete(name);
    else Deno.env.set(name, before);
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test({
  name: "runner cancels descendants in the isolated process group",
  ignore: Deno.build.os !== "linux",
  fn: async () => {
    const directory = await Deno.makeTempDir();
    const ready = `${directory}/ready`;
    const marker = `${directory}/descendant-survived`;
    const controller = new AbortController();
    const pending = runCommand("/bin/sh", [
      "-c",
      '(sleep 3; touch "$1") & : > "$2"; wait',
      "group-fixture",
      marker,
      ready,
    ], {
      isolatedProcessGroup: true,
      signal: controller.signal,
      timeoutMs: 6_000,
    });
    try {
      for (let attempt = 0;; attempt++) {
        try {
          await Deno.stat(ready);
          break;
        } catch (error) {
          if (!(error instanceof Deno.errors.NotFound) || attempt >= 100) {
            throw error;
          }
        }
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
      controller.abort(new Error("cancel process group"));
      await assertRejects(() => pending, Error, "cancel process group");
      // The descendant holds the output pipes. With leader-only cancellation,
      // it finishes and writes the marker before runCommand can return.
      await assertRejects(() => Deno.stat(marker), Deno.errors.NotFound, "");
    } finally {
      controller.abort();
      await pending.catch(() => {});
      await Deno.remove(directory, { recursive: true });
    }
  },
});

Deno.test("runChecked throws on nonzero exit and returns on zero", async () => {
  await assertRejects(
    () =>
      runChecked(Deno.execPath(), [
        "eval",
        'console.error("boom"); Deno.exit(3);',
      ]),
    Error,
    "code 3: boom",
  );
  const ok = await runChecked(Deno.execPath(), ["eval", "console.log('hi')"]);
  assertEquals(ok.stdout.trim(), "hi");
});
