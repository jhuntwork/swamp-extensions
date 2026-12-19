import { dirname, isAbsolute, join, normalize } from "node:path";

/** Whether a directory tree holds anything other than directories. */
async function holdsFiles(directory: string): Promise<boolean> {
  for await (const entry of Deno.readDir(directory)) {
    if (!entry.isDirectory) return true;
    if (await holdsFiles(join(directory, entry.name))) return true;
  }
  return false;
}

/** Where Mere keeps its build and source caches inside a root. */
export function rootCachePath(mereRoot: string): string {
  return join(mereRoot, "mere", "dev", "cache");
}

/**
 * Make a Mere root use a persistent build cache that outlives the root.
 *
 * Mere derives both caches from the root: `<root>/mere/dev/cache/build` holds
 * restorable phase, profile and package artifacts and `<root>/mere/dev/cache/sources`
 * holds fetched and unpacked sources. A private per-run root therefore starts
 * every build cold. Linking only this directory shares what Mere keys by
 * content (the phase key hashes the phase, script, environment, source tree,
 * profile tree and in-namespace working directory, not the host root) while the
 * store, repositories and outputs stay private to the run.
 *
 * The call is idempotent for the same target. It refuses to replace a cache
 * that already holds files, and to repoint an existing link, because either
 * would hide or discard artifacts the caller did not mean to drop.
 */
export async function linkBuildCache(
  mereRoot: string,
  cacheDir: string,
): Promise<void> {
  if (
    !isAbsolute(cacheDir) || cacheDir === "/" || cacheDir.endsWith("/") ||
    normalize(cacheDir) !== cacheDir
  ) {
    throw new Error(
      `The shared build cache must be a normalized absolute path: ${cacheDir}`,
    );
  }
  const target = cacheDir;
  const link = rootCachePath(mereRoot);
  if (link === target) return;
  for (const name of ["build", "sources"]) {
    await Deno.mkdir(join(target, name), { recursive: true, mode: 0o700 });
  }
  let existing: Deno.FileInfo | undefined;
  try {
    existing = await Deno.lstat(link);
  } catch (error) {
    if (!(error instanceof Deno.errors.NotFound)) throw error;
  }
  if (existing?.isSymlink) {
    const current = await Deno.readLink(link);
    if (current !== target) {
      throw new Error(
        `${link} already links to ${current}, not ${target}; refusing to repoint a root's build cache`,
      );
    }
    return;
  }
  if (existing) {
    if (!existing.isDirectory) {
      throw new Error(
        `${link} is not a directory or a link to the shared build cache`,
      );
    }
    if (await holdsFiles(link)) {
      throw new Error(
        `${link} already holds build cache files; refusing to replace it with the shared cache ${target}`,
      );
    }
    await Deno.remove(link, { recursive: true });
  } else {
    await Deno.mkdir(dirname(link), { recursive: true });
  }
  await Deno.symlink(target, link);
}
