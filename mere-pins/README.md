# @jeremy/mere-pins

Keeps track of which Mere release swamp behaviors use, and approves a new
release for **tracking** behaviors only after a canary recipe validates and
builds with it.

Behaviors that download Mere (`@jeremy/mere-shell`, `@jeremy/mere-dev`) pin a
`mereVersion`. Pins fall into two policies:

- **Tracking**: must run the release users get, such as recipe validation and
  smoke testing. Their definitions read the approved release from this
  behavior's data, so approving a release moves them all at once:

  ```yaml
  globalArguments:
    mereVersion: ${{ data.latest("mere-pins", "approved").attributes.version }}
    mereSHA256: ${{ data.latest("mere-pins", "approved").attributes.sha256.x86_64 }}
  ```

  (`@jeremy/mere-dev` has no `mereSHA256`; it checks the release's SHA256SUMS.)
- **Tool**: may lag, such as development shells. Bump their `mereVersion` by
  hand (`swamp behavior edit <name>`) when a fix in a newer release matters.

## Setup

```bash
swamp behavior create @jeremy/mere-pins mere-pins \
  --global-arg canaryCheckout=/home/user/merelinux \
  --global-arg 'behaviors:json=["merelinux-recipe-validation","merelinux-recipe-smoke","mere-shell-pm"]'
swamp behavior run mere-pins bump      # approve the latest release first
```

Then point the tracking definitions at the approved release as shown above. A
tracking definition cannot run until a release has been approved.

## Methods

- `check`: writes `report` with the latest release, the approved one, whether
  the approved one is behind, and the Mere version each behavior in `behaviors`
  last ran with. Changes nothing; cheap enough to run on a schedule.
- `bump [version]`: approves `version` (default: the latest release). It reads
  the release's SHA256SUMS, makes a detached worktree of the canary checkout's
  `origin/main` beside it, and runs `validate` then `build` of `canaryRecipe` on
  `validationBehavior` with `mereVersion` set to the candidate for those calls
  only. Only if both succeed does it write `approved` with the version and the
  digest of each architecture's binary. The worktree is removed either way.

## Example report

`swamp behavior run mere-pins check --json` writes a `report` like this:

```json
{
  "latest": "0.27.0",
  "approved": "0.27.0",
  "behind": false,
  "behaviors": [
    { "name": "merelinux-recipe-validation", "lastUsed": "0.27.0" },
    { "name": "mere-shell-pm", "lastUsed": "0.23.2" }
  ],
  "checkedAt": "2026-12-09T14:11:41.261Z"
}
```

Here the tracking behavior already runs the approved release, and the
development shell `mere-shell-pm`, a tool pin, still runs 0.23.2.

## Global arguments

| Name                 | Default                       | Meaning                                          |
| -------------------- | ----------------------------- | ------------------------------------------------ |
| `canaryCheckout`     | (required)                    | A merelinux git checkout with an `origin` remote |
| `canaryRecipe`       | `core/autoconf`               | Recipe the canary validates and builds           |
| `validationBehavior` | `merelinux-recipe-validation` | `@jeremy/mere-dev` behavior that runs the canary |
| `behaviors`          | `[]`                          | Behaviors `check` reports on                     |
| `repository`         | `jhuntwork/mere`              | GitHub repository that publishes Mere releases   |
