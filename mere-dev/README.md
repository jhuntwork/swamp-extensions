# @jeremy/mere-dev

Everything for working on MereLinux recipes. One extension, three behaviors:

| Behavior                   | What it does                                                                                                                                                                                                 |
| -------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `@jeremy/mere-dev`         | Runs `mere dev` on a recipe: `validate`, `build`, `importOutputs`, `hash`, and the signing-key and build-log helpers. Downloads and checksums `mere` itself.                                                 |
| `@jeremy/mere-dev/recipes` | Reads the recipe tree: `scan`, `read`, and the edits a version bump needs (`setVersion`, `bumpRelease`, `workspace`, `cleanWorktree`, `dependents`, `recordReviewNotes`, `summarize`). It never runs `mere`. |
| `@jeremy/mere-dev/source`  | Looks up the newest upstream version of each recipe (GitHub tags and releases, then Anitya), and downloads and hashes sources for a bump.                                                                    |

`recipe-scan` reports upstream drift. `recipe-bump`, `recipe-rebuild`, and
`merelinux-change` hand implementation-ready changes to `@jeremy/mere-delivery`.
`recipe-candidate-smoke` tests a signed release candidate without delivering it.

The delivery workflows prefer a recipe's installed-package QEMU smoke
declaration. `@jeremy/mere-shell` is the fallback for recipes without a
declaration. `mere dev build` manages its own namespace, so building inside
`mere shell` would nest namespaces and conflict; that is why the build commands
here run `mere` directly.

## Failure behavior

`validate`, `build`, and `importOutputs` record their result and then **fail the
method** when `mere` fails, so a workflow step stops at the first problem and no
separate assert step is needed. The record is kept either way. `build` also
fails when it succeeds but exports no packages, and it clears earlier exports of
the same recipe first so a stale export cannot pass for this one.

A failed build records `failingPhase` and `errorLine` (mere's first error), the
last 60 lines of output, and the build log as a file.

## Methods

### build

Build a recipe from a checkout or per-run worktree. `recipe` is
`<category>/<name>` and `checkoutPath` is the absolute path of the tree that
holds `recipes/<category>/<name>/recipe.kdl`.

```sh
swamp model method run mere-dev build \
  --input recipe=core/dinit \
  --input checkoutPath=/home/user/work/merelinux
```

The `build-result` record holds the package archives (file name, package,
content id, sha256, size), the exported directory's arch suffix (`x86_64`,
`any`, or `unknown` for a recipe with no `archs` line), the duration, and on
failure the failing phase and error line. `noCache` (default true) passes
`--no-cache`, as CI does.

### validate and importOutputs

`validate` runs `mere dev validate` against a recipe without building it (same
`recipe` and `checkoutPath` arguments as `build`). `importOutputs` explicitly
signs and imports archives from this workflow's dedicated root into a named
development repository. Without `archives` it imports every archive in the
root's outputs, which accumulate across builds; pass `archives` to import only
what one build produced. Together with `@jeremy/mere-shell` pointed at the same
root, they support the Mere recipe contribution path without installing anything
into the host profile.

```sh
swamp model method run mere-dev validate \
  --input recipe=extra/fd --input checkoutPath=/home/user/work/merelinux
swamp model method run mere-dev importOutputs --input repository=local
```

An empty `repository` with a `runId` and `archives` imports into a repository
made for that run (`run-` and the first two groups of the run id). It starts
empty, so a candidate repository never holds another build's packages.
`discardBuild` removes what one build left in the root; see
[State and cleanup](#state-and-cleanup).

### hash

`hash` returns the canonical BLAKE3 digest separately from the source path. It
accepts either the normal `digest  path` output or digest-only output from
`mere dev hash`.

```sh
swamp model method run mere-dev hash \
  --arg source="https://github.com/davmac314/dinit/releases/download/v0.22.1/dinit-0.22.1.tar.xz"
```

### keyStatus and generateSigningKey

`keyStatus` checks the standard development signing-key path
(`~/.mere/keys/mere.key`) without reading or exposing key material. `build`
performs this same preflight before starting a costly recipe build. If absent,
it returns the path and the exact `mere dev key generate` remediation instead of
misreporting a package-cache filesystem failure.

`generateSigningKey` is deliberately separate and explicit: it creates an
Ed25519 private key at that standard path only when it is absent. Use it only
after approving creation of local signing material.

```sh
swamp model method run mere-dev keyStatus
swamp model method run mere-dev generateSigningKey
```

### devLog

Read the most recent build log from the dev workspace. Useful after a failed
build.

```sh
swamp model method run mere-dev devLog --arg recipe="dinit" --arg tail=50
```

`mereBinaryPath` is useful when the exact Mere version is a local build that has
not been released yet:

```sh
swamp model create @jeremy/mere-dev mere-local \
  --global-arg mereVersion=0.18.6 \
  --global-arg mereBinaryPath=/path/to/mere \
  --global-arg mereRoot=/tmp/mere-dev-root
```

## Global arguments

| Argument         | Default    | Description                                                                         |
| ---------------- | ---------- | ----------------------------------------------------------------------------------- |
| `mereVersion`    | `"latest"` | Mere version to use. Resolves from the GitHub releases API.                         |
| `mereBinaryPath` | `""`       | Optional existing Mere binary; when set, skips download and runs that exact binary. |
| `mereRoot`       | auto       | Dedicated root path. Defaults to `$SWAMP_REPO_DIR/.swamp/mere-dev/root`.            |

## Scanning for updates

`recipe-scan` parses every recipe and looks up each one's newest upstream
version. It needs no token and changes nothing, so it can run on a schedule.

```sh
swamp model create @jeremy/mere-dev/recipes merelinux
swamp model create @jeremy/mere-dev/source merelinux-upstream
swamp workflow run @jeremy/mere-dev/recipe-scan
swamp report get @jeremy/mere-dev/upstream-drift \
  --workflow @jeremy/mere-dev/recipe-scan --markdown
```

### Finding security fixes in pending bumps

`scanAdvisories` on the `source` behavior reads the `upstream` data that
`scanLatest` wrote and, for each recipe with a newer version, lists the
advisories the bump fixes: those that affect the current version but not the
target. It queries [OSV](https://osv.dev) (by default the Alpine and Debian
data, by package name and version) and each GitHub repository's published
advisories, and writes one `advisory` resource per recipe.

```sh
swamp model method run merelinux-upstream scanLatest
swamp model method run merelinux-upstream scanAdvisories
```

Each record has one of three states:

- `fixed`: advisories the bump resolves, with CVE or GHSA IDs, severity when a
  source gives one, and the fixed-in version for GitHub advisories.
- `none-known`: a source tracks the package and no advisory affects the current
  version.
- `no-data`: no source covers the package. This says nothing about whether the
  bump matters for security; read the release notes.

Both OSV ecosystems and GitHub lag upstream by days, so `none-known` means no
known advisory, not none. Recipes whose package has a different name in the
ecosystem (Debian ships `lua` as `lua5.4`) can be mapped with `nameAliases`.
Debian is queried as `<version>-1`, because it orders `1.2` before `1.2-1` and
usually fixes a CVE by uploading `1.2-1`. A source that fails, or returns more
results than the page cap (20 OSV pages, 10 GitHub pages of 100), is noted on
the recipe and does not fail the scan; its partial results are discarded.

The scan also reads each recipe's scan data (`recipeBinding`, default
`merelinux`) to put the advisories in context:

- `alreadyPatched` lists advisories the bump fixes that the recipe already
  patches. A CVE ID in a source file name counts, as in
  `CVE-2024-58251-netstat-sanitize.patch`. They are removed from `advisories`,
  and a recipe left with none becomes `none-known`. A patch whose name carries
  no CVE ID is not recognized.
- `embedded` is true when the recipe builds only `-dev` packages, as expat and
  libevent do. Its consumers link it at their own build time, so a fix reaches
  users only when those recipes are rebuilt, and `dependents` names them. A bump
  of such a recipe protects no one by itself.

The scan can also read upstream's release notes, for fixes OSV has not indexed
yet. A security release is often announced in the project's own notes days
before any database lists it, as git 2.53.1 was:

- For a recipe with a GitHub repository, the bodies of the GitHub releases
  between the current and target versions are read. This needs no extra
  download.
- For the recipes named in `deepNotes`, the source tarball at the target version
  is downloaded (at most `maxTarballMiB`, default 100) and its notes files are
  read: top-level `NEWS`, `CHANGES`, `ChangeLog`, `RELEASE-NOTES` and similar,
  `doc/` and `docs/` copies, and per-version files such as
  `Documentation/RelNotes/2.53.1.adoc`. Notes in bundled third-party directories
  are ignored. Only named regular files are extracted, and a link is never read.

Notes are scoped to the versions after the current one up to the target. A
cumulative file is split at its version headings; a file whose headings cannot
be recognized is skipped and reported, not guessed. An ID counts when it leads a
list entry or sits in a paragraph that announces a fix, so "In response to
CVE-2019-1348, ..." does not make that CVE a fix in this release. A later
release's notes often repeat an earlier fix ("merges up the fix that appears in
v2.53.1 to address CVE-..."), so the notes at and below the current version are
read too, the newest few per-version files and GitHub releases, and an ID they
announce is dropped as already fixed. IDs found this way have `source` `notes`
and `fixedIn` set to the version of the notes. The match is by wording, so a
release that names a fix without a CVE or GHSA ID is not found.

An ID that only the notes name is checked against NVD once it is looked up. NVD
lists each CVE against a product and the version ranges it affects, so:

- `otherProducts` lists IDs NVD files under another product, which is how a
  project that bundles a library names the library's CVEs (nmap's changelog
  names six libssh2 CVEs, which matter for the `libssh2` recipe, not nmap).
- `notAffected` lists IDs whose affected ranges, as NVD gives them, do not
  include the current version.

Both are left out of `advisories`. Only IDs found in notes alone are checked
this way. An ID from OSV or GitHub is already tied to a package and version, and
one NVD has no usable data on stays listed. `tracked` records whether OSV knows
the package at all, which is what makes an empty result `none-known` and not
`no-data`.

Other matters of scope: a recipe removed from the tree keeps its last record, so
records scanned at an earlier commit than the latest scan are ignored. A source
URL that is `http://` is fetched as `https://` for its notes, and fails with a
note if the host has none. A URL with a series or tag in its path, such as
`/2.42/` or `R_2_7_5`, often does not exist at the target version, and the note
says so.

Every CVE ID is then looked up in NVD for its CVSS score, severity and
publication date, and in CISA's catalog for `knownExploited`. NVD allows five
requests per 30 seconds without a key, so lookups are paced at one every 6.5
seconds and limited to `nvdMaxLookups` (default 40) per scan, interleaved across
recipes. Set `nvdApiKey` on the behavior for a faster pace. A severity that OSV
or GitHub already gave is kept. Set `enrich: false` to skip the lookups.
Requests go only to NVD, CISA, GitHub and OSV, never anywhere else. `recipes`
limits a scan to the named recipes.

## Testing a signed candidate in QEMU

Run `recipe-candidate-smoke` on a trusted local Mere Linux checkout with a
`smoke.json` beside the selected recipe. The workflow requires Linux x86_64, a
verified static Mere binary, and the checkout's
[QEMU smoke-test tools](https://github.com/jhuntwork/merelinux/blob/main/test/qemu/README.md#recipe-local-installed-package-smoke-tests).

```sh
swamp workflow run @jeremy/mere-dev/recipe-candidate-smoke \
  --input checkoutPath=/absolute/path/to/merelinux \
  --input recipe=extra/htop \
  --input mereBinaryPath=/absolute/path/to/static/mere
```

By default, the host resolves the exact candidate with Mere against the public
repository, then saves the verified signed metadata and only the downloaded
runtime dependency archives. A recipe whose packages need each other, such as
`dbus` and `libdbus`, is smoked with all of its packages in the candidate
repository. Package identity comes from the signed repository metadata, each
archive is pinned by its recorded SHA-256, and the run fails if the resolution
uses a package of the build that is not the candidate's. The public dependency
snapshot never contains a candidate archive. The temporary resolution store is
removed before QEMU boots. The guest has no network access. To replay a
snapshot, set `dependenciesPath` to its directory (`repo.db`, `repo.db.sig`, and
the archives in `packages/`). The `buildTimeoutMinutes` input defaults to 15
(maximum 60).

The workflow checks the declaration, validates and builds in a private Mere
root, and imports every package the recipe built using a disposable development
key. It retains the signed repository and build logs, then removes the private
signing home and build root before booting QEMU. The checkout's runner checks
the installed store object and exact archive SHA-256 before running the test.
`signed-candidate` and `candidate-smoke` records point to the archive, serial
log, resolved profile, and (when prepared automatically) the dependency snapshot
and its checksums. Local evidence lives under `.swamp/mere-dev/candidate-smoke/`
and is not removed when the records expire.

This workflow does not use the host's Mere signing key, publish packages, or
open a pull request. It uses the shared Mere command runner with fixed argv, a
cleared environment, and `setsid` at `/usr/bin/setsid` or `/bin/setsid` on the
host (util-linux or BusyBox). Cancellation and timeouts stop the command's
process group before cleanup. This is not a sandbox for untrusted PR code, and
abruptly killing Swamp itself can leave temporary directories. Use it on
maintainer-selected checkouts.

## Attesting recipe development before delivery

`recipe-candidate-validation` validates and builds one recipe against a clean,
committed Mere Linux checkout. It runs the installed QEMU test if the recipe has
`smoke.json`; otherwise it records `not-required`, which the verifier accepts
only when its independent policy permits. Mere runs the recipe's own build
phases; this workflow does not yet emit separate named recipe-check results. Use
it with a verification policy that requires no additional named checks.

```sh
swamp workflow run @jeremy/mere-dev/recipe-candidate-validation \
  --input checkoutPath=/absolute/path/to/merelinux \
  --input recipe=extra/htop \
  --input mereBinaryPath=/absolute/path/to/static/mere \
  --input signerBinding=recipe-attestation-signer
```

Use a trusted local checkout under exclusive control for the duration of the
run. The initial and final source checks reject changed, untracked, and ignored
files. This is not a sandbox for untrusted recipes or a defense against a
compromised checkout or signing host. The normal Mere development key is used
for package outputs; configure a separate `@dataverket/cosign/signer` binding
with a maintainer-controlled attestation key (via a vault or key provider).
Install that signer extension separately. For offline pinned-key verification,
configure the signer with `tlog=false`.

The last step signs a statement derived from this run's successful validation,
build and optional smoke records. `lifecycle-statement` points to the statement
and detached bundle paths; only a successful sign step completes the proof. The
workflow never pushes evidence, opens PRs, or publishes packages. The verifier
and the required inputs are described in
[Mere Linux's attestation format](https://github.com/jhuntwork/merelinux/blob/main/docs/recipe-development-attestations.md).
The source, archive and signature are distinct: only the attestation key is a
verifier trust root.

The workflow fingerprint is `lifecycle-workflow-sha256.txt`. It hashes a sorted
`sha256sum` manifest of the workflow YAML, the extension manifest, `mod.ts`,
`candidate_smoke.ts`, `lifecycle_evidence.ts`, and the non-test TypeScript files
in `lib/`. The contract test checks that the file matches. Run-local build
artifacts and logs live under `.swamp/mere-dev/lifecycle/`.

## Bumping and rebuilding

`recipe-bump` picks the target version (the newest in the recipe's current
series unless you pass `version`), downloads and hashes the new sources, edits
the recipe in a per-run worktree, validates, builds, imports the outputs into a
repository made for the run, tests the installed candidate, removes the build's
state from the Mere root, pauses for review notes, then hands the change to
`@jeremy/mere-delivery/deliver-change` and removes the worktree. Create a
`@jeremy/mere-dev` binding (`merelinux-recipe-validation`) and a
`@jeremy/github-pr` binding (`merelinux-pr`).

`recipe-bump` and `merelinux-change` call `recipe-installed-smoke` with the
build record from the current run. If `smoke.json` is present, QEMU tests the
imported archive matching that build's SHA-256, without rebuilding it. The QEMU
check requires Linux x86_64 and a static Mere binary; use
`smokeDependenciesPath` to replay a saved snapshot instead of resolving against
the current public repository. A missing dependency or invalid declaration fails
the check rather than falling back to another test.

Without `smoke.json`, supply the legacy package list and exact argv and bind
`@jeremy/mere-shell` to the same Mere root and version. The package list must
include an output of the current build. `recipe-bump` preflights this coverage
immediately after editing the worktree, before validation or the expensive
build; it rejects an empty command, commands such as `true` or `echo`, and
package lists that contain none of the recipe's declared outputs. `recipe-bump`
calls that list `smokePackages`; `merelinux-change` calls it `packages`. Both
use `smokeArgv`. For example, a smoke test of a development package can check
its pkg-config metadata:

```sh
swamp workflow run @jeremy/mere-dev/recipe-bump \
  --input recipe=core/inih \
  --input 'smokePackages:json=["inih-dev","pkgconf"]' \
  --input 'smokeArgv:json=["pkg-config","--modversion","inih"]'
```

After the smoke test, `recipe-bump` suspends at `approve-review-notes`. Whoever
is driving the run reads the upstream changelog in the source archive (under
`.swamp/mere/downloads`, named by the `blake3After` of the recorded change) and
runs `recordReviewNotes` with the file's path in the archive and the entries a
reviewer needs. Each entry is a quote with the release it comes from. The method
extracts the file from the archive the build used and refuses an entry that is
not in it, comparing with whitespace collapsed and nothing else, so a reworded
entry fails. It also refuses an entry with an `@mention`, a `#number` or a code
fence, which would notify a stranger or link an unrelated issue. `summarize`
puts the entries, grouped by release, into the commit body followed by the
release link, and records the same text as upstream `maintainerContext`. Approve
the step and resume the run. `--input reviewNotes=false` skips the pause for an
unattended run, and the commit body is then only the upstream release link.

`recipe-rebuild` increments a recipe's release number and rebuilds it; you must
give a `reason`, which becomes the problem field in the structured pull-request
context. The workflow supplies the rebuild rationale separately.

## State and cleanup

A workflow run leaves state in three places, and each has an owner and an end:

| State                                                                                               | Made by                      | Removed                                                                                                                                        |
| --------------------------------------------------------------------------------------------------- | ---------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------- |
| Run repository `dev/repo/run-*`, the build's export in `dev/outputs`, its workspaces in `dev/build` | `importOutputs`, `build`     | `discardBuild`, as soon as the build's packages are tested, pass or fail. A failed build is not reached, so its workspace stays for diagnosis. |
| Per-run worktree `.swamp/mere/worktrees/bump-*` and its local branch                                | `recipe-bump`                | The `cleanup` job, once the pull request exists. The pushed branch is not affected.                                                            |
| Smoke and lifecycle evidence under `.swamp/mere-dev/`, cached sources in `.swamp/mere/downloads`    | the smoke and bump workflows | `recipe-gc`, by age.                                                                                                                           |

State a run did not remove, because it failed or was cancelled, is removed by
`recipe-gc`. It reports by default and removes only with `apply`:

```sh
swamp workflow run @jeremy/mere-dev/recipe-gc
swamp workflow run @jeremy/mere-dev/recipe-gc --input apply=true
```

It lists build workspaces, exports and run repositories in the Mere root and
smoke and lifecycle run directories older than `olderThanDays` (7), worktrees
older than `worktreesOlderThanDays` (14) that are registered and have no
uncommitted changes, and cached sources older than `downloadsOlderThanDays`
(30). It never removes a worktree's branch, a repository not named `run-...`,
the store's referenced objects, the cache, profiles, keys or configuration.
`cleanStore=true` also runs `mere store clean`, which removes store objects no
profile or pin references; it reports only until `apply` is set. Each Mere root
is cleaned through its own `@jeremy/mere-dev` binding, so run the `gc` method on
every binding that has its own `mereRoot`.

Run builds of the same recipe one at a time: `build` and `discardBuild` work on
the recipe's export directory in the shared root.

## Packaged `merelinux-change` workflow

The package includes the canonical end-to-end workflow for publishable changes
to `github.com/jhuntwork/merelinux`. It prepares a fresh branch from an explicit
main commit, suspends for scoped implementation, and then requires this complete
recipe contribution path before review delivery:

1. validate the selected `recipe.kdl`;
2. build it in Mere's isolated build environment;
3. import the built outputs into a named local repository;
4. install an explicit package set into an isolated `@jeremy/mere-shell`
   profile;
5. run an exact argv smoke check without shell interpretation;
6. commit only approved paths, push without force, and create and read back a
   pull request.

The workflow intentionally packages no model instances, repository credentials,
or vault values. Before running it, create:

- an `@jeremy/mere-dev` binding (default name `merelinux-recipe-validation`);
- an `@jeremy/mere-shell` binding (default name `merelinux-recipe-smoke`) using
  the same `mereRoot` and Mere version; pin both bindings when reproducibility
  is required, while `latest` resolves from the same hosted GitHub release
  source;
- an `@jeremy/github-pr` binding (default name `merelinux-pr`) scoped to
  `jhuntwork/merelinux` and the operator's vault credential.

The `issue` input associates the pull request with an issue. The optional
`issueAction` input defaults to `reference`, which adds or preserves a
non-closing reference. Set it to `fixes` only when the pull request should
contain `Fixes #N` and close that issue. An issue number alone never closes an
issue.

## How it works

1. Downloads the mere binary (cached by version)
2. Initializes a dedicated root with store, config, and repository public keys
3. Preflights the user-owned development signing key at `~/.mere/keys/mere.key`
   when signing is required
4. Validates/builds recipes and can import the resulting archives into an
   isolated local repository
5. Captures stdout/stderr and returns structured results

The build root is isolated, but Mere's development signing key is intentionally
user-owned rather than silently generated by a build.
