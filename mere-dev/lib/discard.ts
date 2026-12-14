import { basename, dirname, join, resolve } from "node:path";
import { runCommand } from "./runner.ts";

/** Development repositories whose name starts with this belong to one run. */
export const RUN_REPOSITORY_PREFIX = "run-";

const DAY_MS = 24 * 60 * 60 * 1000;

/** Escape text for use inside a regular expression. */
export function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * The name of the development repository one workflow run imports its build
 * into: `run-` plus the first two groups of the run id. A name made from the
 * run keeps one run's packages apart from every other run's.
 */
export function runRepositoryName(runId: string): string {
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}/i.test(runId)) {
    throw new Error("runId must be a workflow run id");
  }
  return `${RUN_REPOSITORY_PREFIX}${runId.slice(0, 13).toLowerCase()}`;
}

/** The directory `mere dev import <name>` stores a development repository in. */
export function repositoryDir(mereRoot: string, repository: string): string {
  return join(mereRoot, "mere", "dev", "repo", repository);
}

/**
 * Remove a directory tree that Mere may have left read-only. Directories under
 * it are made removable first; symbolic links are never followed.
 */
export async function discardTree(root: string): Promise<void> {
  async function unlock(directory: string) {
    await Deno.chmod(directory, 0o700);
    for await (const entry of Deno.readDir(directory)) {
      if (entry.isDirectory) await unlock(join(directory, entry.name));
    }
  }
  try {
    if (!(await Deno.lstat(root)).isDirectory) {
      throw new Error(`Refusing to clean a non-directory: ${root}`);
    }
  } catch (error) {
    if (error instanceof Deno.errors.NotFound) return;
    throw error;
  }
  await unlock(root);
  await Deno.remove(root, { recursive: true });
}

/** Disk use of a tree in bytes, counting each hard-linked file once. */
export async function treeBytes(
  path: string,
  signal?: AbortSignal,
): Promise<number> {
  const result = await runCommand("du", ["-sk", "--", path], {
    signal,
    timeoutMs: 120_000,
    maxOutputBytes: 4096,
  });
  const kilobytes = /^(\d+)\s/.exec(result.stdout);
  // du exits nonzero when it meets an unreadable entry but still reports.
  if (!kilobytes) {
    throw new Error(`could not measure ${path}: ${result.stderr.trim()}`);
  }
  return Number(kilobytes[1]) * 1024;
}

export interface StaleEntry {
  path: string;
  ageDays: number;
}

/**
 * Directories directly under `parent` whose name matches. A missing parent has
 * none. Symbolic links and plain files are never listed.
 */
export async function childDirectories(
  parent: string,
  match: RegExp,
): Promise<{ path: string; mtimeMs: number }[]> {
  const found: { path: string; mtimeMs: number }[] = [];
  try {
    for await (const entry of Deno.readDir(parent)) {
      if (!entry.isDirectory || !match.test(entry.name)) continue;
      const path = join(parent, entry.name);
      const info = await Deno.lstat(path);
      if (!info.isDirectory || info.mtime === null) continue;
      found.push({ path, mtimeMs: info.mtime.getTime() });
    }
  } catch (error) {
    if (error instanceof Deno.errors.NotFound) return [];
    throw error;
  }
  return found.sort((a, b) => a.path.localeCompare(b.path));
}

/** Those of `childDirectories` last changed more than `olderThanDays` ago. */
export async function staleChildren(
  parent: string,
  match: RegExp,
  olderThanDays: number,
  now: number = Date.now(),
): Promise<StaleEntry[]> {
  return (await childDirectories(parent, match))
    .filter((entry) => now - entry.mtimeMs > olderThanDays * DAY_MS)
    .map((entry) => ({
      path: entry.path,
      ageDays: Math.floor((now - entry.mtimeMs) / DAY_MS),
    }));
}

/**
 * Check that every archive is a package file directly inside one export
 * directory of this root's `dev/outputs`, so an import can name only what the
 * build produced.
 */
export async function assertOutputArchives(
  mereRoot: string,
  archives: string[],
): Promise<void> {
  const outputs = join(mereRoot, "mere", "dev", "outputs");
  for (const archive of archives) {
    const normal = resolve(archive);
    if (
      normal !== archive || dirname(dirname(normal)) !== outputs ||
      !basename(normal).endsWith(".pkg.tar.zst")
    ) {
      throw new Error(
        `${archive} is not a package archive in an export directory of ${outputs}`,
      );
    }
    const info = await Deno.lstat(normal);
    if (!info.isFile) throw new Error(`${archive} is not a regular file`);
  }
}
