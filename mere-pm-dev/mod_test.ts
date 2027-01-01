import {
  assertEquals,
  assertRejects,
  assertThrows,
} from "jsr:@std/assert@1.0.19";
import { parse } from "jsr:@std/yaml@1.0.12";
import {
  declaredTests,
  DEFAULT_ZIG_VERSION,
  DEV_PACKAGES,
  failedStep,
  fixedArgv,
  focusedArgv,
  minimumZigVersion,
  model,
  outOfScope,
  parseZigTestOutput,
  resultIdentity,
  REVIEW_PATCH_RELATIVE_PATH,
  runInShell,
  runWithOwnStderr,
  truncate,
  writeReviewPacket,
  zigMismatch,
} from "./mod.ts";

Deno.test("source paths must be absolute", () => {
  assertThrows(
    () => model.methods.build.arguments.parse({ sourcePath: "relative" }),
    Error,
    "absolute path",
  );
});

Deno.test("fixedArgv keeps package-manager validation commands bounded", () => {
  assertEquals(fixedArgv("fmtCheck"), [
    "zig",
    "fmt",
    "--check",
    "src",
    "build.zig",
    "build.zig.zon",
  ]);
  assertEquals(fixedArgv("build"), ["zig", "build"]);
  assertEquals(fixedArgv("test"), ["zig", "build", "test", "--summary", "all"]);
  assertEquals(fixedArgv("releaseBuild"), [
    "zig",
    "build",
    "-Doptimize=ReleaseSmall",
    "-Dcpu=baseline",
  ]);
  assertEquals(fixedArgv("smoke"), ["./zig-out/bin/mere", "describe"]);
});

Deno.test("each method has a distinct stable result identity", () => {
  assertEquals(resultIdentity("fmtCheck"), "fmt-result");
  assertEquals(resultIdentity("build"), "build-result");
  assertEquals(resultIdentity("test"), "test-result");
  assertEquals(resultIdentity("releaseBuild"), "baseline-build-result");
  assertEquals(resultIdentity("smoke"), "smoke-result");
});

Deno.test("truncate keeps the start and the end of capped output", () => {
  assertEquals(truncate("abc", 3), { text: "abc", truncated: false });
  assertEquals(truncate("abcdefgh", 4), {
    text: "ab\n... [4 bytes truncated] ...\ngh",
    truncated: true,
  });
});

// Trimmed from a real Zig 0.17.1 `zig build test --summary all` run of Mere
// with one deliberately failing test. The dinitctl lines come from other,
// passing tests that exercise failure paths; the runner attaches them to the
// failing test because they were on the same stderr.
const ZIG_FAILED_RUN = `test
+- run test 979 pass, 7 skip, 1 fail (987 total)
error: 'hash.test.probe: deliberately failing' failed:
       refused
       dinitctl reload failed for 'worker'
       dinitctl restart failed for 'worker'
       expected noise from a passing test
       expected 1, found 2
       /home/user/mere/src/hash.zig:1260:5: 0x2453570 in test.probe: deliberately failing (all_tests.zig)
           try std.testing.expectEqual(@as(u32, 1), 2);
           ^
failed command: cd . && ./.zig-cache/o/3491dd7bea15440af26e73205d1d1cd4/test --cache-dir=./.zig-cache --seed=0x36c0327a --listen=-

Build Summary: 49/51 steps succeeded (1 failed); 1027/1035 tests passed (7 skipped, 1 failed)
test transitive failure
+- run test 979 pass, 7 skip, 1 fail (987 total)
`;

Deno.test("the failing test is named, not the stderr noise attached to it", () => {
  assertEquals(parseZigTestOutput(ZIG_FAILED_RUN), {
    buildSummary:
      "49/51 steps succeeded (1 failed); 1027/1035 tests passed (7 skipped, 1 failed)",
    failures: [{
      test: "hash.test.probe: deliberately failing",
      reason: "failed",
    }],
    errors: [],
    failedSteps: ["run test"],
  });
});

Deno.test("leaks, timeouts, crashes and compile errors are all reported", () => {
  const report = parseZigTestOutput([
    "error: 'a.test.leaky' leaked 2 allocations:",
    "error: 'b.test.slow' timed out after 30s with stderr:",
    "error: 'c.test.crash' terminated with signal ABRT",
    "src/x.zig:3:9: error: use of undeclared identifier 'y'",
    "error: src/install.zig has 24 error-dropping sites; the baseline allows 23",
    "       error: 'indented.lines' are test stderr, not results",
  ].join("\n"));
  assertEquals(report.failures, [
    { test: "a.test.leaky", reason: "leaked 2 allocations" },
    { test: "b.test.slow", reason: "timed out after 30s" },
    { test: "c.test.crash", reason: "terminated with signal ABRT" },
  ]);
  assertEquals(report.errors, [
    "src/x.zig:3:9: error: use of undeclared identifier 'y'",
    "error: src/install.zig has 24 error-dropping sites; the baseline allows 23",
  ]);
});

async function runTestMethod(
  replies: Array<Record<string, unknown> | null>,
  zon = "",
) {
  const source = await Deno.makeTempDir();
  await Deno.writeTextFile(`${source}/build.zig`, "");
  await Deno.writeTextFile(`${source}/build.zig.zon`, zon);
  const written: Record<string, unknown>[] = [];
  let call = 0;
  // A reply of null stands for a shell call that fails outright.
  const { calls, context } = fakeContext(() => {
    const reply = replies[call++];
    return reply === null
      ? { ok: false, error: { message: "shell unavailable" } }
      : { ok: true, resources: [{ attributes: reply }] };
  });
  const logs: Array<{ message: string; fields?: Record<string, unknown> }> = [];
  const logger = {
    info: (message: string, fields?: Record<string, unknown>) =>
      logs.push({ message, fields }),
    error: (message: string, fields?: Record<string, unknown>) =>
      logs.push({ message, fields }),
  };
  try {
    await model.methods.test.execute({ sourcePath: source }, {
      ...context,
      logger,
      writeResource: (
        _name: string,
        _key: string,
        attributes: Record<string, unknown>,
      ) => {
        written.push(attributes);
        return Promise.resolve({});
      },
    });
  } finally {
    await Deno.remove(source, { recursive: true });
  }
  assertEquals(written.length, 1);
  return { calls, result: written[0], logs };
}

const failedRun = {
  exitCode: 1,
  stdout: "",
  stderr: ZIG_FAILED_RUN,
  truncated: false,
  success: false,
};
const passedRun = {
  exitCode: 0,
  stdout: "",
  stderr: "",
  truncated: false,
  success: true,
};

Deno.test("a passing test run is not rerun", async () => {
  const { calls, result } = await runTestMethod([passedRun]);
  assertEquals(calls.length, 1);
  assertEquals(result.success, true);
  assertEquals(result.failures, []);
  assertEquals(result.rerun, undefined);
});

Deno.test("a test that fails then passes is listed as flaky, and the run still fails", async () => {
  const { calls, result } = await runTestMethod([failedRun, passedRun]);
  assertEquals(calls.length, 2);
  assertEquals(result.success, false);
  assertEquals(result.exitCode, 1);
  assertEquals(result.flakyTests, ["hash.test.probe: deliberately failing"]);
  assertEquals((result.rerun as Record<string, unknown>).success, true);
});

Deno.test("a test that fails twice is not flaky", async () => {
  const { result } = await runTestMethod([failedRun, failedRun]);
  assertEquals(result.flakyTests, []);
  assertEquals(
    (result.rerun as Record<string, unknown>).failures,
    [{ test: "hash.test.probe: deliberately failing", reason: "failed" }],
  );
});

Deno.test("a build that fails without failing tests is not rerun", async () => {
  const { calls, result } = await runTestMethod([{
    ...failedRun,
    stderr: "src/x.zig:3:9: error: use of undeclared identifier 'y'\n",
  }]);
  assertEquals(calls.length, 1);
  assertEquals(result.errors, [
    "src/x.zig:3:9: error: use of undeclared identifier 'y'",
  ]);
  assertEquals(result.rerun, undefined);
});

Deno.test("packaged delivery workflow checks formatting before the test run", async () => {
  const text = await Deno.readTextFile(
    new URL("./mere-change.yaml", import.meta.url),
  );
  const order = [
    "methodName: fmtCheck",
    "methodName: test",
    "methodName: releaseBuild",
    "methodName: smoke",
    "methodName: worktree_diff",
    "methodName: reviewPacket",
    'workflowIdOrName: "@atalanta/external-reviewer/external-review-findings"',
  ]
    .map((needle) => text.indexOf(needle));
  assertEquals(order.every((index) => index >= 0), true);
  assertEquals([...order].sort((a, b) => a - b), order);
});

Deno.test("the check workflow reviews the change and pushes nothing", async () => {
  const text = await Deno.readTextFile(
    new URL("./mere-change.yaml", import.meta.url),
  );
  // Findings are read and fixed before anything reaches the repository:
  // delivery is @jeremy/mere-change-deliver's, given this run's id.
  assertEquals(text.includes("@jeremy/mere-delivery/deliver-change"), false);
  assertEquals(text.includes("prModel"), false);
  assertEquals(text.includes("methodName: commit"), false);
  assertEquals(text.includes("methodName: push"), false);
  assertEquals(text.includes("changeKind"), true);
  // A truthy swamp guard skips its step, so the review must be guarded by
  // the version-release case; the inverse skipped every implementation review.
  assertEquals(
    text.includes('guard: ${{ inputs.changeKind == "version-release" }}'),
    true,
  );
  assertEquals(text.includes('inputs.changeKind != "version-release"'), false);
  assertEquals(text.includes("reviewerModel: mere-adversarial-reviewer"), true);
  assertEquals(
    text.includes(
      'workflowIdOrName: "@atalanta/external-reviewer/external-review-findings"',
    ),
    true,
  );
  // The reviewer records its factory, workItem and artifact in the invocation
  // content tags. Querying the swamp-level tags never matches, which made the
  // assert fail even after a passing review.
  assertEquals(text.includes("attributes.tags.workItem"), true);
  assertEquals(text.includes("tags.workflowRunId"), false);
  assertEquals(text.includes("size(data.query("), true);
});

type WorkflowStep = {
  name: string;
  guard?: string;
  dependsOn?: { step: string }[];
  task: {
    type?: string;
    expr?: string;
    modelType?: string;
    modelName?: string;
    methodName?: string;
    workflowIdOrName?: string;
    inputs?: Record<string, unknown>;
  };
};

async function deliverWorkflow() {
  return parse(
    await Deno.readTextFile(
      new URL("./mere-change-deliver.yaml", import.meta.url),
    ),
  ) as {
    name: string;
    inputs: { required: string[] };
    jobs: { steps: WorkflowStep[] }[];
  };
}

Deno.test("the delivery workflow pushes only the patch a passing check run reviewed", async () => {
  const workflow = await deliverWorkflow();
  assertEquals(workflow.name, "@jeremy/mere-change-deliver");
  assertEquals(workflow.inputs.required.includes("checkRun"), true);
  const steps = workflow.jobs.flatMap((job) => job.steps);
  // Each step waits for the one before, so nothing is delivered unless
  // every gate before it passed.
  for (const [i, step] of steps.entries()) {
    if (i === 0) continue;
    assertEquals(step.dependsOn?.[0].step, steps[i - 1].name);
    assertEquals(step.guard, undefined);
  }
  assertEquals(steps.map((s) => s.name), [
    "assert-check-run",
    "assert-check-review",
    "inspect-candidate-branch",
    "assert-candidate-branch",
    "change-diff",
    "review-packet",
    "assert-unchanged",
    "deliver-change",
  ]);
  const step = (name: string) => steps.find((s) => s.name === name)!;

  // The check run's results, not this run's: nothing is rebuilt.
  const checked = String(step("assert-check-run").task.expr);
  for (
    const spec of [
      "fmt-result",
      "test-result",
      "baseline-build-result",
      "smoke-result",
      "review-packet",
    ]
  ) {
    assertEquals(
      checked.includes(`"mere-pm-" + inputs.checkRun, "${spec}")`),
      true,
    );
  }
  assertEquals(checked.includes("attributes.baseSha == inputs.baseSha"), true);
  assertEquals(
    checked.includes("attributes.sourcePath == inputs.worktreePath"),
    true,
  );
  const review = String(step("assert-check-review").task.expr);
  assertEquals(
    review.includes("attributes.tags.workItem == \"' + inputs.checkRun"),
    true,
  );
  assertEquals(review.includes('verdict == "pass"'), true);

  // The patch as it stands now must be the one the check run reviewed.
  const unchanged = String(step("assert-unchanged").task.expr);
  assertEquals(
    unchanged.includes(
      '"mere-pm-" + run.id, "review-packet")[0].attributes.sha256',
    ),
    true,
  );
  assertEquals(
    unchanged.includes(
      '"mere-pm-" + inputs.checkRun, "review-packet")[0].attributes.sha256',
    ),
    true,
  );

  const deliver = step("deliver-change").task;
  assertEquals(
    deliver.workflowIdOrName,
    "@jeremy/mere-delivery/deliver-change",
  );
  assertEquals(deliver.inputs?.rationale, "${{ inputs.rationale }}");
  assertEquals(deliver.inputs?.issueAction, "${{ inputs.issueAction }}");
  assertEquals(deliver.inputs?.prBinding, "${{ inputs.prModel }}");
  assertEquals(deliver.inputs?.profile, "mere");
  assertEquals(deliver.inputs?.repository, "jhuntwork/mere");
  assertEquals(
    String(deliver.inputs?.checkDetail).includes("inputs.checkRun"),
    true,
  );
});

function fakeContext(
  reply: (options: Record<string, unknown>) => unknown,
  globalArgs: Record<string, unknown> = {},
) {
  const calls: Record<string, unknown>[] = [];
  return {
    calls,
    context: {
      globalArgs: model.globalArguments.parse(globalArgs),
      runModel: (options: Record<string, unknown>) => {
        calls.push(options);
        return Promise.resolve(reply(options) as never);
      },
      writeResource: () => Promise.resolve({}),
    },
  };
}

Deno.test("commands run in the named mere-shell with the default dev packages", async () => {
  const { calls, context } = fakeContext(() => ({
    ok: true,
    resources: [{
      attributes: {
        exitCode: 0,
        stdout: "ok",
        stderr: "",
        truncated: false,
        success: true,
      },
    }],
  }));
  const result = await runInShell(["zig", "build"], "/work/mere", context);
  assertEquals(result.success, true);
  assertEquals(calls.length, 1);
  assertEquals(calls[0].modelType, "@jeremy/mere-shell");
  assertEquals(calls[0].name, "mere-shell-pm");
  assertEquals(calls[0].method, "run");
  assertEquals(calls[0].arguments, {
    packages: DEV_PACKAGES.map((name) =>
      name === "zig" ? { name, version: DEFAULT_ZIG_VERSION } : name
    ),
    argv: ["zig", "build"],
    workdir: "/work/mere",
  });
  assertEquals(DEV_PACKAGES.includes("zig"), true);
});

// What Mere 0.30.0 writes to stderr before it runs the command.
const SHELL_MESSAGES =
  "install shell-90b042243769\n  profile is already up to date\n";

/** Run the command for real, as a Mere shell that first reports its profile. */
function messagingShell(started = true) {
  return fakeContext((options) => {
    const { argv } = options.arguments as { argv: string[] };
    const output = started
      // swamp-quality-ignore deno-command: runs the test's own argv
      ? new Deno.Command(argv[0], { args: argv.slice(1) }).outputSync()
      : { code: 1, stdout: new Uint8Array(), stderr: new Uint8Array() };
    const text = new TextDecoder();
    return {
      ok: true,
      resources: [{
        attributes: {
          exitCode: output.code,
          stdout: text.decode(output.stdout),
          stderr: SHELL_MESSAGES + text.decode(output.stderr),
          truncated: false,
          success: output.code === 0,
        },
      }],
    };
  });
}

Deno.test("the shell's own messages are not the command's stderr", async () => {
  const { context } = messagingShell();
  const quiet = await runWithOwnStderr(["echo", "a  b", "$0"], "/w", context);
  assertEquals(quiet.stdout, "a  b $0\n");
  assertEquals(quiet.stderr, "");
  assertEquals(quiet.success, true);
});

Deno.test("what the command writes to stderr is kept, with its exit code", async () => {
  const { context } = messagingShell();
  const noisy = await runWithOwnStderr(
    ["sh", "-c", "echo warning >&2; exit 3"],
    "/w",
    context,
  );
  assertEquals(noisy.stderr, "warning\n");
  assertEquals(noisy.exitCode, 3);
});

Deno.test("a shell that never starts the command keeps its messages", async () => {
  const { context } = messagingShell(false);
  const failed = await runWithOwnStderr(["true"], "/w", context);
  assertEquals(failed.stderr, SHELL_MESSAGES);
  assertEquals(failed.success, false);
});

Deno.test("smoke records the exact argv and only the built CLI's stderr", async () => {
  const source = await Deno.makeTempDir();
  const written: Record<string, unknown>[] = [];
  try {
    await Deno.writeTextFile(`${source}/build.zig`, "");
    await Deno.writeTextFile(`${source}/build.zig.zon`, "");
    const { calls, context } = fakeContext((options) => {
      const { argv } = options.arguments as { argv: string[] };
      return {
        ok: true,
        resources: [{
          attributes: {
            exitCode: 0,
            stdout: "{}",
            // argv[3] is the mark the starting shell prints.
            stderr: `${SHELL_MESSAGES}${argv[3]}\n`,
            truncated: false,
            success: true,
          },
        }],
      };
    });
    await model.methods.smoke.execute({ sourcePath: source }, {
      ...context,
      writeResource: (
        _name: string,
        _key: string,
        attributes: Record<string, unknown>,
      ) => {
        written.push(attributes);
        return Promise.resolve({});
      },
    });
    assertEquals(calls.length, 1);
  } finally {
    await Deno.remove(source, { recursive: true });
  }
  assertEquals(written[0].argv, fixedArgv("smoke"));
  assertEquals(written[0].stderr, "");
  assertEquals(written[0].success, true);
});

Deno.test("shell and packages can be overridden per definition", async () => {
  const { calls, context } = fakeContext(
    () => ({
      ok: true,
      resources: [{
        attributes: {
          exitCode: 0,
          stdout: "",
          stderr: "",
          truncated: false,
          success: true,
        },
      }],
    }),
    { shell: "my-shell", packages: ["zig", "make"], zigVersion: "0.18.0" },
  );
  await runInShell(["zig", "version"], "/w", context);
  assertEquals(calls[0].name, "my-shell");
  assertEquals((calls[0].arguments as { packages: unknown[] }).packages, [
    { name: "zig", version: "0.18.0" },
    "make",
  ]);
});

Deno.test("an empty zigVersion leaves zig unpinned", async () => {
  const { calls, context } = fakeContext(
    () => ({
      ok: true,
      resources: [{
        attributes: {
          exitCode: 0,
          stdout: "",
          stderr: "",
          truncated: false,
          success: true,
        },
      }],
    }),
    { packages: ["zig"], zigVersion: "" },
  );
  await runInShell(["zig", "version"], "/w", context);
  assertEquals((calls[0].arguments as { packages: unknown[] }).packages, [
    "zig",
  ]);
});

Deno.test("the minimum Zig version is read from build.zig.zon", () => {
  assertEquals(
    minimumZigVersion(
      '.{\n    .name = .mere,\n    .minimum_zig_version = "0.17.0",\n}',
    ),
    "0.17.0",
  );
  assertEquals(minimumZigVersion(".{ .name = .mere }"), undefined);
});

Deno.test("a Zig of another minor release, or an older patch, is refused", () => {
  assertEquals(zigMismatch("0.17.1\n", "0.17.0"), undefined);
  assertEquals(zigMismatch("0.17.0", "0.17.0"), undefined);
  assertEquals(
    zigMismatch("0.16.0\n", "0.17.0"),
    "the shell has Zig 0.16.0 but build.zig.zon needs 0.17.0 (same minor release, at least that patch); set the zigVersion global argument",
  );
  assertEquals(zigMismatch("0.18.0", "0.17.0") !== undefined, true);
  assertEquals(zigMismatch("0.17.0", "0.17.2") !== undefined, true);
  assertEquals(zigMismatch("", "0.17.0") !== undefined, true);
  // The first run of a shell prints Mere's install log ahead of the output.
  assertEquals(
    zigMismatch(
      "building shell profile\n  zig-0.16.0 installed\n0.16.0\n",
      "0.17.0",
    ),
    "the shell has Zig 0.16.0 but build.zig.zon needs 0.17.0 (same minor release, at least that patch); set the zigVersion global argument",
  );
});

Deno.test("a failed shell call is reported as an error, not a result", async () => {
  const { context } = fakeContext(() => ({
    ok: false,
    error: { message: "pre-flight failed" },
  }));
  await assertRejects(
    () => runInShell(["zig", "build"], "/w", context),
    Error,
    "pre-flight failed",
  );
});

Deno.test("an unavailable runModel is reported, not silently skipped", async () => {
  await assertRejects(
    () =>
      runInShell(["zig", "build"], "/w", {
        globalArgs: model.globalArguments.parse({}),
        writeResource: () => Promise.resolve({}),
      }),
    Error,
    "runModel is unavailable",
  );
});

Deno.test("package names are constrained before they reach the shell", () => {
  assertEquals(
    model.globalArguments.safeParse({ packages: ["zig; rm -rf /"] }).success,
    false,
  );
  assertEquals(
    model.globalArguments.safeParse({ packages: [] }).success,
    false,
  );
});

const zon17 = '.{ .minimum_zig_version = "0.17.0" }';
const zigVersionReply = (version: string) => ({
  ...passedRun,
  stdout: `${version}\n`,
});

Deno.test("the shell's Zig is checked against build.zig.zon before building", async () => {
  const { calls, result } = await runTestMethod(
    [zigVersionReply("0.17.1"), passedRun],
    zon17,
  );
  assertEquals(
    calls.map((c) => (c.arguments as { argv: string[] }).argv),
    [["zig", "version"], ["zig", "build", "test", "--summary", "all"]],
  );
  assertEquals(result.success, true);
});

Deno.test("a mismatched Zig fails with the reason and builds nothing", async () => {
  const { calls, result } = await runTestMethod(
    [zigVersionReply("0.16.0")],
    zon17,
  );
  assertEquals(calls.length, 1);
  assertEquals(result.success, false);
  assertEquals(
    result.error,
    "the shell has Zig 0.16.0 but build.zig.zon needs 0.17.0 (same minor release, at least that patch); set the zigVersion global argument",
  );
});

Deno.test("a rerun that cannot start keeps the first run's failures", async () => {
  const { result } = await runTestMethod([failedRun, null]);
  assertEquals(result.success, false);
  assertEquals(result.failures, [
    { test: "hash.test.probe: deliberately failing", reason: "failed" },
  ]);
  assertEquals(result.flakyTests, []);
  const rerun = result.rerun as Record<string, unknown>;
  assertEquals(rerun.success, false);
  assertEquals(rerun.error, "mere-shell mere-shell-pm: shell unavailable");
});

Deno.test("the outcome is logged on completion, naming failing tests", async () => {
  const { logs } = await runTestMethod([failedRun, failedRun]);
  const done = logs.at(-1)!;
  assertEquals(
    done.message,
    "{method} finished: success={success} exit={exitCode} in {durationMs} ms",
  );
  assertEquals(done.fields?.method, "test");
  assertEquals(done.fields?.success, false);
  assertEquals(done.fields?.exitCode, 1);
  assertEquals(done.fields?.failingTests, [
    "hash.test.probe: deliberately failing",
  ]);
});

Deno.test("a method that cannot run logs why", async () => {
  const { logs } = await runTestMethod(
    [zigVersionReply("0.16.0")],
    zon17,
  );
  const done = logs.at(-1)!;
  assertEquals(done.message, "{method} could not run: {error}");
  assertEquals(
    done.fields?.error,
    "the shell has Zig 0.16.0 but build.zig.zon needs 0.17.0 (same minor release, at least that patch); set the zigVersion global argument",
  );
});

// Trimmed from the real output of Mere's main after a change lowered a file's
// error-drop count: the check printed its finding without an error: prefix,
// so the step's own name is the only pointer to what failed.
const ZIG_CHECK_FAILED =
  `./src/dinit.zig: 7 error-dropping sites, down from 8; lock it in with 'zig build update-error-drops'
test
+- run exe error_drops failure
error: process exited with code 1
failed command: ./.zig-cache/o/b5eb/error_drops check ./src ./src/tools/error_drops.baseline

Build Summary: 53/55 steps succeeded (1 failed); 1029/1036 tests passed (7 skipped)
test transitive failure
+- run test 980 pass, 7 skip (987 total) 43s MaxRSS:63M
|  +- compile test debug native success 12s MaxRSS:387M
+- run exe error_drops failure
`;

Deno.test("a failed build step is named even when its message is not an error: line", () => {
  const report = parseZigTestOutput(ZIG_CHECK_FAILED);
  assertEquals(report.failedSteps, ["run exe error_drops"]);
  assertEquals(report.failures, []);
});

Deno.test("only steps that failed themselves are named", () => {
  assertEquals(failedStep("test transitive failure"), undefined);
  assertEquals(
    failedStep("+- run test 980 pass, 7 skip (987 total) 43s"),
    undefined,
  );
  assertEquals(
    failedStep("|  +- compile test debug native success 12s MaxRSS:387M"),
    undefined,
  );
  assertEquals(
    failedStep("+- run test 979 pass, 7 skip, 1 fail (987 total)"),
    "run test",
  );
  assertEquals(
    failedStep("+- run test 986 pass (986 total); 2 leaks"),
    "run test",
  );
  assertEquals(
    failedStep("|  +- compile test debug native 3 errors"),
    "compile test debug native",
  );
  assertEquals(
    failedStep("+- run exe error_drops failure"),
    "run exe error_drops",
  );
  assertEquals(failedStep("+- run exe noisy stderr"), "run exe noisy");
});

Deno.test("packaged delivery workflow checks the message before any build, test or review", async () => {
  const workflow = parse(
    await Deno.readTextFile(new URL("./mere-change.yaml", import.meta.url)),
  ) as {
    inputs: { properties: Record<string, { description?: string }> };
    jobs: {
      steps: {
        name: string;
        dependsOn?: { step: string }[];
        task: { methodName?: string; inputs?: Record<string, unknown> };
      }[];
    }[];
  };
  const route = workflow.jobs.flatMap((job) => job.steps);
  assertEquals(route[0].name, "check-message");
  assertEquals(route[0].task.methodName, "composeDeliveryText");
  assertEquals(route[0].task.inputs?.profile, "mere");
  assertEquals(route[0].task.inputs?.paths, "${{ inputs.allowedPaths }}");
  const first = route.find((step) => step.name === "assert-branch")!;
  assertEquals(first.dependsOn?.[0].step, "check-message");
  const { title, rationale } = workflow.inputs.properties;
  assertEquals(title.description?.includes("50"), true);
  assertEquals(title.description?.includes("describeStandards"), true);
  assertEquals(rationale.description?.includes("72"), true);
});

Deno.test("files outside the allowed paths are out of scope; an allowed directory covers what is below it", () => {
  assertEquals(
    outOfScope(
      [
        "src/main.zig",
        "src/cli/pager.zig",
        "src/clix.zig",
        "docs/notes.md",
        "docs/notes.md",
        "build.zig",
      ],
      ["src/main.zig", "src/cli/", "build.zig"],
    ),
    ["docs/notes.md", "src/clix.zig"],
  );
  assertEquals(outOfScope(["a", "b"], ["a", "b"]), []);
});

function packetArgs(sourcePath: string) {
  return model.methods.reviewPacket.arguments.parse({
    sourcePath,
    baseSha: "a".repeat(40),
    patch: "diff --git a/src/x.zig b/src/x.zig\n+é\n",
    files: ["src/x.zig", "notes.txt"],
    allowedPaths: ["src"],
  });
}

Deno.test("a review packet writes the patch inside .git and records what the reviewer needs", async () => {
  const dir = await Deno.makeTempDir();
  try {
    await Deno.mkdir(`${dir}/.git`);
    const written: unknown[][] = [];
    const result = await writeReviewPacket(packetArgs(dir), {
      writeResource: (...args: unknown[]) => {
        written.push(args);
        return Promise.resolve({ handle: true });
      },
    });
    assertEquals(result, { dataHandles: [{ handle: true }] });
    const patchPath = `${dir}/${REVIEW_PATCH_RELATIVE_PATH}`;
    assertEquals(
      await Deno.readTextFile(patchPath),
      "diff --git a/src/x.zig b/src/x.zig\n+é\n",
    );
    assertEquals(written, [[
      "review-packet",
      "review-packet",
      {
        sourcePath: dir,
        baseSha: "a".repeat(40),
        patchPath,
        // Bytes, not characters: é is two.
        bytes: 39,
        sha256:
          "7aa6e487875aef0b4e612770220fa0bd1e03f77915a17f27ffcd3b91a191d59c",
        files: ["notes.txt", "src/x.zig"],
        outOfScope: ["notes.txt"],
      },
    ]]);
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("a review packet refuses a candidate whose .git is not a directory", async () => {
  const dir = await Deno.makeTempDir();
  try {
    const context = { writeResource: () => Promise.resolve({}) };
    await assertRejects(
      () => writeReviewPacket(packetArgs(dir), context),
      Error,
      ".git is not a directory",
    );
    // A linked worktree's .git is a file.
    await Deno.writeTextFile(`${dir}/.git`, "gitdir: /elsewhere\n");
    await assertRejects(
      () => writeReviewPacket(packetArgs(dir), context),
      Error,
      ".git is not a directory",
    );
    assertEquals(
      await Deno.readTextFile(`${dir}/.git`),
      "gitdir: /elsewhere\n",
    );
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("a .git that cannot be read is reported as such, not as missing", async () => {
  const dir = await Deno.makeTempDir();
  try {
    await Deno.mkdir(`${dir}/.git`);
    // Without search permission on the candidate, stat of .git fails with
    // permission denied rather than not found.
    await Deno.chmod(dir, 0o600);
    // Root reads through any mode; there is nothing to show then.
    if (await Deno.stat(`${dir}/.git`).then(() => true, () => false)) return;
    await assertRejects(
      () =>
        writeReviewPacket(packetArgs(dir), {
          writeResource: () => Promise.resolve({}),
        }),
      Error,
      `could not inspect ${dir}/.git`,
    );
  } finally {
    await Deno.chmod(dir, 0o700);
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("a review packet logs what it is about to write and what it wrote", async () => {
  const dir = await Deno.makeTempDir();
  try {
    await Deno.mkdir(`${dir}/.git`);
    const messages: string[] = [];
    await writeReviewPacket(packetArgs(dir), {
      writeResource: () => Promise.resolve({}),
      logger: { info: (message: string) => messages.push(message) },
    });
    assertEquals(messages.length, 2);
    assertEquals(messages[0].startsWith("Writing a review patch"), true);
    assertEquals(messages[1].startsWith("Wrote a {bytes}-byte"), true);
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("review packet arguments need a full base commit and at least one allowed path", () => {
  const args = {
    sourcePath: "/src",
    baseSha: "a".repeat(40),
    patch: "",
    files: [],
    allowedPaths: ["src"],
  };
  const schema = model.methods.reviewPacket.arguments;
  assertEquals(schema.parse(args).baseSha, "a".repeat(40));
  assertThrows(() => schema.parse({ ...args, baseSha: "abc1234" }));
  assertThrows(() => schema.parse({ ...args, allowedPaths: [] }));
  assertThrows(() => schema.parse({ ...args, sourcePath: "src" }));
});

Deno.test("packaged delivery workflow hands the reviewer the review packet", async () => {
  const workflow = parse(
    await Deno.readTextFile(new URL("./mere-change.yaml", import.meta.url)),
  ) as {
    jobs: {
      steps: {
        name: string;
        guard?: string;
        dependsOn?: { step: string }[];
        task: {
          modelType?: string;
          methodName?: string;
          inputs?: Record<string, unknown>;
        };
      }[];
    }[];
  };
  const steps = workflow.jobs.flatMap((job) => job.steps);
  const step = (name: string) => steps.find((s) => s.name === name)!;
  const skipRelease = '${{ inputs.changeKind == "version-release" }}';

  const review = step("adversarial-review");
  const diff = step("change-diff");
  assertEquals(diff.task.modelType, "@swamp/git");
  assertEquals(diff.task.methodName, "worktree_diff");
  assertEquals(diff.task.inputs?.base, "${{ inputs.baseSha }}");
  assertEquals(diff.task.inputs?.repoPath, "${{ inputs.worktreePath }}");
  assertEquals(diff.dependsOn?.[0].step, "assert-smoke");
  // Even an unreviewed version-release change records its patch, which
  // delivery compares with the candidate it pushes.
  assertEquals(diff.guard, undefined);

  const packet = step("review-packet");
  assertEquals(packet.task.methodName, "reviewPacket");
  assertEquals(packet.dependsOn?.[0].step, "change-diff");
  assertEquals(packet.guard, undefined);
  assertEquals(review.guard, skipRelease);
  assertEquals(
    String(packet.task.inputs?.patch).includes("attributes.raw"),
    true,
  );
  assertEquals(
    packet.task.inputs?.allowedPaths,
    "${{ inputs.allowedPaths }}",
  );

  assertEquals(review.dependsOn?.[0].step, "review-packet");
  const prompt = String(review.task.inputs?.prompt);
  for (const field of ["patchPath", "bytes", "outOfScope"]) {
    assertEquals(
      prompt.includes(`"review-packet")[0].attributes.${field}`),
      true,
    );
  }
  assertEquals(prompt.includes("cannot run commands"), true);
});

const FOCUS_SOURCE = `const std = @import("std");

test "adds" {
    try std.testing.expect(true);
}

test "says \\"no\\"" {}

test {
    _ = @import("other.zig");
}

const text =
    \\\\test "inside a string" {}
;
`;

async function runFocused(
  method: "testOnly" | "testRed",
  tests: string[],
  reply: Record<string, unknown>,
) {
  const source = await Deno.makeTempDir();
  await Deno.mkdir(`${source}/src`);
  await Deno.mkdir(`${source}/.git`);
  await Deno.writeTextFile(`${source}/.git/HEAD`, `${"a".repeat(40)}\n`);
  await Deno.writeTextFile(`${source}/build.zig`, "");
  await Deno.writeTextFile(`${source}/build.zig.zon`, "");
  await Deno.writeTextFile(`${source}/src/a.zig`, FOCUS_SOURCE);
  const written: Array<{ name: string; result: Record<string, unknown> }> = [];
  const { calls, context } = fakeContext(() => ({
    ok: true,
    resources: [{ attributes: reply }],
  }));
  const execute = async () =>
    await model.methods[method].execute({ sourcePath: source, tests }, {
      ...context,
      writeResource: (
        name: string,
        _key: string,
        result: Record<string, unknown>,
      ) => {
        written.push({ name, result });
        return Promise.resolve({});
      },
    });
  try {
    await execute();
    await Deno.writeTextFile(`${source}/src/a.zig`, FOCUS_SOURCE + "\n");
    await execute();
  } finally {
    await Deno.remove(source, { recursive: true });
  }
  const [first, second] = written;
  return { calls, name: first.name, result: first.result, second };
}

const zigRun = (stderr: string, success: boolean) => ({
  exitCode: success ? 0 : 1,
  stdout: "",
  stderr,
  truncated: false,
  success,
});
const failedAdds = zigRun(
  "error: 'a.test.adds' failed:\n       expected 1, found 2\nBuild Summary: 50/53 steps succeeded (1 failed); 1/2 tests passed (1 failed)\n",
  false,
);
const passedAdds = zigRun(
  "Build Summary: 53/53 steps succeeded; 2/2 tests passed\n",
  true,
);

Deno.test("a focused run passes each test name to Zig as its own filter", () => {
  assertEquals(focusedArgv(["adds", "takes away"]), [
    "zig",
    "build",
    "test",
    "-Dtest-filter=adds",
    "-Dtest-filter=takes away",
    "--summary",
    "all",
  ]);
});

Deno.test("declared tests are read from the source, unnamed ones counted", () => {
  assertEquals(declaredTests(FOCUS_SOURCE), {
    names: ["adds", 'says "no"'],
    unnamed: 1,
  });
});

Deno.test("testOnly fails when a test it ran was skipped", async () => {
  const { result } = await runFocused(
    "testOnly",
    ["adds"],
    zigRun(
      "Build Summary: 53/53 steps succeeded; 1/2 tests passed (1 skipped)\n",
      true,
    ),
  );
  assertEquals(result.success, false);
  assertEquals(result.exitCode, 0);
  assertEquals(String(result.error).includes("1 skipped"), true);
});

Deno.test("testOnly succeeds when the named tests ran and passed", async () => {
  const { calls, name, result } = await runFocused(
    "testOnly",
    ["adds"],
    passedAdds,
  );
  assertEquals(name, "test-only-result");
  assertEquals(result.success, true);
  assertEquals(result.tests, ["adds"]);
  // One shell call for each of the helper's two runs: no rerun.
  assertEquals(calls.length, 2);
});

Deno.test("testOnly refuses a name no test has, which Zig would pass", async () => {
  const { calls, result } = await runFocused(
    "testOnly",
    ["ads"],
    passedAdds,
  );
  assertEquals(calls.length, 0);
  assertEquals(result.success, false);
  assertEquals(String(result.error).includes('no test named "ads"'), true);
});

Deno.test("testOnly fails when a declared test did not run", async () => {
  // Only the unnamed block ran: the file is not part of any test root.
  const { result } = await runFocused(
    "testOnly",
    ["adds"],
    zigRun("Build Summary: 53/53 steps succeeded; 1/1 tests passed\n", true),
  );
  assertEquals(result.success, false);
  assertEquals(String(result.error).includes("did not all run"), true);
});

Deno.test("testOnly fails when a named test fails, without a rerun", async () => {
  const { calls, result } = await runFocused("testOnly", ["adds"], failedAdds);
  assertEquals(result.success, false);
  assertEquals(result.failures, [{ test: "a.test.adds", reason: "failed" }]);
  assertEquals(calls.length, 2);
});

Deno.test("testRed succeeds when every named test fails, and records the source", async () => {
  const { name, result, second } = await runFocused(
    "testRed",
    ["adds"],
    failedAdds,
  );
  assertEquals(name, "test-red-result");
  assertEquals(result.success, true);
  assertEquals(result.exitCode, 1);
  assertEquals(result.redKind, "failure");
  assertEquals(result.notRed, []);
  assertEquals(result.headCommit, "a".repeat(40));
  assertEquals(/^[0-9a-f]{64}$/.test(String(result.sourceSha256)), true);
  assertEquals(second.result.sourceSha256 === result.sourceSha256, false);
});

Deno.test("testRed names a test that did not fail", async () => {
  const { result } = await runFocused(
    "testRed",
    ["adds", 'says "no"'],
    failedAdds,
  );
  assertEquals(result.success, false);
  assertEquals(result.redKind, undefined);
  assertEquals(result.notRed, ['says "no"']);
});

Deno.test("testRed fails when the tests already pass", async () => {
  const { result } = await runFocused("testRed", ["adds"], passedAdds);
  assertEquals(result.success, false);
  assertEquals(result.notRed, ["adds"]);
});

Deno.test("testRed records a compile error as its own kind", async () => {
  const { result } = await runFocused(
    "testRed",
    ["adds"],
    zigRun(
      "src/a.zig:3:9: error: use of undeclared identifier 'add'\nerror: 1 compilation errors\n",
      false,
    ),
  );
  assertEquals(result.success, true);
  assertEquals(result.redKind, "compile");
});

Deno.test("testRed does not take another build failure for a red", async () => {
  const { result } = await runFocused(
    "testRed",
    ["adds"],
    zigRun('error: invalid option: "test-filter"\n', false),
  );
  assertEquals(result.success, false);
  assertEquals(result.redKind, undefined);
});
