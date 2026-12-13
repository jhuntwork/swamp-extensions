# @jeremy/mere-evidence-delivery

Deliver reviewed Mere Linux recipe changes with signed pre-merge evidence. This
extension composes the approved `@jeremy/mere-dev` lifecycle workflow without
changing its fingerprint. It does not publish packages or change GitHub checks.

## Open a maintainer PR

Use a trusted, reviewed worktree on the intended branch. Its pending changes
must be within `allowedPaths`; the list must include the selected recipe and
must not include another recipe. The commit subject and rationale are used for
both the local commit and pull request.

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

The title and rationale are checked against the recipe commit message
standard first, right after the scope checks. A message that reports the work
instead of explaining why, or breaks the length and wrapping rules, fails in
seconds and not after the build. `@jeremy/mere-delivery` holds the standard:
see its `COMMIT_MESSAGES.md`, or call its `describeStandards` method.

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
