# @jeremy/mere-pm-dev

`@jeremy/mere-pm-dev` develops the **Mere package manager itself** from an
explicit source checkout or isolated worktree. It is separate from:

- `@jeremy/mere-dev`, which develops Mere recipes and package outputs;
- `@jeremy/mere-shell`, which executes typed commands inside a verified Mere
  shell namespace.

This model deliberately has no release acquisition, package-root management,
recipe build, signing, import, push, or publishing authority. It invokes only
fixed Zig command vectors in the configured source tree.

## Create a model

```sh
swamp model create @jeremy/mere-pm-dev mere-pm-validation
```

`sourcePath` is supplied to every method. It must name an explicit directory
containing both `build.zig` and `build.zig.zon`; this keeps validation bound to
the isolated worktree created for a workflow run.

Every command runs in the `@jeremy/mere-shell` definition named by the `shell`
global argument, with the `packages` global argument as its package list.
`zigVersion` (default `0.17.1`) pins the exact Zig that shell installs. Mere
builds a shell once and reuses it for as long as its package list is unchanged,
so an unpinned `zig` would stay on whichever version the repository offered the
first time. Before any method that runs Zig, the model runs `zig version` in the
shell and compares it with `minimum_zig_version` in the source's
`build.zig.zon`: the major and minor versions must match and the patch must be
at least the minimum's. A mismatch fails the method with a result `error` that
says so, before anything is built. When Mere moves to a new Zig release, set
`zigVersion` in the definition's global arguments
(`swamp behavior edit <name>`), or raise `DEFAULT_ZIG_VERSION` in this
extension.

## Methods

| Method         | Fixed argv                                             | Purpose                                            |
| -------------- | ------------------------------------------------------ | -------------------------------------------------- |
| `fmtCheck`     | `zig fmt --check src build.zig build.zig.zon`          | Check that the sources are formatted.              |
| `build`        | `zig build`                                            | Build the package-manager executable.              |
| `test`         | `zig build test --summary all`                         | Run the full source-tree test suite.               |
| `testOnly`     | `zig build test -Dtest-filter=<name>... --summary all` | Run only the named tests.                          |
| `testRed`      | as `testOnly`                                          | Record that the named tests fail.                  |
| `releaseBuild` | `zig build -Doptimize=ReleaseSmall -Dcpu=baseline`     | Build a portable release candidate.                |
| `smoke`        | `./zig-out/bin/mere describe`                          | Exercise the built CLI's machine-readable surface. |
| `reviewPacket` | none                                                   | Write a change's patch for a read-only reviewer.   |

Each result retains exact argv, source path, exit code, bounded stdout/stderr,
truncation state, duration, success state, and, for build methods, the expected
binary path. `releaseBuild` additionally records `baseline: true`. Captured
output is capped at 1 MiB; a capped capture keeps its start and its end, since a
build prints its failures and summary last.

`smoke` keeps only what the built CLI wrote to stderr. The Mere shell reports
building or refreshing its profile there before the command starts, and those
lines are left out, so `mere-change` can require an empty stderr whichever Mere
release the shell uses.

`test` also records what the output says about the run:

- `failures`: each test the Zig build runner reported as not passing, as
  `{ test, reason }`, where the reason is `failed`, `leaked N allocations`,
  `timed out after ...` and so on. Read this rather than the raw stderr. When a
  test fails, Zig prints everything the test binary wrote to stderr so far,
  including messages that passing tests print on purpose while exercising
  failure paths (for example `dinitctl restart failed for 'worker'`).
- `errors`: other top-level error lines, such as compile errors or a failed
  check step.
- `failedSteps`: the build steps Zig's summary marks as failed, such as
  `run exe error_drops` or `compile test debug native`. This names a failed step
  even when the step's own message does not start with `error:`. Steps that
  failed only because one they depend on did are left out.
- `buildSummary`: the `Build Summary:` line.
- `rerun` and `flakyTests`: when tests failed, the suite is run once more. The
  rerun's exit code, failures and summary are recorded, and tests that failed
  and then passed are listed in `flakyTests`. The rerun does not change
  `success` or `exitCode`, which stay those of the first run, so a flaky test
  still fails validation.

Results use distinct stable resource specs and matching instance identities:
`fmt-result`, `build-result`, `test-result`, `test-only-result`,
`test-red-result`, `baseline-build-result`, and `smoke-result`. Composed
workflows should retrieve them by `specName` and read the payload under
`.attributes`; they must not infer result type from invocation order.

## Test first

`testOnly` and `testRed` run only the tests named in `tests`, which takes a
couple of seconds after an edit where the full suite takes most of a minute.
They need a Mere source whose `build.zig` has the `test-filter` option.

```sh
swamp model method run mere-pm-validation testRed \
  --input sourcePath=/path/to/mere-worktree \
  --input 'tests=["harden names the entry it could not open"]'
# make the change, then
swamp model method run mere-pm-validation testOnly \
  --input sourcePath=/path/to/mere-worktree \
  --input 'tests=["harden names the entry it could not open"]'
```

A name is the exact text of `test "..."`. Zig runs a filter that matches nothing
and reports success, so both methods refuse a name no test in `src` has, and
`testOnly` fails when fewer tests ran than the names match, as happens when a
file is missing from `src/all_tests.zig`, or when one was skipped. Neither runs
a second time.

`testRed` writes `test-red-result`. Its `success` means the tests are red: every
named test failed (`redKind: failure`), or the tests did not compile
(`redKind: compile`), which is weaker, since a mistake in the test looks the
same as a function that does not exist yet. Read `errors` or `failures` to see
that they fail for the reason you expect. `notRed` names the tests that did not
fail, and `exitCode` stays Zig's. `headCommit` and `sourceSha256`, a digest of
the build files, `src` and `test`, say which source was red. They show that a
red was recorded, not that the test was written before the change.

`testOnly` writes `test-only-result`. It does not replace `test`, which runs
everything.

## Review packets

A read-only reviewer can read and search files but cannot run `git diff`, and a
large change does not fit in a prompt: the prompt reaches the agent as one
command-line argument, which Linux caps at 128 KiB. `reviewPacket` runs no
command. It writes a patch it is given to `.git/mere-review.patch` in the
candidate, outside the working tree, so the patch cannot be staged or delivered
and goes when the candidate does. It records a `review-packet` resource with the
patch's path and size, the files it changes, and `outOfScope`: changed files
that a delivery of `allowedPaths` would leave behind. An allowed path covers
itself and everything below it.

```sh
swamp model method run mere-pm-validation reviewPacket \
  --input sourcePath=/path/to/mere-worktree \
  --input baseSha=<full base commit> \
  --input patch="$(git -C /path/to/mere-worktree diff <full base commit>)" \
  --input 'files=["src/main.zig"]' \
  --input 'allowedPaths=["src/main.zig"]'
```

`@jeremy/mere-change` takes the patch from `@swamp/git`'s `worktree_diff`, which
compares the base with the working tree and includes untracked files, and names
the packet's patch path, size and out-of-scope files in the reviewer's prompt.

## Suggested release validation

```sh
swamp model method run mere-pm-validation fmtCheck \
  --input sourcePath=/path/to/mere-worktree
swamp model method run mere-pm-validation test \
  --input sourcePath=/path/to/mere-worktree
swamp model method run mere-pm-validation releaseBuild \
  --input sourcePath=/path/to/mere-worktree
swamp model method run mere-pm-validation smoke \
  --input sourcePath=/path/to/mere-worktree
```

A successful `releaseBuild` proves the candidate was compiled through the
portable baseline path; it does not publish an artifact or create a release.

## Mere delivery workflows

This package distributes a three-step delivery path:

1. `@jeremy/mere-change-prepare` clones `main`, creates a fresh branch at the
   supplied immutable `baseSha`, and stops. Implement the agreed scoped change
   in that isolated candidate.
2. `@jeremy/mere-change` accepts that candidate, runs this model's format check,
   full test, portable baseline build, and `describe` smoke profile, writes the
   whole change as a review packet with its SHA-256, then runs an independent
   read-only adversarial review of it through `mere-adversarial-reviewer`. It
   pushes nothing. Read the review, fix what it finds and run it again until the
   findings are dealt with. Set `changeKind: version-release` only for a
   version-release change that is intentionally exempt from review.
3. `@jeremy/mere-change-deliver` takes the id of the `@jeremy/mere-change` run
   that checked the candidate. It confirms that run's checks and review passed
   for this candidate and base, that the candidate's patch against the base
   still has the SHA-256 that run reviewed, and only then stages `allowedPaths`,
   pushes a non-force branch, and creates and verifies a same-repository pull
   request. It rebuilds and reviews nothing; a candidate changed after its check
   needs a new check run.

The check run's id is the suffix of its model names, such as `mere-pm-<run id>`,
and the id `swamp workflow run --json` reports.

`@jeremy/mere-change` checks the title and rationale against the general commit
message standard before it formats, tests, builds or reviews anything, so a
message that breaks the standard fails in seconds. `@jeremy/mere-delivery` holds
the standard: see its `COMMIT_MESSAGES.md`, or call its `describeStandards`
method.

Before running `@jeremy/mere-change`, ensure the workspace has the dedicated
reviewer behavior. If it does not exist, create it with `@mgreten/cli-agent` and
configure an installed, authenticated provider:

```sh
swamp behavior create @mgreten/cli-agent mere-adversarial-reviewer \
  --global-arg defaultProvider=claude \
  --global-arg defaultModel=opus \
  --global-arg defaultToolProfile=readonly \
  --global-arg sandboxMode=auto \
  --global-arg sandboxRequired=true \
  --global-arg sandboxNetwork=deny
```

If the behavior already exists, edit it instead of creating a second instance.
Use the same read-only tool profile and sandbox settings. For example:

```sh
swamp behavior edit mere-adversarial-reviewer
```

Use a provider and model available in the execution environment. The workflow
never accepts an arbitrary reviewer binding, so callers cannot replace the
read-only reviewer with an actor model through workflow inputs. The reviewer
returns structured JSON and the check run fails unless its verdict is `pass`; a
P2 or P3 finding still passes, which is why the check run stops for its findings
to be read before delivery.

The split puts that reading between the review and the push: a finding is fixed
in the candidate, not by amending an open pull request. Delivery stays bound to
its evidence through the patch digest rather than by running in the same
workflow. `@jeremy/mere-change-prepare` and `@jeremy/mere-change` have no
commit, push, pull-request, or credential-bearing binding.

No workflow carries credentials or local validation model instances.
`@jeremy/mere-change` does require the workspace's dedicated
`mere-adversarial-reviewer` behavior, which must be configured as a read-only
`@mgreten/cli-agent` instance. Each workflow creates a disposable
`@jeremy/mere-pm-dev` validation model as needed. A workspace supplies only
`prModel` to the delivery workflow: a vault-backed `@jeremy/github-pr` model
bound to `jhuntwork/mere`.

The delivery workflow derives the pull-request body from the commit message and
requires an exact match, including an empty body. Put any review rationale in
the commit body; do not pass a separate PR description. Set `issueAction` to
`fixes` when the commit body contains `Fixes #N` and the pull request should
close the supplied issue; the default `reference` action never closes an issue.

The pull request is where the maintainer reviews. The delivery workflow does not
merge, release, administer the repository, or edit a pull request. It is
deliberately for a new branch from `main`; a follow-up to an already-open pull
request remains a separate continuation task until that repeated need earns a
second workflow.
