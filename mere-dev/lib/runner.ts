/** Fixed locations of setsid, in order of preference. */
const SETSID_PATHS = ["/usr/bin/setsid", "/bin/setsid"];

export interface CommandResult {
  exitCode: number;
  stdout: string;
  stderr: string;
  stdoutBytes: number;
  stderrBytes: number;
  truncated: boolean;
  durationMs: number;
}

/** Drain both pipes while retaining only a bounded tail from each. */
export async function runCommand(
  command: string,
  args: string[],
  options: {
    signal?: AbortSignal;
    cwd?: string;
    env?: Record<string, string>;
    clearEnv?: boolean;
    isolatedProcessGroup?: boolean;
    logPaths?: { stdout: string; stderr: string };
    timeoutMs?: number;
    maxOutputBytes?: number;
  } = {},
): Promise<CommandResult> {
  const limit = options.maxOutputBytes ?? 64 * 1024;
  const timeoutMs = options.timeoutMs ?? 30 * 60 * 1000;
  if (!Number.isSafeInteger(limit) || limit < 1) {
    throw new Error("maxOutputBytes must be a positive safe integer");
  }
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1) {
    throw new Error("timeoutMs must be a positive safe integer");
  }
  const signal = AbortSignal.any([
    ...(options.signal ? [options.signal] : []),
    AbortSignal.timeout(timeoutMs),
  ]);
  signal.throwIfAborted();
  const start = performance.now();
  const grouped = options.isolatedProcessGroup === true;
  if (grouped && Deno.build.os !== "linux") {
    throw new Error("An isolated command process group requires Linux");
  }
  const logOptions = { write: true, create: true, truncate: true, mode: 0o600 };
  using stdoutLog = options.logPaths
    ? await Deno.open(options.logPaths.stdout, logOptions)
    : undefined;
  using stderrLog = options.logPaths
    ? await Deno.open(options.logPaths.stderr, logOptions)
    : undefined;
  signal.throwIfAborted();
  // Mere and its smoke runner are local tools, invoked with direct argv.
  // A grouped command runs under setsid at a fixed absolute path, never one
  // found through PATH. Mere hosts have setsid (a BusyBox applet) only in /bin.
  const launchers = grouped ? SETSID_PATHS : [command];
  let child: Deno.ChildProcess | undefined;
  for (const [index, launcher] of launchers.entries()) {
    try {
      // swamp-quality-ignore deno-command
      child = new Deno.Command(launcher, {
        args: grouped ? ["--", command, ...args] : args,
        cwd: options.cwd,
        env: options.env,
        clearEnv: options.clearEnv,
        stdin: "null",
        stdout: "piped",
        stderr: "piped",
      }).spawn();
      break;
    } catch (error) {
      // Only a missing setsid selects the next path; any other failure,
      // including a missing command when not grouped, is reported.
      if (
        !grouped || !(error instanceof Deno.errors.NotFound) ||
        index === launchers.length - 1
      ) throw error;
    }
  }
  if (!child) throw new Error("No process launcher was started");
  let abortRequested = false;
  let directChildExited = false;
  const statusPromise = child.status.then((status) => {
    directChildExited = true;
    return status;
  });
  const abort = () => {
    if (abortRequested) return;
    abortRequested = true;
    if (grouped) {
      try {
        Deno.kill(-child.pid, "SIGKILL");
        return;
      } catch (error) {
        // Cancellation can arrive before setsid has established the group.
        if (!(error instanceof Deno.errors.NotFound)) throw error;
      }
    }
    if (directChildExited) return;
    try {
      child.kill("SIGKILL");
    } catch (error) {
      if (!(error instanceof Deno.errors.NotFound)) throw error;
    }
  };
  signal.addEventListener("abort", abort, { once: true });
  if (signal.aborted) abort();
  async function capture(
    stream: ReadableStream<Uint8Array>,
    log?: Deno.FsFile,
  ) {
    const reader = stream.getReader();
    let tail = new Uint8Array(0);
    let total = 0;
    try {
      while (true) {
        const { value, done } = await reader.read();
        if (done) break;
        total += value.length;
        if (log) {
          let written = 0;
          while (written < value.length) {
            const count = await log.write(value.subarray(written));
            if (count === 0) {
              throw new Error("Could not make progress writing command log");
            }
            written += count;
          }
        }
        const kept = value.subarray(Math.max(0, value.length - limit));
        const previous = tail.subarray(
          Math.max(0, tail.length - (limit - kept.length)),
        );
        const next = new Uint8Array(previous.length + kept.length);
        next.set(previous);
        next.set(kept, previous.length);
        tail = next;
      }
    } finally {
      reader.releaseLock();
    }
    return { text: new TextDecoder().decode(tail), total };
  }
  const pending = [
    statusPromise,
    capture(child.stdout, stdoutLog),
    capture(child.stderr, stderrLog),
  ] as const;
  try {
    const [status, stdout, stderr] = await Promise.all(pending);
    signal.throwIfAborted();
    return {
      exitCode: status.code,
      stdout: stdout.text,
      stderr: stderr.text,
      stdoutBytes: stdout.total,
      stderrBytes: stderr.total,
      truncated: stdout.total > limit || stderr.total > limit,
      durationMs: performance.now() - start,
    };
  } catch (error) {
    // A log write can fail while the process is still running. Stop and reap
    // it before the caller removes the temporary home or build root.
    abort();
    await Promise.allSettled(pending);
    throw error;
  } finally {
    signal.removeEventListener("abort", abort);
  }
}

/** Like runCommand, but throws (with a bounded tail) on a nonzero exit. */
export async function runChecked(
  command: string,
  args: string[],
  options: Parameters<typeof runCommand>[2] = {},
): Promise<CommandResult> {
  const result = await runCommand(command, args, options);
  if (result.exitCode !== 0) {
    const tail = (result.stderr || result.stdout).trim();
    throw new Error(
      `${command} exited with code ${result.exitCode}${
        tail ? `: ${tail}` : ""
      }`,
    );
  }
  return result;
}
