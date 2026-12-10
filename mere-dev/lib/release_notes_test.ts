import { assertEquals } from "./assert_test.ts";
import {
  fileVersion,
  idsFromNotes,
  notesMembers,
  pickIds,
  sections,
} from "./release_notes.ts";

// Text from git's Documentation/RelNotes/2.50.2.adoc.
const GIT_2_50_2 = `Git v2.50.2 Release Notes
=========================

This addresses the security issues CVE-2026-111760, CVE-2026-113408,
CVE-2026-114466, CVE-2026-114467, CVE-2026-114469 and CVE-2026-105437.

This release also backports fixes necessary to let the CI builds pass
successfully.

Fixes since v2.50.1
-------------------

 * CVE-2026-111760:

   Recursive clones are susceptible to Remote Code Execution: an
   attacker-controlled repository can be crafted.

 * CVE-2026-114466:

   In response to CVE-2019-1348, \`fast-import\` disallows the \`export-marks\`
   feature by default. The features \`rewrite-submodules-to\` and
   \`rewrite-submodules-from\` as well as the option \`export-pack-edges\` that
   were introduced in the meantime also allow reading from arbitrary paths,
   and are therefore now also disallowed by default.
`;

const GIT_2_53_1 = `Git v2.53.1 Release Notes
=========================

This release merges up the fix that appears in v2.50.2, v2.51.3 and
v2.52.1 to address CVE-2026-111760, CVE-2026-113408, CVE-2026-114466,
CVE-2026-114467, CVE-2026-114469 and CVE-2026-105437; see the
release notes for these versions for details.
`;

// Shape of pcre2's ChangeLog.
const PCRE2_CHANGELOG = `Change Log for PCRE2
--------------------

Version 10.49 28-September-2026
-------------------------------

1. (GHSA-r9hj-j2rw-4q3m) Security fix to prevent an out-of-bounds write with
arbitrary data. Applications are only affected if using the JIT stack APIs.

Version 10.48 31-August-2026
----------------------------

1. (#826) [GHSA-q7rw-r7qq-2hx6] Initialized alignment padding in serialized
character lists so that pcre2_serialize_encode() does not expose two bytes.

2. (#830) Updated Unicode support to Unicode 17.0.

35. (GHSA-3r4p-g7gg-ppmf) Fixed an out-of-bounds write in DFA matching when
using a heap limit.

Version 10.47 21-October-2025
-----------------------------

1. (GHSA-old1-old2-old3) Fixed something old, and mentioned again in 10.48:
GHSA-old1-old2-old3 is not new.

Version 10.46 27-August-2025
----------------------------

1. Nothing to see.
`;

Deno.test("a per-version git notes file yields the CVEs it announces", () => {
  const result = idsFromNotes(
    [{ path: "Documentation/RelNotes/2.53.1.adoc", text: GIT_2_53_1 }],
    "2.53.0",
    "2.53.1",
  );
  assertEquals(result.ids.map((i) => i.id), [
    "CVE-2026-105437",
    "CVE-2026-111760",
    "CVE-2026-113408",
    "CVE-2026-114466",
    "CVE-2026-114467",
    "CVE-2026-114469",
  ]);
  assertEquals(result.ids[0].version, "2.53.1");
});

Deno.test("an older CVE mentioned in passing is not reported as fixed", () => {
  const ids = pickIds(GIT_2_50_2, "2.50.2", "RelNotes/2.50.2.adoc").map((i) =>
    i.id
  );
  assertEquals(ids.includes("CVE-2019-1348"), false);
  assertEquals(ids.includes("CVE-2026-114466"), true);
  assertEquals(ids.includes("CVE-2026-111760"), true);
});

Deno.test("a notes file for a version outside the range is ignored", () => {
  const files = [
    { path: "Documentation/RelNotes/2.53.0.adoc", text: GIT_2_53_1 },
    { path: "Documentation/RelNotes/2.54.0.adoc", text: GIT_2_53_1 },
  ];
  assertEquals(idsFromNotes(files, "2.53.0", "2.53.1").ids, []);
});

Deno.test("a cumulative ChangeLog counts only the sections in range", () => {
  const result = idsFromNotes(
    [{ path: "ChangeLog", text: PCRE2_CHANGELOG }],
    "10.47",
    "10.49",
  );
  assertEquals(result.ids.map((i) => [i.id, i.version]), [
    ["GHSA-3r4p-g7gg-ppmf", "10.48"],
    ["GHSA-q7rw-r7qq-2hx6", "10.48"],
    ["GHSA-r9hj-j2rw-4q3m", "10.49"],
  ]);
});

Deno.test("an ID that also appears in an older section is not new", () => {
  const text = `Version 2.0

Fixed CVE-2026-1001 here.

Version 1.0

Fixed CVE-2026-1001 here, and CVE-2026-1002.
`;
  assertEquals(
    idsFromNotes([{ path: "NEWS", text }], "1.0", "2.0").ids,
    [],
  );
});

Deno.test("a cumulative file with no recognizable version headings is skipped, not guessed", () => {
  const result = idsFromNotes(
    [{
      path: "NEWS",
      text: "Fixed CVE-2026-2001 sometime.\n\nFixed CVE-2026-2002 later.\n",
    }],
    "1.0",
    "2.0",
  );
  assertEquals(result.ids, []);
  assertEquals(result.skipped, ["NEWS: no version headings to scope by"]);
});

Deno.test("a GitHub release body counts as that version's notes", () => {
  const result = idsFromNotes(
    [
      { path: "releases/2.1.0", text: "Security: fixes CVE-2026-3001." },
      { path: "releases/2.0.0", text: "Security: fixes CVE-2026-3000." },
      { path: "releases/2.2.0", text: "Security: fixes CVE-2026-3002." },
    ],
    "2.0.0",
    "2.1.0",
  );
  assertEquals(result.ids.map((i) => i.id), ["CVE-2026-3001"]);
});

Deno.test("IDs are normalized and a bare mention without a fix word is ignored", () => {
  assertEquals(
    pickIds("Thanks to cve-2026-4001 reporter for the idea.\n", "1", "f")
      .length,
    0,
  );
  assertEquals(
    pickIds("Fixes cve-2026-4001 and ghsa-ABCD-efgh-1234.\n", "1", "f").map((
      i,
    ) => i.id),
    ["CVE-2026-4001", "GHSA-abcd-efgh-1234"],
  );
});

Deno.test("sections recognize plain, underlined and markdown headings", () => {
  const found = sections(
    "Version 3.1 1 Jan\n-----\n\ntext\n\n## [3.0.1] - 2026-01-01\n\ntext\n\n3.0 (2025)\n\ntext\n",
  ).map((s) => s.version);
  assertEquals(found, ["3.1", "3.0.1", "3.0"]);
});

Deno.test("fileVersion reads per-version names and leaves cumulative files alone", () => {
  assertEquals(fileVersion("Documentation/RelNotes/2.53.1.adoc"), "2.53.1");
  assertEquals(fileVersion("doc/release-notes/relnotes-1.4.txt"), "1.4");
  assertEquals(fileVersion("NEWS"), undefined);
  assertEquals(fileVersion("docs/guide-1.2.md"), undefined);
});

Deno.test("notesMembers picks the notes in range and nothing outside the project root", () => {
  const members = [
    "git-2.53.1/",
    "git-2.53.1/NEWS",
    "git-2.53.1/README.md",
    "git-2.53.1/Documentation/RelNotes/2.53.1.adoc",
    "git-2.53.1/Documentation/RelNotes/2.53.0.adoc",
    "git-2.53.1/Documentation/RelNotes/2.54.0.adoc",
    "git-2.53.1/contrib/deep/nested/NEWS",
    "git-2.53.1/third_party/zlib/ChangeLog",
    "git-2.53.1/../escape/NEWS",
    "/abs/NEWS",
  ];
  assertEquals(notesMembers(members, "2.53.0", "2.53.1"), [
    "git-2.53.1/NEWS",
    "git-2.53.1/Documentation/RelNotes/2.53.1.adoc",
    // Not in range, but at the current version: what was already announced.
    "git-2.53.1/Documentation/RelNotes/2.53.0.adoc",
  ]);
});

// Shape and wording of rsync's NEWS.md, which has "# NEWS for rsync X (date)"
// headings and bulleted CVEs with their CVSS scores.
const RSYNC_NEWS = `# NEWS for rsync 3.4.4 (8 Jun 2026)

## Changes in this version:

This is a conservative point release that backports regression fixes
on top of 3.4.3.  No new features are included.

### BUG FIXES:

- Honour a relative alt-basis directory on a daemon receiver.

# NEWS for rsync 3.4.3 (20 May 2026)

## Changes in this version:

### SECURITY FIXES:

Six CVEs are fixed in this release.  Three of the six (CVE-2026-29518, CVE-2026-43617,
CVE-2026-43619) require non-default daemon configuration to reach.  Two (CVE-2026-43618,
CVE-2026-43620) are reachable from a normal pull.

- CVE-2026-29518 (CVSS v4.0 7.3, HIGH): TOCTOU symlink race condition
  allowing local privilege escalation in daemon mode without chroot.

- CVE-2026-43618 (CVSS v3.1 8.1, HIGH): Integer overflow in the
  compressed-token decoder.

  This is an audit of CVE-2024-12084, which was fixed earlier.

# NEWS for rsync 3.4.1 (16 Jan 2025)

## Changes in this version:

### SECURITY FIXES:

- CVE-2024-12084 - Heap Buffer Overflow in Checksum Parsing.
`;

Deno.test("rsync's NEWS.md headings and bulleted CVEs are scoped to the versions in range", () => {
  assertEquals(sections(RSYNC_NEWS).map((s) => s.version), [
    "3.4.4",
    "3.4.3",
    "3.4.1",
  ]);
  const result = idsFromNotes(
    [{ path: "NEWS.md", text: RSYNC_NEWS }],
    "3.4.1",
    "3.4.4",
  );
  assertEquals(result.skipped, []);
  assertEquals(result.ids.map((i) => [i.id, i.version]), [
    ["CVE-2026-29518", "3.4.3"],
    ["CVE-2026-43617", "3.4.3"],
    ["CVE-2026-43618", "3.4.3"],
    ["CVE-2026-43619", "3.4.3"],
    ["CVE-2026-43620", "3.4.3"],
  ]);
});

Deno.test("an older CVE named inside a newer section is not reported when the old section has it", () => {
  const ids = idsFromNotes(
    [{ path: "NEWS.md", text: RSYNC_NEWS }],
    "3.4.1",
    "3.4.4",
  ).ids
    .map((i) => i.id);
  assertEquals(ids.includes("CVE-2024-12084"), false);
});

Deno.test("a sentence that merely contains a version is not a heading", () => {
  const found = sections(
    "Version 2.0\n\nFixed in version 2.3 of the library, the crash.\n\nVersion 1.0\n\nold\n",
  ).map((s) => s.version);
  assertEquals(found, ["2.0", "1.0"]);
});

Deno.test("notes in bundled third-party directories are not read", () => {
  assertEquals(
    notesMembers(
      [
        "rsync-3.4.4/NEWS.md",
        "rsync-3.4.4/zlib/ChangeLog",
        "rsync-3.4.4/popt/CHANGES",
        "rsync-3.4.4/doc/NEWS",
        "rsync-3.4.4/docs/CHANGES",
      ],
      "3.4.1",
      "3.4.4",
    ),
    ["rsync-3.4.4/NEWS.md", "rsync-3.4.4/doc/NEWS", "rsync-3.4.4/docs/CHANGES"],
  );
});

Deno.test("notesMembers also reads the newest few notes at or below the current version", () => {
  const members = ["p-2.0/NEWS"];
  for (let minor = 0; minor <= 12; minor++) {
    members.push(`p-2.0/Documentation/RelNotes/1.${minor}.0.adoc`);
  }
  members.push("p-2.0/Documentation/RelNotes/2.0.0.adoc");
  const chosen = notesMembers(members, "1.12.0", "2.0.0");
  assertEquals(chosen.slice(0, 2), [
    "p-2.0/NEWS",
    "p-2.0/Documentation/RelNotes/2.0.0.adoc",
  ]);
  assertEquals(
    chosen.slice(2).map((m) => m.split("/").pop()),
    [
      "1.12.0.adoc",
      "1.11.0.adoc",
      "1.10.0.adoc",
      "1.9.0.adoc",
      "1.8.0.adoc",
      "1.7.0.adoc",
    ],
  );
});

// The case that produced a false positive: git 2.54.1's notes repeat the CVEs
// that 2.53.1 already fixed.
const GIT_2_54_1 = `Git v2.54.1 Release Notes
=========================

This release merges up the fixes that appear in v2.50.2, v2.51.3, v2.52.1 and
v2.53.1 to address CVE-2026-111760, CVE-2026-113408 and CVE-2026-114466; see the
release notes for these versions for details.

 * CVE-2026-120001:

   A new problem fixed in this release only.
`;

Deno.test("CVEs that the notes for the current version announced are not new in a later release", () => {
  const result = idsFromNotes(
    [
      { path: "Documentation/RelNotes/2.54.1.adoc", text: GIT_2_54_1 },
      { path: "Documentation/RelNotes/2.53.1.adoc", text: GIT_2_53_1 },
    ],
    "2.53.1",
    "2.54.1",
  );
  assertEquals(result.ids.map((i) => i.id), ["CVE-2026-120001"]);
});

Deno.test("without the older notes the repeat looks new, which is why they are read", () => {
  const result = idsFromNotes(
    [{ path: "Documentation/RelNotes/2.54.1.adoc", text: GIT_2_54_1 }],
    "2.53.1",
    "2.54.1",
  );
  assertEquals(result.ids.length, 4);
});

Deno.test("a GitHub release at the current version also marks its CVEs as already fixed", () => {
  const result = idsFromNotes(
    [
      {
        path: "releases/2.1.0",
        text: "Security: fixes CVE-2026-3001 and CVE-2026-3002.",
      },
      { path: "releases/2.0.0", text: "Security: fixes CVE-2026-3001." },
    ],
    "2.0.0",
    "2.1.0",
  );
  assertEquals(result.ids.map((i) => i.id), ["CVE-2026-3002"]);
});
