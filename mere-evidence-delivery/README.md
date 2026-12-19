# @jeremy/mere-evidence-delivery

Deliver reviewed Mere Linux recipe changes with signed pre-merge evidence. This
extension composes the approved `@jeremy/mere-dev` lifecycle workflow without
changing its fingerprint. It does not publish packages or change GitHub checks.

## Open a maintainer PR

Use a trusted, reviewed worktree on the intended branch. Its pending changes
must be within `allowedPaths`; the list must include the selected recipe and
must not include another recipe. The commit subject and rationale are used for
both the local commit and pull request. A new recipe directory is checked file
by file, so list each of its files in `allowedPaths`.

```sh
swamp workflow run @jeremy/mere-evidence-delivery/recipe-attested-delivery \
  --input checkoutPath=/absolute/worktree --input branch=bump-patch \
  --input baseSha="$base" --input recipe=core/patch \
  --input 'allowedPaths:json=["recipes/core/patch/recipe.kdl"]' \
  --input 'title=patch: upgrade to the new release' \
  --input mereBinaryPath=/absolute/mere --input cosignBinary=/absolute/cosign \
  --input signerBinding=merelinux-lifecycle-signer
```

The workflow commits locally if needed, runs one validation/build lifecycle,
checks the signed proof using the public key and policy from `origin/main`,
pushes the detached evidence ref, and opens the PR only after confirming the
local head and branch still match. Evidence publication is a non-force Git push
to Mere Linux. The normal PR-open checks pick up the published evidence.

The title and rationale are checked against the recipe commit message standard
first, right after the scope checks. A message that reports the work instead of
explaining why, or breaks the length and wrapping rules, fails in seconds and
not after the build. `@jeremy/mere-delivery` holds the standard: see its
`COMMIT_MESSAGES.md`, or call its `describeStandards` method.

## Carry a proposed change through review

`@jeremy/merelinux-change` is the end-to-end path for a change to
`github.com/jhuntwork/merelinux` that someone writes by hand. It clones main,
creates the branch at an explicit `baseSha`, and suspends so the change can be
made and reviewed in the clone. Approving the step hands the checkout to
`recipe-attested-delivery`, which commits the allowed paths, builds and smoke
tests that exact tree once, publishes the signed evidence, and opens the pull
request. The pull request's `recipe/lifecycle-evidence` check therefore passes
without a second build.

```sh
swamp workflow run @jeremy/merelinux-change \
  --input worktreePath=/absolute/new/empty/dir --input branch=expat-upgrade \
  --input baseSha="$base" --input recipePath=recipes/core/expat/recipe.kdl \
  --input 'allowedPaths:json=["recipes/core/expat/recipe.kdl"]' \
  --input proposal='Upgrade expat.' \
  --input 'acceptanceCriteria:json=["The recipe builds."]' \
  --input 'title=expat: upgrade to 2.11.0' \
  --input rationale='Fixes upstream advisories.' \
  --input mereBinaryPath=/absolute/mere --input cosignBinary=/absolute/cosign
```

`signerBinding` defaults to `merelinux-lifecycle-signer` and `prModel` to
`merelinux-pr`. The recipe is tested by its `smoke.json` when it has one; a
recipe without one is validated and built but has no installed-package test. The
title and rationale follow the same standard as `recipe-attested-delivery`. The
workflow packages no bindings, credentials or vault values.

## Bump a recipe

`recipe-bump` picks the target version, downloads and hashes the new sources,
edits the recipe in a per-run worktree, pauses for upstream review notes, writes
the pull request text from recorded data, and hands the edit to
`recipe-attested-delivery`. Nothing is built before that, so a bump costs one
build, in a private root, of the exact tree that is committed and tested.

```sh
swamp workflow run @jeremy/mere-evidence-delivery/recipe-bump \
  --input recipe=core/rsync --input version=3.5.2 \
  --input mereBinaryPath=/absolute/static/mere \
  --input cosignBinary=/absolute/cosign
```

It needs a `@jeremy/mere-dev/recipes` binding (`merelinux`), a
`@jeremy/mere-dev/source` binding (`merelinux-upstream`), a `@jeremy/github-pr`
binding (`merelinux-pr`) and the signer binding the delivery uses. A missing
binding fails before anything is downloaded.

The review pause comes before the build, so the recipe can still be changed for
the new version: edit it in the worktree before approving. Whatever is in the
worktree is what gets committed, built, smoke tested and signed. If the build
fails, fix the recipe in the worktree and resume the run from the `deliver` job;
the delivery commits the new state again. A recipe without a `smoke.json` is
built and validated and its evidence records that no smoke test was required, so
declare one in the same pull request to have the installed package tested.

The build runs in a private root, but its build cache is shared with every other
lifecycle run (`.swamp/mere-dev/cache`). A build that fails or is stopped keeps
the phases it completed, so resuming the run restores them and starts over at
the phase that did not finish. `buildIdleMinutes` (default 60, 0 turns it off)
stops a build whose log has not changed for that long, and `noCache=true` skips
cache reads for one run. Pass `buildTimeoutMinutes` for a recipe, such as
firefox, that needs more than an hour.

The evidence is verified against the policy on `origin/main`, which pins the
workflow fingerprint of `@jeremy/mere-dev`. After a new `@jeremy/mere-dev`
release, merge the policy approval for its fingerprint first; until then the
publish step rejects the evidence.

The worktree and its local branch are removed once the pull request exists.

## Publish or retry evidence for an open PR

Run the approved `@jeremy/mere-dev/recipe-candidate-validation` workflow on a
trusted checkout of the contributor's exact head to obtain its statement and
bundle. Contributors do not need keys. Pass those files to the publisher; this
workflow does not build or sign anything:

```sh
swamp workflow run @jeremy/mere-evidence-delivery/recipe-evidence-publish \
  --input checkoutPath=/absolute/worktree --input recipe=core/patch \
  --input statement=/absolute/statement.json --input bundle=/absolute/bundle.json \
  --input cosignBinary=/absolute/cosign --input pullRequest=123
```

The publisher verifies the proof against protected-base policy. An identical
existing evidence ref is reused; a different one is never overwritten. Once the
ref exists, the `@jeremy/github-pr` binding checks the PR head is still current
and sends `recipe-evidence-published`. Omit `pullRequest` to publish only. If a
notification fails, retry the publisher with the **same** signed files, rather
than rerunning the build. A stale head is not notified.

The pilot is x86_64 only and assumes one selected recipe and no separate named
recipe checks. Use an independently verified static Mere binary, Cosign 3,
Python 3, Git, the Mere build/QEMU prerequisites, and a dedicated
`@dataverket/cosign/signer` binding. Configure the existing Mere Linux GitHub PR
binding in `gh` mode with an account authorized to dispatch Actions, and
configure Git authentication for pushing the branch and evidence. The signer is
trusted for maintainer-reviewed local code, not untrusted PR execution. EOF
