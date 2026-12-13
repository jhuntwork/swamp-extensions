import { join } from "node:path";
import { runCommand } from "./runner.ts";
import { compareVersions, versionFromTag } from "./versions.ts";
import { type NotesFile, notesMembers } from "./release_notes.ts";

const MAX_NOTES_BYTES = 2 * 1024 * 1024;
/** Releases at or below the current version to read, to see what was already fixed. */
const OLDER_RELEASES = 5;
const ARCHIVE = /\.(tar\.(?:gz|xz|bz2|zst)|tgz|txz|tbz2?|tzst)$/i;

export interface GithubNotesProviders {
  fetcher: typeof fetch;
  signal: AbortSignal;
  githubToken?: string;
}

/** Release bodies for the releases after `current` up to `target`. */
export async function githubReleaseNotes(
  repo: { owner: string; repo: string },
  current: string,
  target: string,
  prefixes: string[],
  providers: GithubNotesProviders,
): Promise<{ files: NotesFile[]; note: string }> {
  const url =
    `https://api.github.com/repos/${repo.owner}/${repo.repo}/releases?per_page=100`;
  const response = await providers.fetcher(url, {
    headers: {
      accept: "application/vnd.github+json",
      "user-agent": "swamp-mere",
      ...(providers.githubToken
        ? { authorization: `Bearer ${providers.githubToken}` }
        : {}),
    },
    signal: AbortSignal.any([providers.signal, AbortSignal.timeout(30_000)]),
  });
  if (!response.ok) {
    await response.body?.cancel();
    throw new Error(`HTTP ${response.status} from api.github.com`);
  }
  const releases = await response.json() as {
    tag_name: string;
    draft?: boolean;
    prerelease?: boolean;
    body?: string | null;
  }[];
  const files: NotesFile[] = [];
  const seen = new Set<string>();
  let inRange = 0;
  let older = 0;
  for (const release of releases) {
    if (release.draft || release.prerelease || !release.body) continue;
    for (const prefix of prefixes) {
      const version = versionFromTag(release.tag_name, prefix, current);
      if (version === undefined || seen.has(version)) continue;
      if (
        compareVersions(version, current) > 0 &&
        compareVersions(version, target) <= 0
      ) {
        seen.add(version);
        inRange++;
        files.push({ path: `releases/${version}`, text: release.body });
      } else if (
        compareVersions(version, current) <= 0 && older < OLDER_RELEASES
      ) {
        // What the current and earlier releases already announced.
        seen.add(version);
        older++;
        files.push({ path: `releases/${version}`, text: release.body });
      }
      break;
    }
  }
  return {
    files,
    note: `${inRange} release${inRange === 1 ? "" : "s"} in range`,
  };
}

/**
 * Read the release notes files inside a source archive. Only members chosen
 * by name are extracted, and a member that is not a regular file is ignored,
 * so a link cannot lead the reader outside the archive.
 */
export async function archiveNotes(
  archive: string,
  current: string,
  target: string,
  signal: AbortSignal,
  /** The archive's name or URL, when the file on disk is named by hash. */
  name: string = archive,
): Promise<{ files: NotesFile[]; note: string }> {
  if (!ARCHIVE.test(name.split(/[?#]/)[0])) {
    return { files: [], note: "source is not a tar archive" };
  }
  const listing = await runCommand("tar", ["-tf", archive], {
    signal,
    timeoutMs: 120_000,
    maxOutputBytes: 32 * 1024 * 1024,
  });
  if (listing.exitCode !== 0 || listing.truncated) {
    return {
      files: [],
      note: listing.truncated
        ? "archive listing is too long to read"
        : `tar could not list the archive: ${
          listing.stderr.trim().slice(0, 120)
        }`,
    };
  }
  const members = notesMembers(
    listing.stdout.split("\n").filter((line) => line !== ""),
    current,
    target,
  );
  if (members.length === 0) return { files: [], note: "no notes files found" };
  const directory = await Deno.makeTempDir({ prefix: "mere-notes-" });
  try {
    const extracted = await runCommand("tar", [
      "-xf",
      archive,
      "-C",
      directory,
      "--no-same-owner",
      "--no-same-permissions",
      "--",
      ...members,
    ], { signal, timeoutMs: 120_000 });
    if (extracted.exitCode !== 0) {
      return {
        files: [],
        note: `tar could not extract notes: ${
          extracted.stderr.trim().slice(0, 120)
        }`,
      };
    }
    const root = await Deno.realPath(directory);
    const files: NotesFile[] = [];
    for (const member of members) {
      const path = join(directory, member);
      let info: Deno.FileInfo;
      try {
        info = await Deno.lstat(path);
      } catch (error) {
        if (error instanceof Deno.errors.NotFound) continue;
        throw error;
      }
      if (!info.isFile || info.size > MAX_NOTES_BYTES) continue;
      if (!(await Deno.realPath(path)).startsWith(root + "/")) continue;
      files.push({
        path: member.split("/").slice(1).join("/"),
        text: await Deno.readTextFile(path),
      });
    }
    return {
      files,
      note: `read ${files.length} notes file${files.length === 1 ? "" : "s"}`,
    };
  } finally {
    await Deno.remove(directory, { recursive: true });
  }
}
