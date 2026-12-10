import { compareVersions } from "./versions.ts";

/** A vulnerability ID that upstream's notes name as fixed in a version. */
export interface NoteId {
  id: string;
  /** The version section or per-version file the ID was found in. */
  version?: string;
  /** The line it appears on, trimmed, for a reviewer. */
  line: string;
  file: string;
}

export interface NotesFile {
  path: string;
  text: string;
}

export interface NotesResult {
  ids: NoteId[];
  /** Files that could not be scoped to a version range, and why. */
  skipped: string[];
}

const ID_PATTERN =
  /\b(CVE-\d{4}-\d{4,}|GHSA-[a-z0-9]{4}-[a-z0-9]{4}-[a-z0-9]{4})\b/gi;

/** Words that make a mention an announcement of a fix, not a reference. */
const FIX_WORDS =
  /\b(fix(?:es|ed)?|address(?:es|ed)?|resolve[sd]?|patch(?:es|ed)?|secur\w*|vulnerab\w*|advisor\w*|mitigat\w*|exploit\w*)\b/i;

/** What may precede an ID on a line that is an entry about that ID. */
const LEADING =
  /^[\s*\-•>#]*(?:\d+[.)]\s+)?(?:\(#?\d+(?:,\s*#?\d+)*\)\s*)?[(\[]?$/;

/**
 * The version in a heading line such as "Version 10.49 ...", "## [2.53.1] -
 * 2026-01-01" or "# NEWS for rsync 3.4.4 (8 Jun 2026)". A marked heading (a
 * leading # or =) or one with an underline may have a few words before the
 * version; a plain line may have only one, so that a sentence such as "Fixed
 * in version 2.3 of the library" is not read as a heading.
 */
function headingVersion(line: string, next: string | undefined) {
  const marked = /^\s*[#=*]+\s/.test(line);
  const underlined = next !== undefined && /^[-=~^]{3,}\s*$/.test(next.trim());
  const words = marked || underlined ? 4 : 1;
  const pattern = new RegExp(
    `^[\\s#=*]*\\[?(?:[A-Za-z][A-Za-z0-9+._-]*\\s+){0,${words}}` +
      `(?:[Vv]ersion\\s+|[Rr]elease\\s+|[Vv])?(\\d+(?:\\.\\d+)+)\\]?` +
      `(?=[\\s:,()\\-—–]|$)`,
  );
  return pattern.exec(line)?.[1];
}

function normalize(id: string): string {
  return id.toUpperCase().startsWith("GHSA-")
    ? "GHSA-" + id.slice(5).toLowerCase()
    : id.toUpperCase();
}

/**
 * IDs the text names as fixed. An ID counts when it leads its line, as list
 * entries do ("* CVE-2026-1234:", "(GHSA-xxxx) Fixed ..."), or when its
 * paragraph announces a fix. A passing reference, such as "In response to
 * CVE-2019-1348, ...", does not count.
 */
export function pickIds(
  text: string,
  version: string | undefined,
  file: string,
): NoteId[] {
  const found = new Map<string, NoteId>();
  for (const paragraph of text.split(/\n[ \t]*\n/)) {
    const announces = FIX_WORDS.test(paragraph.replace(/\s+/g, " "));
    for (const line of paragraph.split("\n")) {
      for (const match of line.matchAll(ID_PATTERN)) {
        const leading = LEADING.test(line.slice(0, match.index));
        if (!leading && !announces) continue;
        const id = normalize(match[1]);
        if (!found.has(id)) {
          found.set(id, {
            id,
            ...(version ? { version } : {}),
            line: line.trim().slice(0, 200),
            file,
          });
        }
      }
    }
  }
  return [...found.values()];
}

export interface Section {
  version: string;
  text: string;
}

/** Split a cumulative notes file at its version headings. */
export function sections(text: string): Section[] {
  const lines = text.split("\n");
  const starts: { index: number; version: string }[] = [];
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (line.length > 100) continue;
    if (i > 0 && lines[i - 1].trim() !== "") continue;
    const version = headingVersion(line, lines[i + 1]);
    if (version) starts.push({ index: i, version });
  }
  return starts.map((start, n) => ({
    version: start.version,
    text: lines.slice(start.index, starts[n + 1]?.index ?? lines.length)
      .join("\n"),
  }));
}

/**
 * The version a per-version notes file is named for, such as
 * `Documentation/RelNotes/2.53.1.adoc`, or undefined for a cumulative file.
 */
export function fileVersion(path: string): string | undefined {
  const parts = path.split("/");
  const base = parts[parts.length - 1];
  const inNotesDirectory = parts.slice(0, -1).some((part) =>
    /^(rel(?:ease)?[-_]?notes?|releases?|changes|news)$/i.test(part)
  );
  const match =
    /^(?:[A-Za-z][A-Za-z0-9+_-]*[-_])?[Vv]?(\d+(?:\.\d+)+)(?:\.\w+)?$/
      .exec(base);
  return inNotesDirectory && match ? match[1] : undefined;
}

const inRange = (version: string, current: string, target: string) =>
  compareVersions(version, current) > 0 &&
  compareVersions(version, target) <= 0;

/**
 * IDs named as fixed in the versions after `current` up to `target`. A file
 * named for one version counts whole if that version is in range. A
 * cumulative file is split at its version headings and only in-range sections
 * count; an ID that also appears in an older section is dropped, and a file
 * with fewer than two recognizable headings is skipped because it cannot be
 * scoped.
 */
export function idsFromNotes(
  files: NotesFile[],
  current: string,
  target: string,
): NotesResult {
  const ids = new Map<string, NoteId>();
  const skipped: string[] = [];
  for (const file of files) {
    const single = fileVersion(file.path);
    if (single !== undefined) {
      if (inRange(single, current, target)) {
        for (const id of pickIds(file.text, single, file.path)) {
          if (!ids.has(id.id)) ids.set(id.id, id);
        }
      }
      continue;
    }
    const parts = sections(file.text);
    if (parts.length < 2) {
      skipped.push(`${file.path}: no version headings to scope by`);
      continue;
    }
    const older = new Set<string>();
    const fresh: NoteId[] = [];
    for (const part of parts) {
      if (inRange(part.version, current, target)) {
        fresh.push(...pickIds(part.text, part.version, file.path));
      } else if (compareVersions(part.version, current) <= 0) {
        for (const id of pickIds(part.text, part.version, file.path)) {
          older.add(id.id);
        }
      }
    }
    for (const id of fresh) {
      if (!older.has(id.id) && !ids.has(id.id)) ids.set(id.id, id);
    }
  }
  return {
    ids: [...ids.values()].sort((a, b) => a.id.localeCompare(b.id)),
    skipped,
  };
}

const NOTES_NAME =
  /^(news|changes|changelog|history|release[-_]?notes?|relnotes|whats?[-_]?new)([-_.].*)?$/i;

/** Archive members worth reading for release notes, at most `limit`. */
export function notesMembers(
  members: string[],
  current: string,
  target: string,
  limit = 40,
): string[] {
  const chosen: string[] = [];
  for (const member of members) {
    if (member.endsWith("/")) continue;
    const parts = member.split("/").filter((part) => part !== "");
    if (parts.length < 2 || parts.length > 5) continue;
    if (parts.includes("..") || member.startsWith("/")) continue;
    const base = parts[parts.length - 1];
    const inside = parts.slice(1, -1);
    const single = fileVersion(parts.slice(1).join("/"));
    if (single !== undefined) {
      if (inRange(single, current, target)) chosen.push(member);
    } else if (
      NOTES_NAME.test(base) &&
      (inside.length === 0 ||
        (inside.length === 1 && /^(docs?|documentation)$/i.test(inside[0])))
    ) {
      chosen.push(member);
    }
  }
  return chosen.slice(0, limit);
}
