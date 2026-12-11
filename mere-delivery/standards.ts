import type { CommitStyle } from "./commit_policy.ts";
import { type ProfileName, rulesFor } from "./profiles.ts";

/** The verbs the guidance suggests a subject lead with. */
const TEACHING_VERBS = [
  "Add",
  "Cut",
  "Fix",
  "Bump",
  "Make",
  "Start",
  "Stop",
  "Refactor",
  "Reformat",
  "Optimize",
  "Document",
];

/** A recipe change that the standard accepts, kept here so a test can prove it. */
export const GOOD_RECIPE_MESSAGE = `libfoo: upgrade to 2.4.1

Pick up the fix for CVE-2026-0001, a heap overflow when parsing crafted
headers, which the 2.3 series does not receive. 2.4 also changes the
default timeout from 30s to 10s; nothing in this tree overrides it.

libfoo is built as a static library, so installed packages only change
when their dependents are rebuilt: bar and baz embed it.

The release notes are at:
https://example.org/libfoo/releases/2.4.1`;

/** A general change that the standard accepts, kept here so a test can prove it. */
export const GOOD_GENERAL_MESSAGE = `Fix the store lock held during admission

Admission kept the store lock while it waited on the network, so a slow
mirror blocked every other install. Take the lock only around the write,
and read the network response before it.

This makes admission safe to retry, which a later change relies on.`;

/** A message the standard refuses, with the reasons, for the guidance text. */
export const BAD_MESSAGE = `libfoo: upgrade to 2.4.1

I tested this locally and the SHA-256 matches. I could not reproduce the
crash, so that part is untested.`;

/** Guidance for one standard, with every number taken from the rules in force. */
export function describeStandards(
  profile: ProfileName,
  style: CommitStyle,
): string {
  const rules = rulesFor(profile, style);
  const subject = style === "recipe"
    ? [
      `Name the recipe, then say what changes: \`<recipe>: upgrade to <version>\`, \`<recipe>: add version <version>\`, or \`<recipe>: <what and why in a few words>\`. At most ${rules.maxSubjectLength} characters.`,
    ]
    : [
      `Write a command: start with a capital letter, lead with a verb such as ${
        TEACHING_VERBS.join(", ")
      }, and do not end with a period. At most ${rules.maxSubjectLength} characters.`,
      `Do not write "Added", "Fixes" or "Fixing", and do not use a conventional-commit prefix such as "fix:".`,
    ];
  const body = style === "recipe"
    ? [
      "For an upgrade, say what the new version fixes or changes for people who run the distribution, and why this version and not another.",
      "Say what else must change as a result, such as the packages that embed a static library and need a rebuild.",
    ]
    : [
      "Say why the change is needed and which choices were made. Say what a later reader cannot see in the diff.",
    ];
  return [
    `Commit message standard for ${profile}, ${style} changes`,
    "",
    "The commit message is the permanent public record of the change, and the pull request body is the same text. Write for a maintainer reading the history years from now, who has the diff but was not in this session.",
    "",
    "Subject",
    ...subject.map((line) => `- ${line}`),
    "",
    "Body",
    "- Explain why the change is made and the choices behind it. The diff already shows what changed.",
    ...body.map((line) => `- ${line}`),
    "- Link the upstream release notes, advisories or issues behind the change, so a reader can check them.",
    `- Wrap lines at ${rules.maxBodyLineLength} characters. Markdown (lists, links, inline code) is welcome and should still read well as plain text. Leave URLs and code as they are.`,
    "",
    "Leave out",
    "- How the change was tested or verified, build and test results, digests, key fingerprints, and what you did or did not try. The pipeline and the signed evidence record those.",
    '- The names of internal tools or workflows, and status claims such as "tests pass".',
    "",
    "A good message:",
    "",
    ...(style === "recipe" ? GOOD_RECIPE_MESSAGE : GOOD_GENERAL_MESSAGE).split(
      "\n",
    ).map((line) => `    ${line}`),
    "",
    "A message the check refuses, because it reports the work and not the reason:",
    "",
    ...BAD_MESSAGE.split("\n").map((line) => `    ${line}`),
  ].join("\n");
}
