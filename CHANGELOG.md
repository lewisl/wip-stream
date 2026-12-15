# Changelog

## 0.2.10

- **Initialize Repository** now lets you publish a new local project to an
  empty remote. After your first local commit, choose **Publish this machine’s
  work**. WipStream publishes all ordinary branches, configures upstream
  tracking, and sets the local remote HEAD. No manual first push is needed.
- A remote that already contains branches still needs a valid default branch.
  WipStream checks for concurrent changes before publishing.

## 0.2.8

Improve startup of wip-stream when initializing in an existing local clone of its existing remote:

- At initialization provide choices for:
  - Treat the remote as authoritative:  save the local version in a new clone (optional) and retrieve the remote
  - Commit the local clone and publish it to the remote if fast forward can be successful
  - Resolve differences locally and then save to remote: the initialization stops. User must manually reconcile differences; then come back and run initialization again.
  - Cancel the intialization.
- Document exact git commands that will correctly update the remote when not using the wip-stream VS Code extension and the commands for resuming work by "pulling" the remote to work locally when not using the tip-stream VS Code extension. These are in the readme.

## 0.2.7

- Document the Git command sequence for occasional work outside VS Code,
  including remote updates, optional branch creation, and committed, pushed
  checkpoints before switching computers.
- Include the guide in the README displayed in VS Code's Extensions pane.

## 0.2.5

- Moved visible VS Code command handlers and registration into a focused source
  file, replacing deeply nested registration lambdas with named functions.
- Kept shared command execution, cancellation, reporting, and repository helpers
  centralized while making command-specific behavior easier to trace and debug.
- Hardened cancellable Git network execution and removed an unused runtime
  dependency while expanding process and repository-safety coverage.

## 0.2.3

- Simplified clone initialization to use the selected `wipstream.remote` as the
  durable initialized/uninitialized marker.
- Removed repository-version guards and the retired version 1 compatibility
  refusal from the runtime and tests.
- Renamed the version-specific VS Code context to the stable
  `wipstream.initialized` context.

## 0.2.2

- Removed the version 1 workflow, migration implementation, compatibility
  commands, and their retired test fixtures after the known repositories were
  migrated successfully.
- Retained read-only detection of version 1 configuration with an actionable
  refusal directing an overlooked clone through version 0.2.1.

## 0.2.1

- Allow a safely stale version 1 clone to adopt a remote already migrated by
  another clone, including a remote main advance made afterward. Adoption is
  local-only for the legacy branch conversion and still refuses unless every
  legacy tip is contained remotely.

## 0.2.0

- Generalized WipStream from a fixed main/feature/WIP stream to every ordinary
  Git branch while keeping Initialize, Get, and Commit and Save as the normal
  three-command workflow.
- Added transactional multi-branch synchronization, exact remote leases,
  operation receipts, recovery refs, parent-aware lifecycle commands, guided
  merge conflict recovery, and exact-state Undo.
- Added previewed, undoable version 1 migration that preserves every checkpoint
  commit and refuses partial, divergent, or unproven legacy state.
- Enforced exactly one Git worktree while continuing to support separate clones
  on multiple computers.

## 0.1.8

- Added keyboard shortcuts for every WipStream command: use the `Ctrl+W` chord followed by `I`, `G`, `S`, `F`, or `M`.

## 0.1.7

- Save to Remote and To Feature now support intentionally condensed local WIP history. WipStream asks before replacing the remote WIP checkpoints and refuses that replacement if another machine has changed the stream since the last successful handoff.
- Removed the personal Makadoo remote-acceptance test. The published repository now uses only self-contained disposable fixtures.

## 0.1.6

- Initialize Stream now safely gets current from the remote and starts the first editing session automatically.
- Its complete Output record explains that later editing sessions must begin with Get Current from Remote.

## 0.1.5

- Renamed the Command Palette titles to **Save to Remote** and **Get Current from Remote**; command IDs remain unchanged.

## 0.1.4

- Resume now synchronizes a clone after another machine completes its feature, leaving the clone on current `main` and removing completed temporary branches.
- Improved the isolated two-computer live test to verify that final synchronization.

## 0.1.0

- Initial local-VSIX release of WipStream.
- Added explicit `init`, `resume`, `saveup`, `tofeature`, and `tomain` commands.
