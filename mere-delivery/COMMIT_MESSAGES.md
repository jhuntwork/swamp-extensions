# Commit messages and pull request descriptions

This is the standard that `@jeremy/mere-delivery` enforces when it commits
a change and opens its pull request. The pull request body is the commit
body, so one text serves both. Call the `describeStandards` method for the
same guidance with the numbers currently in force.

The message is the permanent public record of a change. Write it for a
maintainer reading the history years from now, who has the diff but was
not in your session. The diff shows what changed. The message says why.

## Two standards

A change that only touches recipes follows the recipe standard. Anything
else, in any repository, follows the general standard. The delivery
workflows pick the standard from the changed paths.

### Recipe changes (`recipes/`)

- Name the recipe, then say what changes: `<recipe>: upgrade to <version>`,
  `<recipe>: add version <version>`, or `<recipe>: <what and why in a few
  words>`. At most 69 characters.
- Say what the new version fixes or changes for people who run the
  distribution, and why this version and not another.
- Say what else must change as a result, such as the packages that embed
  a static library and need a rebuild.

### Everything else

- Write the subject as a command. Start with a capital letter, lead with a
  verb such as Add, Cut, Fix, Bump, Make, Start, Stop, Refactor, Reformat,
  Optimize or Document, and do not end with a period. At most 50
  characters.
- Do not write "Added", "Fixes" or "Fixing", and do not use a
  conventional-commit prefix such as `fix:`.
- Say why the change is needed and which choices were made. Say what a
  later reader cannot see in the diff.

## The body, in both

- Link the upstream release notes, advisories or issues behind the change,
  so a reader can check them. A reader should not need the link to follow
  the reason.
- Wrap lines at 72 characters. Leave URLs and code as they are. Markdown
  (lists, links, inline code) is welcome and should still read well as
  plain text.
- Split unrelated changes into separate commits. Each commit is one idea.

## Leave out

- How the change was tested or verified, build and test results, content
  digests, key fingerprints, and what you did or did not try. The pipeline
  and the signed evidence record those, consistently and for every change.
- The names of internal tools or workflows.
- Status claims such as "tests pass", trailers, and notes about who or
  what wrote the change.

First person is fine for a decision ("we kept the old default because...").
It is not a place to narrate your testing ("I checked...", "I could not
reproduce...").

## What the check refuses

These fail the delivery before anything is built or committed, with a
message that says what to change:

- A subject over the limit, empty, ending in a period, or (general) not
  capitalised or written as a command.
- A body line over 72 characters, other than URLs and code.
- First-person accounts of testing, notes about what was not reproduced or
  cross-checked, 64-character content digests, key fingerprints, and the
  names of internal tools.
- Status claims, trailers, and conventional-commit prefixes.

## Examples

A recipe upgrade:

    libfoo: upgrade to 2.4.1

    Pick up the fix for CVE-2026-0001, a heap overflow when parsing crafted
    headers, which the 2.3 series does not receive. 2.4 also changes the
    default timeout from 30s to 10s; nothing in this tree overrides it.

    libfoo is built as a static library, so installed packages only change
    when their dependents are rebuilt: bar and baz embed it.

    The release notes are at:
    https://example.org/libfoo/releases/2.4.1

Another change:

    Fix the store lock held during admission

    Admission kept the store lock while it waited on the network, so a slow
    mirror blocked every other install. Take the lock only around the write,
    and read the network response before it.

    This makes admission safe to retry, which a later change relies on.

A message the check refuses, because it reports the work and not the
reason:

    libfoo: upgrade to 2.4.1

    I tested this locally and the SHA-256 matches. I could not reproduce the
    crash, so that part is untested.
