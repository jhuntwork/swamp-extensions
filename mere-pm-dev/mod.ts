// ABOUTME: Bounded Swamp model for building and validating the Mere package-manager source tree.
// ABOUTME: Runs fixed Zig argv inside a @jeremy/mere-shell namespace and writes review patches; it has no release acquisition, recipe, or publishing authority.
// deno-lint-ignore-file no-import-prefix
import { z } from "npm:zod@4.4.3";

const MAX_OUTPUT_BYTES = 1024 * 1024;
const MERE_BINARY_RELATIVE_PATH = "zig-out/bin/mere";

export type Method = "fmtCheck" | "build" | "test" | "releaseBuild" | "smoke";
type ResourceName =
  | "fmt-result"
  | "build-result"
  | "test-result"
  | "test-only-result"
  | "test-red-result"
  | "baseline-build-result"
  | "smoke-result"
  | "review-packet";

/**
 * Where `reviewPacket` writes the patch, relative to the candidate checkout:
 * inside `.git`, so it is never part of the working tree, cannot be staged or
 * delivered, and goes when the checkout does.
 */
export const REVIEW_PATCH_RELATIVE_PATH = ".git/mere-review.patch";

/** Packages of the Mere project's own development profile. */
export const DEV_PACKAGES = [
  "zig",
  "bash",
  "busybox",
  "ca-certs",
  "cmake",
  "curl",
  "llvm",
  "make",
  "musl-dev",
  "perl",
  "pkgconf",
  "python",
] as const;

const PackageNameSchema = z.string().regex(
  /^[A-Za-z0-9@._+:/-]+$/,
  "package names may contain only package identifier characters",
);

/**
 * Zig the shell installs unless a definition says otherwise. Raise it when
 * Mere's build.zig.zon raises minimum_zig_version: every method that runs
 * Zig checks the two agree before building.
 */
export const DEFAULT_ZIG_VERSION = "0.17.1";

const GlobalArgsSchema = z.object({
  shell: z.string().min(1).default("mere-shell-pm").describe(
    "Name of the @jeremy/mere-shell definition that runs every command. It is created on first use with default settings; create it first to pin a Mere version or root.",
  ),
  packages: z.array(PackageNameSchema).min(1).default([...DEV_PACKAGES])
    .describe(
      "Packages available inside the shell. The default matches the Mere project's development profile.",
    ),
  zigVersion: z.string().regex(/^(\d+\.\d+\.\d+)?$/).default(
    DEFAULT_ZIG_VERSION,
  ).describe(
    "Exact Zig version the shell installs. Mere reuses a built shell until its package list changes, so an unpinned zig would stay on whatever version it first resolved. Empty leaves zig unpinned.",
  ),
});

/** The package list handed to mere-shell, with zig pinned when a version is set. */
export function shellPackages(
  globals: z.infer<typeof GlobalArgsSchema>,
): Array<string | { name: string; version: string }> {
  return globals.packages.map((name) =>
    name === "zig" && globals.zigVersion !== ""
      ? { name, version: globals.zigVersion }
      : name
  );
}

/** `.minimum_zig_version` from a build.zig.zon, if it declares one. */
export function minimumZigVersion(zon: string): string | undefined {
  return /\.minimum_zig_version\s*=\s*"([^"]+)"/.exec(zon)?.[1];
}

/**
 * Why a Zig version cannot build a source that needs `minimum`, or undefined
 * when it can. Zig changes its language and standard library between minor
 * releases, so the major and minor must match and the patch must be at least
 * the minimum's.
 */
export function zigMismatch(
  actual: string,
  minimum: string,
): string | undefined {
  // `mere shell` prints its own progress to stdout when it first builds a
  // shell, before the command runs, so the version is the last line.
  const reported = actual.trim().split("\n").at(-1)?.trim() ?? "";
  const parse = (v: string) => /^(\d+)\.(\d+)\.(\d+)/.exec(v);
  const have = parse(reported);
  const need = parse(minimum);
  if (!need) return undefined;
  if (!have) return `could not read a Zig version from "${reported}"`;
  const [haveMajor, haveMinor, havePatch] = have.slice(1).map(Number);
  const [needMajor, needMinor, needPatch] = need.slice(1).map(Number);
  if (
    haveMajor === needMajor && haveMinor === needMinor &&
    havePatch >= needPatch
  ) return undefined;
  return `the shell has Zig ${reported} but build.zig.zon needs ${minimum} (same minor release, at least that patch); set the zigVersion global argument`;
}

type ShellResult = {
  exitCode: number;
  stdout: string;
  stderr: string;
  truncated: boolean;
  success: boolean;
  error?: string;
};

type RunModelResult =
  | { ok: true; resources: Array<{ attributes?: Record<string, unknown> }> }
  | { ok: false; error: { message: string } };

type ModelContext = {
  signal?: AbortSignal;
  globalArgs?: z.infer<typeof GlobalArgsSchema>;
  logger?: {
    info: (message: string, fields?: Record<string, unknown>) => void;
    error?: (message: string, fields?: Record<string, unknown>) => void;
  };
  writeResource: (
    name: ResourceName,
    key: string,
    attributes: Record<string, unknown>,
  ) => Promise<unknown>;
  runModel?: (options: Record<string, unknown>) => Promise<RunModelResult>;
  readModelData?: (
    name: string,
    spec?: string,
  ) => Promise<Array<{ attributes: Record<string, unknown> }>>;
};

const SourcePathArgsSchema = z.object({
  sourcePath: z.string().min(1).refine(
    (value) => value.startsWith("/"),
    "sourcePath must be an absolute path",
  ).describe(
    "Absolute path to the Mere package-manager source checkout or isolated worktree.",
  ),
});

const CommandResultSchema = z.object({
  argv: z.array(z.string()),
  sourcePath: z.string(),
  exitCode: z.number(),
  stdout: z.string(),
  stderr: z.string(),
  truncated: z.boolean(),
  durationMs: z.number(),
  success: z.boolean(),
  error: z.string().optional(),
});

const TestFailureSchema = z.object({ test: z.string(), reason: z.string() });
const TestRunReportSchema = z.object({
  exitCode: z.number(),
  success: z.boolean(),
  durationMs: z.number(),
  buildSummary: z.string().optional(),
  failures: z.array(TestFailureSchema),
  errors: z.array(z.string()),
  failedSteps: z.array(z.string()).optional(),
  error: z.string().optional(),
});
const TestResultSchema = CommandResultSchema.extend({
  buildSummary: z.string().optional(),
  failures: z.array(TestFailureSchema).optional(),
  errors: z.array(z.string()).optional(),
  failedSteps: z.array(z.string()).optional(),
  rerun: TestRunReportSchema.optional(),
  flakyTests: z.array(z.string()).optional(),
});

const FocusedTestArgsSchema = SourcePathArgsSchema.extend({
  tests: z.array(z.string().min(1).regex(/^[^\n\r]+$/, "one line per name"))
    .min(1).describe(
      'Exact names of the tests to run, as written in `test "..."`, without the file or module.',
    ),
});

const FocusedTestResultSchema = CommandResultSchema.extend({
  tests: z.array(z.string()),
  buildSummary: z.string().optional(),
  failures: z.array(TestFailureSchema).optional(),
  errors: z.array(z.string()).optional(),
});
const TestRedResultSchema = FocusedTestResultSchema.extend({
  /** How the tests are red: they ran and failed, or did not compile. */
  redKind: z.enum(["failure", "compile"]).optional(),
  /** Named tests that did not fail. */
  notRed: z.array(z.string()).optional(),
  /** The commit checked out in the candidate when the red was recorded. */
  headCommit: z.string().optional(),
  /** SHA-256 over the build files and everything in src and test. */
  sourceSha256: z.string().optional(),
});

const ReviewPacketArgsSchema = SourcePathArgsSchema.extend({
  baseSha: z.string().regex(/^[0-9a-fA-F]{40,64}$/).describe(
    "Immutable base commit the patch was computed against.",
  ),
  patch: z.string().describe(
    "The change as one patch: the base against the working tree, untracked files included, such as the raw output of @swamp/git worktree_diff.",
  ),
  files: z.array(z.string()).describe(
    "Every path the patch changes, untracked files included.",
  ),
  allowedPaths: z.array(z.string().min(1)).min(1).describe(
    "Paths the delivery may stage. A changed path outside them is reported as out of scope.",
  ),
});

const ReviewPacketSchema = z.object({
  sourcePath: z.string(),
  baseSha: z.string(),
  patchPath: z.string(),
  bytes: z.number(),
  /**
   * SHA-256 of the patch, in hex: the same tree gives the same patch, so a
   * delivery can show that what it pushes is what was checked and reviewed.
   */
  sha256: z.string().regex(/^[0-9a-f]{64}$/),
  files: z.array(z.string()),
  outOfScope: z.array(z.string()),
});

const BuildResultSchema = CommandResultSchema.extend({
  binaryPath: z.string(),
});
const BaselineBuildResultSchema = BuildResultSchema.extend({
  baseline: z.literal(true),
});

/**
 * Truncate UTF-8 output while reporting whether the capture was capped. The
 * start and the end are both kept: a build prints its failures and summary
 * last, so keeping only the start would drop them.
 */
export function truncate(
  text: string,
  maxBytes = MAX_OUTPUT_BYTES,
): { text: string; truncated: boolean } {
  const bytes = new TextEncoder().encode(text);
  if (bytes.length <= maxBytes) return { text, truncated: false };
  const decoder = new TextDecoder("utf-8", { fatal: false });
  const head = Math.floor(maxBytes / 2);
  const tail = maxBytes - head;
  return {
    text: decoder.decode(bytes.slice(0, head)) +
      `\n... [${bytes.length - maxBytes} bytes truncated] ...\n` +
      decoder.decode(bytes.slice(bytes.length - tail)),
    truncated: true,
  };
}

/** One test the Zig build runner reported as not passing. */
export type TestFailure = { test: string; reason: string };

/** What a `zig build test` run's output says about why it failed. */
export type ZigTestReport = {
  /** The `Build Summary:` line, without the prefix. */
  buildSummary?: string;
  /** Tests that failed, crashed, leaked, logged errors or timed out. */
  failures: TestFailure[];
  /** Other top-level error lines, such as compile errors or a failed check step. */
  errors: string[];
  /**
   * Build steps the summary tree marks as failed, such as `run exe error_drops`
   * or `compile test debug native`. Steps that failed only because a step
   * they depend on did ("transitive failure") are left out.
   */
  failedSteps: string[];
};

/**
 * The name of the build step a summary-tree line marks as failed, or
 * undefined. Zig ends a failed step's line with "N errors" (compile errors),
 * test counts that include failures, crashes, timeouts, leaks or error logs,
 * "failure", or "stderr".
 */
export function failedStep(line: string): string | undefined {
  const entry = line.replace(/^[|+\- ]*/, "");
  if (/ transitive failure$/.test(entry)) return undefined;
  const plain = / (failure|stderr)$/.exec(entry);
  if (plain) return entry.slice(0, plain.index);
  const compile = / \d+ errors$/.exec(entry);
  if (compile) return entry.slice(0, compile.index);
  const tests = / \d+ pass\b/.exec(entry);
  if (
    tests &&
    /\b\d+ (fail|crash|timeout|leaks|error logs)\b/.test(
      entry.slice(tests.index),
    )
  ) return entry.slice(0, tests.index);
  return undefined;
}

const MAX_REPORTED_ERRORS = 50;

/**
 * Read the failing tests out of Zig 0.17 build-runner output.
 *
 * The runner reports each test that does not pass on a line of its own,
 * `error: '<test name>' <outcome>`, where the outcome is `failed`, `errored`,
 * `leaked N allocations`, `logged N errors`, `timed out after ...` or how the
 * process terminated. The lines after it, indented, are everything the test
 * binary wrote to stderr up to that point. That includes messages printed on
 * purpose by other, passing tests that exercise failure paths, so only the
 * `error: '...'` line identifies the failure.
 */
export function parseZigTestOutput(text: string): ZigTestReport {
  const report: ZigTestReport = { failures: [], errors: [], failedSteps: [] };
  for (const line of text.split("\n")) {
    const step = failedStep(line);
    if (step !== undefined) {
      if (!report.failedSteps.includes(step)) report.failedSteps.push(step);
      continue;
    }
    if (line.startsWith("Build Summary: ")) {
      report.buildSummary = line.slice("Build Summary: ".length).trim();
      continue;
    }
    const failure = /^error: '(.+?)' (.+)$/.exec(line);
    if (failure) {
      const reason = failure[2].replace(/( with stderr)?:$/, "").trim();
      report.failures.push({ test: failure[1], reason });
      continue;
    }
    if (
      report.errors.length < MAX_REPORTED_ERRORS &&
      (/^error: /.test(line) || /^\S[^:]*:\d+:\d+: error: /.test(line))
    ) {
      report.errors.push(line);
    }
  }
  return report;
}

/** Return the stable resource spec and instance identity for one method result. */
export function resultIdentity(method: Method): ResourceName {
  switch (method) {
    case "fmtCheck":
      return "fmt-result";
    case "build":
      return "build-result";
    case "test":
      return "test-result";
    case "releaseBuild":
      return "baseline-build-result";
    case "smoke":
      return "smoke-result";
  }
}

/** Return the exact fixed argv associated with one bounded validation method. */
export function fixedArgv(method: Method): string[] {
  switch (method) {
    case "fmtCheck":
      return ["zig", "fmt", "--check", "src", "build.zig", "build.zig.zon"];
    case "build":
      return ["zig", "build"];
    case "test":
      return ["zig", "build", "test", "--summary", "all"];
    case "releaseBuild":
      return ["zig", "build", "-Doptimize=ReleaseSmall", "-Dcpu=baseline"];
    case "smoke":
      return [`./${MERE_BINARY_RELATIVE_PATH}`, "describe"];
  }
}

/** The argv that runs only the named tests, one filter for each. */
export function focusedArgv(tests: string[]): string[] {
  return [
    "zig",
    "build",
    "test",
    ...tests.map((name) => `-Dtest-filter=${name}`),
    "--summary",
    "all",
  ];
}

/** The names of the tests a Zig source declares, and how many have no name. */
export function declaredTests(
  source: string,
): { names: string[]; unnamed: number } {
  const names = [...source.matchAll(/^\s*test ("(?:[^"\\\n]|\\.)*") \{/gm)]
    .map(([, literal]) => {
      try {
        return JSON.parse(literal) as string;
      } catch {
        // A Zig escape JSON does not have, such as \x: keep it as written.
        return literal.slice(1, -1);
      }
    });
  return { names, unnamed: [...source.matchAll(/^\s*test \{/gm)].length };
}

/** Run an exact argv in a Mere shell namespace whose working directory is the source tree. */
export async function runInShell(
  argv: string[],
  cwd: string,
  context: ModelContext,
): Promise<ShellResult> {
  if (!context.runModel) {
    throw new Error("runModel is unavailable here; run this model locally");
  }
  const globals = GlobalArgsSchema.parse(context.globalArgs ?? {});
  context.logger?.info("Running {argv} in the {shell} namespace", {
    argv: argv.join(" "),
    shell: globals.shell,
  });
  const result = await context.runModel({
    modelType: "@jeremy/mere-shell",
    name: globals.shell,
    method: "run",
    arguments: { packages: shellPackages(globals), argv, workdir: cwd },
  });
  if (!result.ok) {
    throw new Error(`mere-shell ${globals.shell}: ${result.error.message}`);
  }
  let attributes = result.resources[0]?.attributes;
  if (!attributes && context.readModelData) {
    attributes = (await context.readModelData(globals.shell, "result"))[0]
      ?.attributes;
  }
  if (!attributes) {
    throw new Error(`mere-shell ${globals.shell} returned no result`);
  }
  return attributes as ShellResult;
}

const COMMAND_STARTS = "--- mere-pm-dev: command starts ---";

/**
 * Run `argv` as runInShell does, but return only what the command itself wrote
 * to stderr. `mere shell` reports building or refreshing its profile there
 * first, so the command is started by a shell that marks where that ends.
 * Without the mark the command never started, and all of stderr is kept to say
 * why.
 */
export async function runWithOwnStderr(
  argv: string[],
  cwd: string,
  context: ModelContext,
): Promise<ShellResult> {
  const output = await runInShell(
    [
      "/bin/sh",
      "-c",
      'printf "%s\\n" "$0" >&2; exec "$@"',
      COMMAND_STARTS,
      ...argv,
    ],
    cwd,
    context,
  );
  const mark = `${COMMAND_STARTS}\n`;
  const at = output.stderr.indexOf(mark);
  if (at < 0) return output;
  return { ...output, stderr: output.stderr.slice(at + mark.length) };
}

async function requireSourceTree(sourcePath: string): Promise<void> {
  const stat = await Deno.stat(sourcePath);
  if (!stat.isDirectory) {
    throw new Error(`Mere source path is not a directory: ${sourcePath}`);
  }
  const [build, zon] = await Promise.all([
    Deno.stat(`${sourcePath}/build.zig`),
    Deno.stat(`${sourcePath}/build.zig.zon`),
  ]);
  if (!build.isFile || !zon.isFile) {
    throw new Error(
      `Mere source path must contain build.zig and build.zig.zon: ${sourcePath}`,
    );
  }
}

function commandResult(
  sourcePath: string,
  argv: string[],
  output: ShellResult,
  durationMs: number,
): Record<string, unknown> {
  const stdout = truncate(output.stdout);
  const stderr = truncate(output.stderr);
  return {
    argv,
    sourcePath,
    exitCode: output.exitCode,
    stdout: stdout.text,
    stderr: stderr.text,
    truncated: output.truncated || stdout.truncated || stderr.truncated,
    durationMs,
    success: output.success,
    ...(output.error ? { error: output.error } : {}),
  };
}

/**
 * Fail before building when the shell's Zig cannot build this source, so the
 * result says so instead of showing the compile errors an older or newer Zig
 * produces.
 */
async function requireMatchingZig(
  sourcePath: string,
  context: ModelContext,
): Promise<void> {
  const minimum = minimumZigVersion(
    await Deno.readTextFile(`${sourcePath}/build.zig.zon`),
  );
  if (!minimum) return;
  const version = await runInShell(["zig", "version"], sourcePath, context);
  if (!version.success) {
    throw new Error(
      `could not run zig version in the shell: ${
        version.error ?? version.stderr.trim()
      }`,
    );
  }
  const mismatch = zigMismatch(version.stdout, minimum);
  if (mismatch) throw new Error(mismatch);
}

async function execute(
  method: Method,
  sourcePath: string,
  context: ModelContext,
): Promise<Record<string, unknown>> {
  const argv = fixedArgv(method);
  const start = performance.now();
  await requireSourceTree(sourcePath);
  if (argv[0] === "zig") await requireMatchingZig(sourcePath, context);
  const run = method === "smoke" ? runWithOwnStderr : runInShell;
  const output = await run(argv, sourcePath, context);
  const result = commandResult(
    sourcePath,
    argv,
    output,
    Math.round(performance.now() - start),
  );
  if (method === "test") {
    return await withTestReport(result, output, sourcePath, argv, context);
  }
  if (method === "build" || method === "releaseBuild") {
    return {
      ...result,
      binaryPath: `${sourcePath}/${MERE_BINARY_RELATIVE_PATH}`,
      ...(method === "releaseBuild" ? { baseline: true } : {}),
    };
  }
  return result;
}

/**
 * Add the failing tests to a test result. When tests failed, run the suite
 * once more and record that run too: a test that fails and then passes with
 * nothing changed is listed in `flakyTests`. The rerun is evidence only;
 * `success` and `exitCode` stay those of the first run.
 */
async function withTestReport(
  result: Record<string, unknown>,
  output: ShellResult,
  sourcePath: string,
  argv: string[],
  context: ModelContext,
): Promise<Record<string, unknown>> {
  const first = parseZigTestOutput(output.stderr + "\n" + output.stdout);
  const report: Record<string, unknown> = {
    ...result,
    ...(first.buildSummary ? { buildSummary: first.buildSummary } : {}),
    failures: first.failures,
    errors: first.errors,
    failedSteps: first.failedSteps,
  };
  if (output.success || first.failures.length === 0) return report;

  const start = performance.now();
  let again: ShellResult;
  try {
    again = await runInShell(argv, sourcePath, context);
  } catch (error) {
    // Keep the first run's findings: the rerun is only evidence.
    return {
      ...report,
      rerun: {
        exitCode: -1,
        success: false,
        durationMs: Math.round(performance.now() - start),
        failures: [],
        errors: [],
        error: error instanceof Error ? error.message : String(error),
      },
      flakyTests: [],
    };
  }
  const second = parseZigTestOutput(again.stderr + "\n" + again.stdout);
  const stillFailing = new Set(second.failures.map((f) => f.test));
  const rerunCompleted = again.success || second.failures.length > 0;
  return {
    ...report,
    rerun: {
      exitCode: again.exitCode,
      success: again.success,
      durationMs: Math.round(performance.now() - start),
      ...(second.buildSummary ? { buildSummary: second.buildSummary } : {}),
      failures: second.failures,
      errors: second.errors,
      failedSteps: second.failedSteps,
    },
    flakyTests: rerunCompleted
      ? [...new Set(first.failures.map((f) => f.test))].filter((name) =>
        !stillFailing.has(name)
      )
      : [],
  };
}

async function executeAndStore(
  method: Method,
  sourcePath: string,
  context: ModelContext,
) {
  const identity = resultIdentity(method);
  try {
    const result = await execute(method, sourcePath, context);
    logCompletion(method, result, context);
    return {
      dataHandles: [await context.writeResource(identity, identity, result)],
    };
  } catch (error) {
    const result = {
      argv: fixedArgv(method),
      sourcePath,
      exitCode: -1,
      stdout: "",
      stderr: "",
      truncated: false,
      durationMs: 0,
      success: false,
      error: error instanceof Error ? error.message : String(error),
      ...(method === "build" || method === "releaseBuild"
        ? { binaryPath: `${sourcePath}/${MERE_BINARY_RELATIVE_PATH}` }
        : {}),
      ...(method === "releaseBuild" ? { baseline: true } : {}),
    };
    context.logger?.error?.("{method} could not run: {error}", {
      method,
      error: result.error,
    });
    return {
      dataHandles: [await context.writeResource(identity, identity, result)],
    };
  }
}

/** Every file below `path`, or `path` itself, sorted; none if it is missing. */
async function filesBelow(path: string): Promise<string[]> {
  let stat: Deno.FileInfo;
  try {
    stat = await Deno.lstat(path);
  } catch (error) {
    if (error instanceof Deno.errors.NotFound) return [];
    throw error;
  }
  if (stat.isFile) return [path];
  if (!stat.isDirectory) return [];
  const found: string[] = [];
  for await (const entry of Deno.readDir(path)) {
    found.push(...await filesBelow(`${path}/${entry.name}`));
  }
  return found.sort();
}

async function sha256(bytes: Uint8Array<ArrayBuffer>): Promise<string> {
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", bytes));
  return [...digest].map((b) => b.toString(16).padStart(2, "0")).join("");
}

/** One digest for the build files and everything in src and test. */
async function sourceDigest(sourcePath: string): Promise<string> {
  const lines: string[] = [];
  for (const part of ["build.zig", "build.zig.zon", "src", "test"]) {
    for (const file of await filesBelow(`${sourcePath}/${part}`)) {
      const digest = await sha256(await Deno.readFile(file));
      lines.push(`${digest}  ${file.slice(sourcePath.length + 1)}`);
    }
  }
  return await sha256(new TextEncoder().encode(lines.join("\n")));
}

/** The commit checked out in a clone, or undefined when it cannot be told. */
async function headCommit(sourcePath: string): Promise<string | undefined> {
  const read = async (name: string) => {
    try {
      return (await Deno.readTextFile(`${sourcePath}/.git/${name}`)).trim();
    } catch {
      return "";
    }
  };
  const head = await read("HEAD");
  const ref = /^ref: (.+)$/.exec(head)?.[1];
  const commit = ref === undefined
    ? head
    : await read(ref) || (await read("packed-refs")).split("\n")
      .find((line) => line.endsWith(` ${ref}`))?.split(" ")[0];
  return commit && /^[0-9a-f]{40,64}$/.test(commit) ? commit : undefined;
}

/** The tests a `Build Summary:` line counts: those that passed, and all. */
function testCounts(buildSummary = ""): { passed: number; total: number } {
  const counts = /\b(\d+)\/(\d+) tests passed/.exec(buildSummary);
  return { passed: Number(counts?.[1] ?? 0), total: Number(counts?.[2] ?? 0) };
}

/**
 * Run only the named tests. Zig passes a filter that matches nothing, because
 * unnamed `test {}` blocks always run, so the names are checked against the
 * source first and the number of tests that ran against what they match.
 */
async function runFocusedTests(
  sourcePath: string,
  tests: string[],
  context: ModelContext,
): Promise<Record<string, unknown> & { report: ZigTestReport }> {
  await requireSourceTree(sourcePath);
  const names: string[] = [];
  let unnamed = 0;
  for (const file of await filesBelow(`${sourcePath}/src`)) {
    if (!file.endsWith(".zig")) continue;
    const declared = declaredTests(await Deno.readTextFile(file));
    names.push(...declared.names);
    unnamed += declared.unnamed;
  }
  const unknown = tests.filter((name) => !names.includes(name));
  if (unknown.length > 0) {
    throw new Error(
      `src has no test named ${
        unknown.map((name) => JSON.stringify(name)).join(" or ")
      }; give the exact text of test "..."`,
    );
  }
  await requireMatchingZig(sourcePath, context);
  const argv = focusedArgv(tests);
  const start = performance.now();
  const output = await runInShell(argv, sourcePath, context);
  const report = parseZigTestOutput(output.stderr + "\n" + output.stdout);
  const result = commandResult(
    sourcePath,
    argv,
    output,
    Math.round(performance.now() - start),
  );
  const expected = unnamed +
    names.filter((name) => tests.some((t) => name.includes(t))).length;
  // Zig counts a skipped test in the total and still succeeds.
  const { passed, total } = testCounts(report.buildSummary);
  let problem: string | undefined;
  if (output.success && total < expected) {
    problem =
      `the named tests did not all run: ${total} tests ran, but src declares ${expected} that match or have no name; a file may be missing from src/all_tests.zig`;
  } else if (output.success && passed < total) {
    problem = `${
      total - passed
    } skipped: a skipped test shows nothing about the change; Zig does not say which of the tests that match it was`;
  }
  return {
    ...result,
    ...(problem === undefined ? {} : { success: false, error: problem }),
    tests,
    ...(report.buildSummary ? { buildSummary: report.buildSummary } : {}),
    failures: report.failures,
    errors: report.errors,
    report,
  };
}

/** What makes a focused run a red: every named test failed, or none compiled. */
function judgeRed(
  tests: string[],
  report: ZigTestReport,
): { redKind?: "failure" | "compile"; notRed: string[] } {
  const notRed = tests.filter((name) =>
    !report.failures.some(({ test }) =>
      test === name || test.endsWith(`.test.${name}`)
    )
  );
  if (notRed.length === 0) return { redKind: "failure", notRed };
  const compileError = report.errors.some((line) =>
    /^\S[^:]*:\d+:\d+: error: /.test(line)
  );
  return compileError && report.failures.length === 0
    ? { redKind: "compile", notRed: [] }
    : { notRed };
}

async function focusedTestsAndStore(
  method: "testOnly" | "testRed",
  args: z.infer<typeof FocusedTestArgsSchema>,
  context: ModelContext,
) {
  const identity = method === "testOnly"
    ? "test-only-result"
    : "test-red-result";
  let result: Record<string, unknown>;
  try {
    // Taken before the run, so it describes what was compiled.
    const source = method === "testRed"
      ? {
        headCommit: await headCommit(args.sourcePath),
        sourceSha256: await sourceDigest(args.sourcePath),
      }
      : {};
    const { report, ...run } = await runFocusedTests(
      args.sourcePath,
      args.tests,
      context,
    );
    result = { ...run, ...source };
    if (method === "testRed") {
      const red = judgeRed(args.tests, report);
      result = { ...result, ...red, success: red.redKind !== undefined };
    }
  } catch (error) {
    result = {
      argv: focusedArgv(args.tests),
      sourcePath: args.sourcePath,
      exitCode: -1,
      stdout: "",
      stderr: "",
      truncated: false,
      durationMs: 0,
      success: false,
      tests: args.tests,
      error: error instanceof Error ? error.message : String(error),
    };
  }
  logCompletion(method, result, context);
  return {
    dataHandles: [await context.writeResource(identity, identity, result)],
  };
}

/**
 * The changed paths a delivery of `allowedPaths` would leave behind, sorted.
 * An allowed path covers itself and, as git pathspecs do, everything below it.
 */
export function outOfScope(files: string[], allowedPaths: string[]): string[] {
  const allowed = allowedPaths.map((p) => p.replace(/\/+$/, ""));
  const covered = (file: string) =>
    allowed.some((p) => file === p || file.startsWith(p + "/"));
  return [...new Set(files.filter((file) => !covered(file)))].sort();
}

/**
 * Write the patch where a read-only reviewer can read it, and record what a
 * reviewer needs beside it. The reviewer cannot run git, and the patch can be
 * larger than the 128 KiB a single command-line argument may be, so it is a
 * file rather than part of the prompt.
 */
export async function writeReviewPacket(
  args: z.infer<typeof ReviewPacketArgsSchema>,
  context: Pick<ModelContext, "writeResource" | "logger">,
) {
  context.logger?.info(
    "Writing a review patch of {count} files against {baseSha} in {sourcePath}",
    {
      count: new Set(args.files).size,
      baseSha: args.baseSha,
      sourcePath: args.sourcePath,
    },
  );
  // Only a missing .git means "not a clone"; any other failure to read it,
  // such as permission denied, is reported as itself.
  const gitDir = await Deno.stat(`${args.sourcePath}/.git`).catch((error) => {
    if (error instanceof Deno.errors.NotFound) return null;
    throw new Error(
      `could not inspect ${args.sourcePath}/.git: ${
        error instanceof Error ? error.message : String(error)
      }`,
    );
  });
  if (!gitDir?.isDirectory) {
    throw new Error(
      `${args.sourcePath}/.git is not a directory; the candidate must be a clone, as @jeremy/mere-change-prepare makes`,
    );
  }
  const patchPath = `${args.sourcePath}/${REVIEW_PATCH_RELATIVE_PATH}`;
  const bytes = new TextEncoder().encode(args.patch);
  await Deno.writeFile(patchPath, bytes);
  const packet = {
    sourcePath: args.sourcePath,
    baseSha: args.baseSha,
    patchPath,
    bytes: bytes.length,
    sha256: await sha256(bytes),
    files: [...new Set(args.files)].sort(),
    outOfScope: outOfScope(args.files, args.allowedPaths),
  };
  context.logger?.info(
    "Wrote a {bytes}-byte review patch for {count} files to {patchPath}",
    { bytes: packet.bytes, count: packet.files.length, patchPath },
  );
  return {
    dataHandles: [
      await context.writeResource("review-packet", "review-packet", packet),
    ],
  };
}

/** Log how a method's command ended, so the outcome is visible without reading the stored result. */
function logCompletion(
  method: Method | "testOnly" | "testRed",
  result: Record<string, unknown>,
  context: ModelContext,
): void {
  const failures = result.failures as TestFailure[] | undefined;
  const flaky = result.flakyTests as string[] | undefined;
  context.logger?.info(
    "{method} finished: success={success} exit={exitCode} in {durationMs} ms",
    {
      method,
      success: result.success,
      exitCode: result.exitCode,
      durationMs: result.durationMs,
      ...(result.error ? { error: result.error } : {}),
      ...(result.buildSummary ? { buildSummary: result.buildSummary } : {}),
      ...(failures ? { failingTests: failures.map((f) => f.test) } : {}),
      ...((result.failedSteps as string[] | undefined)?.length
        ? { failedSteps: result.failedSteps }
        : {}),
      ...(flaky?.length ? { flakyTests: flaky } : {}),
      ...(result.redKind ? { redKind: result.redKind } : {}),
      ...((result.notRed as string[] | undefined)?.length
        ? { notRed: result.notRed }
        : {}),
      ...((result.errors as string[] | undefined)?.length
        ? { errors: (result.errors as string[]).slice(0, 5) }
        : {}),
    },
  );
}

/** Source-tree validation for the Mere package manager itself. */
export const model = {
  type: "@jeremy/mere-pm-dev",
  version: "2027.01.01.1",
  description:
    "Build and validate an explicit Mere package-manager source tree using fixed Zig commands run in a Mere shell namespace, and prepare a change's patch for a read-only reviewer.",
  globalArguments: GlobalArgsSchema,
  upgrades: [
    {
      toVersion: "2026.08.20.2",
      description:
        "Move sourcePath from a static model binding to each method so isolated workflow clones are validated in place.",
      upgradeAttributes: (
        _old: Record<string, unknown>,
      ): Record<string, unknown> => ({}),
    },
    {
      toVersion: "2026.08.23.1",
      description:
        "Give build, test, portable-build, and smoke evidence distinct stable instance identities.",
      upgradeAttributes: (
        _old: Record<string, unknown>,
      ): Record<string, unknown> => ({}),
    },
    {
      toVersion: "2026.11.03.1",
      description:
        "Align the model version with the published manifest; global arguments unchanged.",
      upgradeAttributes: (
        old: Record<string, unknown>,
      ): Record<string, unknown> => old,
    },
    {
      toVersion: "2026.11.10.1",
      description:
        "Pin zod, require absolute source paths, and document fixed subprocess execution. Global arguments unchanged.",
      upgradeAttributes: (
        old: Record<string, unknown>,
      ): Record<string, unknown> => old,
    },
    {
      toVersion: "2026.11.13.1",
      description:
        "Delivery workflow passes change facts straight to the GitHub adapter and no longer depends on a change-packet model. Global arguments unchanged.",
      upgradeAttributes: (
        old: Record<string, unknown>,
      ): Record<string, unknown> => old,
    },
    {
      toVersion: "2026.11.13.2",
      description:
        "Add the fmtCheck method and fmt-result resource. Global arguments unchanged.",
      upgradeAttributes: (
        old: Record<string, unknown>,
      ): Record<string, unknown> => old,
    },
    {
      toVersion: "2026.11.13.3",
      description:
        "Delivery workflow hands the change to @jeremy/mere-delivery for the commit check, push, and pull request. Global arguments unchanged.",
      upgradeAttributes: (
        old: Record<string, unknown>,
      ): Record<string, unknown> => old,
    },
    {
      toVersion: "2026.11.13.4",
      description:
        "Run every command inside a @jeremy/mere-shell namespace instead of on the host, and add the shell and packages global arguments with defaults.",
      upgradeAttributes: (
        old: Record<string, unknown>,
      ): Record<string, unknown> => ({
        shell: "mere-shell-pm",
        packages: [...DEV_PACKAGES],
        ...old,
      }),
    },
    {
      toVersion: "2026.12.09.1",
      description:
        "test-result names failing tests, reruns a failed suite once to tell flaky tests apart, and truncation keeps the end of the output. Global arguments unchanged.",
      upgradeAttributes: (
        old: Record<string, unknown>,
      ): Record<string, unknown> => old,
    },
    {
      toVersion: "2026.12.09.2",
      description:
        "Pin the shell's Zig with the new zigVersion global argument and check it against build.zig.zon before building.",
      upgradeAttributes: (
        old: Record<string, unknown>,
      ): Record<string, unknown> => ({
        zigVersion: DEFAULT_ZIG_VERSION,
        ...old,
      }),
    },
    {
      toVersion: "2026.12.09.3",
      description:
        "Log each method's outcome on completion. Global arguments unchanged.",
      upgradeAttributes: (
        old: Record<string, unknown>,
      ): Record<string, unknown> => old,
    },
    {
      toVersion: "2026.12.09.4",
      description:
        "test-result records the build steps that failed, so a failed check step is named even when its own message is not an error: line. Global arguments unchanged.",
      upgradeAttributes: (
        old: Record<string, unknown>,
      ): Record<string, unknown> => old,
    },
    {
      toVersion: "2026.12.13.1",
      description:
        "Add the reviewPacket method and review-packet resource, which hand a read-only reviewer the change's patch as a file. Global arguments unchanged.",
      upgradeAttributes: (
        old: Record<string, unknown>,
      ): Record<string, unknown> => old,
    },
    {
      toVersion: "2026.12.14.1",
      description:
        "review-packet records the patch's SHA-256, so delivery can show it pushes the tree that was checked. Global arguments unchanged.",
      upgradeAttributes: (
        old: Record<string, unknown>,
      ): Record<string, unknown> => old,
    },
    {
      toVersion: "2026.12.30.1",
      description:
        "Add the testOnly and testRed methods, which run only the named tests. Global arguments unchanged.",
      upgradeAttributes: (
        old: Record<string, unknown>,
      ): Record<string, unknown> => old,
    },
    {
      toVersion: "2027.01.01.1",
      description:
        "Keep only the built CLI's own stderr in smoke-result, without the Mere shell's profile messages.",
      upgradeAttributes: (old: Record<string, unknown>) => old,
    },
  ],
  resources: {
    "fmt-result": {
      description: "Mere package-manager formatting check result",
      schema: CommandResultSchema,
      lifetime: "infinite" as const,
      garbageCollection: 20,
    },
    "build-result": {
      description: "Ordinary Mere package-manager build result",
      schema: BuildResultSchema,
      lifetime: "infinite" as const,
      garbageCollection: 20,
    },
    "test-result": {
      description:
        "Mere package-manager test result, with the failing tests named and, after a failure, one rerun",
      schema: TestResultSchema,
      lifetime: "infinite" as const,
      garbageCollection: 20,
    },
    "test-only-result": {
      description:
        "Result of running only the named tests; success means each of them ran and passed",
      schema: FocusedTestResultSchema,
      lifetime: "infinite" as const,
      garbageCollection: 20,
    },
    "test-red-result": {
      description:
        "Evidence that the named tests fail on a source, identified by commit and digest; success means every one of them failed or the tests did not compile",
      schema: TestRedResultSchema,
      lifetime: "infinite" as const,
      garbageCollection: 20,
    },
    "baseline-build-result": {
      description: "Portable baseline release build result",
      schema: BaselineBuildResultSchema,
      lifetime: "infinite" as const,
      garbageCollection: 20,
    },
    "smoke-result": {
      description: "Built Mere CLI describe smoke-test result",
      schema: CommandResultSchema,
      lifetime: "infinite" as const,
      garbageCollection: 20,
    },
    "review-packet": {
      description:
        "Where a change's patch was written for review, its size, the files it changes and those outside the allowed paths",
      schema: ReviewPacketSchema,
      lifetime: "infinite" as const,
      garbageCollection: 20,
    },
  },
  methods: {
    fmtCheck: {
      description:
        "Check Zig formatting of the Mere package-manager source with fixed argv `zig fmt --check src build.zig build.zig.zon`.",
      arguments: SourcePathArgsSchema,
      execute: async (
        args: z.infer<typeof SourcePathArgsSchema>,
        context: ModelContext,
      ) => await executeAndStore("fmtCheck", args.sourcePath, context),
    },
    build: {
      description:
        "Build the Mere package-manager source tree with fixed argv `zig build`.",
      arguments: SourcePathArgsSchema,
      execute: async (
        args: z.infer<typeof SourcePathArgsSchema>,
        context: ModelContext,
      ) => await executeAndStore("build", args.sourcePath, context),
    },
    test: {
      description:
        "Run the full Mere package-manager test suite with fixed argv `zig build test --summary all`. The result names each failing test; after a failure the suite is run once more and tests that then pass are listed as flaky.",
      arguments: SourcePathArgsSchema,
      execute: async (
        args: z.infer<typeof SourcePathArgsSchema>,
        context: ModelContext,
      ) => await executeAndStore("test", args.sourcePath, context),
    },
    testOnly: {
      description:
        "Run only the named tests with `zig build test -Dtest-filter=<name>... --summary all`, for the short cycle while a change is made. Fails when a name matches no test, or a named test did not run or was skipped. Not a substitute for test.",
      arguments: FocusedTestArgsSchema,
      execute: async (
        args: z.infer<typeof FocusedTestArgsSchema>,
        context: ModelContext,
      ) => await focusedTestsAndStore("testOnly", args, context),
    },
    testRed: {
      description:
        "Record that the named tests fail before the change that makes them pass. Runs them as testOnly does and succeeds only when every one fails, or when the tests do not compile, which redKind tells apart. Records the commit and a digest of the source.",
      arguments: FocusedTestArgsSchema,
      execute: async (
        args: z.infer<typeof FocusedTestArgsSchema>,
        context: ModelContext,
      ) => await focusedTestsAndStore("testRed", args, context),
    },
    releaseBuild: {
      description:
        "Build the portable Mere release artifact with fixed argv `zig build -Doptimize=ReleaseSmall -Dcpu=baseline`.",
      arguments: SourcePathArgsSchema,
      execute: async (
        args: z.infer<typeof SourcePathArgsSchema>,
        context: ModelContext,
      ) => await executeAndStore("releaseBuild", args.sourcePath, context),
    },
    smoke: {
      description:
        "Run the built Mere CLI's machine-readable describe command with fixed argv `./zig-out/bin/mere describe`.",
      arguments: SourcePathArgsSchema,
      execute: async (
        args: z.infer<typeof SourcePathArgsSchema>,
        context: ModelContext,
      ) => await executeAndStore("smoke", args.sourcePath, context),
    },
    reviewPacket: {
      description:
        "Write a change's patch to .git/mere-review.patch in the candidate, where a read-only reviewer can read it, and record its size, the files it changes and those outside the allowed paths. Runs no command.",
      arguments: ReviewPacketArgsSchema,
      execute: async (
        args: z.infer<typeof ReviewPacketArgsSchema>,
        context: ModelContext,
      ) => await writeReviewPacket(args, context),
    },
  },
};
