# Ordinary command control flow

This document traces the three ordinary WipStream commands from VS Code command dispatch through repository mutation and back to the user interface. It focuses on call order, mutation boundaries, and the value returned at each layer.

For the shorter, Git-first view of these workflows, see [`git-task-structure.md`](git-task-structure.md).

The commands are:

| Command | Command ID | Workflow entry point |
| --- | --- | --- |
| Initialize Repository | `wipstream.init` | `inspectRepositorySetup()` / `executeRepositorySetup()` |
| Get from Remote | `wipstream.resume` | `getFromRemote()` |
| Commit and Save | `wipstream.saveup` | `commitAndSave()` |

The adapters are [`src/extension.ts`](../src/extension.ts), [`src/registered-commands.ts`](../src/registered-commands.ts), [`src/commands.ts`](../src/commands.ts), and [`src/setup-ui.ts`](../src/setup-ui.ts). Setup orchestration is in [`src/setup-workflow.ts`](../src/setup-workflow.ts); Get, Save, and shared synchronization are in [`src/generalized-workflow.ts`](../src/generalized-workflow.ts). Repository classification is in [`src/repository-model.ts`](../src/repository-model.ts), mutation journaling is in [`src/operations.ts`](../src/operations.ts), locking is in [`src/repository-safety.ts`](../src/repository-safety.ts), and Git calls are in [`src/git.ts`](../src/git.ts).

## Common dispatch and return path

Extension activation has one entry point:

```text
activate(context): void
  -> registerCommands(context): void
       -> register wipstream.init, wipstream.resume, and wipstream.saveup
```

Each registered handler returns `runCommand(...)`, a `Promise<void>`. `runCommand` appends a `START` line, runs the handler inside a VS Code progress notification, catches errors for `showError()`, and always calls `refreshCommandContexts()` in `finally`. Commands that can fetch or push make that notification cancellable and bridge the progress token to a repository network signal. Start Branch and Abort Pending Merge remain non-cancellable because they perform only local mutations.

The common adapter path is:

```text
VS Code command handler(): Promise<void>
  -> runCommand(output, title, cancellable, action): Promise<void>
       -> action(networkSignal): Promise<void>
            -> selectRepository(networkSignal): Promise<GitRepository>
            -> command-specific adapter and workflow calls
       <- action resolves with void, or throws
       -> showError(error): Promise<void>                 [only when action throws]
       -> refreshCommandContexts(activeRepository): Promise<void>
  <- Promise<void>
```

`selectRepository()` discovers repositories from the active file and workspace folders. It returns the only `GitRepository`, prompts and returns the selected one when several exist, or throws a `WipStreamError` when none exists or selection is cancelled. When supplied, the signal is attached only to that repository instance's fetch and push subprocesses.

Ordinary workflow entry points use `withRepositoryWorkflow()`, which acquires the command lock and explicitly recognizes externally completed merges before running the command. `withRepositoryCommandLock()` itself only locks, calls the action, and releases the lock in `finally`. Read-only preflight validation does not update receipts.

### Error versus result

The common `fail()` helper throws a `WipStreamError`; it does not return an error value. Workflow-specific exported error names remain compatibility aliases, while specialized errors retain extra structured fields only when callers use them. Git and UI failures also throw. These errors rise through the command action to `runCommand()`, which reports them and then refreshes command visibility.

Commit and Save has an additional non-exception path. Once it has made or retained a safe local checkpoint, several expected synchronization failures are converted to a `CommitAndSaveResult` with `published: false` and `handoff: "do-not-resume"`. `reportSave()` renders that result as a warning instead of an error. This distinction is detailed in the Commit and Save section.

Setup execution returns a tagged `SetupResult`: `completed`, `cancelled`,
`preview-required`, `reconciliation-required`, or `failed`. Its adapter checks
`kind`, not `published`: completed remote adoption deliberately has
`published: false` because it never pushes. A failed result can name an incomplete
receipt and retained backup; it never implies that earlier boundaries were undone.

## Common branch classification

The workflows snapshot remote-tracking tips before fetch, fetch and prune all ordinary remote branches, snapshot again, and call `inspectBranchInventory()`. That function returns one `BranchInventoryEntry` per name found in local refs, fetched remote refs, or the pre-fetch remote snapshot.

| `relation` | Meaning after fetch | Local-work setup / Commit and Save | Get from Remote |
| --- | --- | --- | --- |
| `equal` | Local and fetched remote tips match | No ref update | No ref update |
| `local-ahead` | Local history strictly contains remote history | Publish local tip | Reject as unpublished local work |
| `local-only` | Local branch has no current or previously observed remote tip | Create remote branch | Reject as local-only work |
| `remote-ahead` | Remote history strictly contains local history | Fast-forward local branch | Fast-forward local branch |
| `remote-only` | Remote branch has no local branch | Create local branch | Create local branch |
| `diverged` | Neither tip contains the other | Reject automatic reconciliation | Reject automatic retrieval |
| `remotely-deleted` | A branch existed in the pre-fetch snapshot but is now absent remotely | Delete the local branch only if its tip still equals the previously observed remote tip; otherwise reject | Same safe-delete rule |

For local-work setup, divergence becomes `reconciliation-required` after any
checkpoint has been retained, with nothing published on any branch. Commit and
Save returns `published: false`. Get uses the stricter `unsafeBranches()` check,
which also rejects `local-ahead` and `local-only`. Explicit remote adoption is
different: it replaces every ordinary local branch with the approved remote
tip, including divergent histories, and removes branches absent remotely.

## Shared bidirectional reconciliation

Local-work setup and Commit and Save finish through
`applyBidirectionalReconciliation()`. It returns an `AppliedReconciliationResult`
(also the legacy clean-only `InitializeRepositoryResult` shape):

```ts
{
  operationId: string;
  checkout: string;
  published: readonly string[];
  created: readonly string[];
  fastForwarded: readonly string[];
  deleted: readonly string[];
}
```

The sequence is:

1. `buildReconciliationPlan()` converts the inventory into exact local ref updates and unified remote transitions shaped as `{ ref, expected, proposed }`. It also calculates the branch-name arrays returned as `published`, `created`, `fastForwarded`, and `deleted`.
2. `createOperationPlan()` returns an immutable schema-2 `OperationPlan` containing the command, local and remote transitions, checkout transition, configuration changes, optional checkpoint, and destructive effects. There is no parallel remote-lease array; schema-1 plans are validated and normalized when their receipts are read.
3. `withRecordedOperation()` writes the planned receipt through `beginOperation()` and runs the remaining steps with that exact operation ID. If the operation stops before entering any mutation boundary, it closes only its own receipt as aborted. Checkpoints created earlier remain retained locally. Once a boundary has been entered, a stopped operation remains discoverable through `inspectIncompleteOperations()`.
4. Verify that remote-tracking refs, the checkout, local branch tips, and the worktree still match the state that was classified. A mismatch throws; the receipt closes automatically if no mutation boundary has been entered.
5. For a new checkpoint, create a recovery ref for the pre-checkpoint tip inside a journaled `local-refs` mutation boundary.
6. If local branches must be published, call `pushRefsAtomic()` inside a `remote-push` boundary. It issues one atomic push with one exact `--force-with-lease` per ref and returns `void`. Fetch again inside a `remote-fetch` boundary, verify the expected remote tips, and recheck local state.
7. If the checked-out local ref will move, detach `HEAD` inside a `checkout` boundary. `applyLocalRefTransaction()` then creates recovery refs for displaced tips and applies every local create, update, and delete in one expected-old `git update-ref --stdin` transaction; it returns `void`.
8. Switch to the target branch when the checked-out ref moved or the requested target differs from the original checkout.
9. Verify all ordinary branch tips, the target checkout, and non-ignored cleanliness.
10. Apply planned Git configuration changes inside a `configuration` boundary, then verify their exact values and repository state again. Configuration is deliberately deferred until ref parity and clean checkout have been proved.
11. `completeOperation()` records the final refs, checkout, and status, marks and returns the completed receipt, and prunes old completed receipts. The reconciliation helper discards that receipt and returns the `AppliedReconciliationResult` shown above.

`withMutationBoundary()` records `before-<boundary>`, calls the supplied action, records `after-<boundary>`, and returns the action's value unchanged. If the action throws, the receipt remains at its last recorded phase.

## Initialize Repository (`wipstream.init`)

### Adapter sequence

```text
init handler(): Promise<void>
  -> selectRepository(): Promise<GitRepository>
  -> readRepositoryConfiguration(repo): Promise<
       { kind: "uninitialized" } |
       { kind: "initialized"; remote: string }
     >
  -> askValue("Git remote", "origin"): Promise<string>  [uninitialized only]
  -> runRepositorySetup(output, repo, requestedRemote, signal): Promise<void>
       -> inspectRepositorySetup(repo, requestedRemote, hooks)
            Promise<SetupInspection>
       -> authority / backup / discard dialogs, when required
       -> executeRepositorySetup(repo, inspection, choice, hooks)
            Promise<SetupResult>
       -> completion, warning, cancellation, or fresh-preview UI
  <- void
```

Inspection does not save editor documents. The adapter supplies saving,
checkpoint-message, editor-signature, and cancellation hooks; saving happens
only after an authorized execution choice. Dismissing any authority, backup,
folder-picker, or discard dialog does not execute the workflow.

An uninitialized repository gets a trimmed remote string. An initialized clone
uses its configured remote but is still fully inspected, including copied
initialization markers. The command ID is unchanged. Default keyboard chords are removed; users can assign shortcuts through VS Code's Keyboard Shortcuts editor.

### Inspection and approval

1. `inspectRepositorySetup()` runs the repository workflow driver, which acquires
   the inspection command lock and explicitly recognizes resolved external merges
   before read-only preflight validation.
   Preflight permits dirty ordinary files but refuses unsupported layouts,
   active Git operations, conflicts, and incomplete WipStream operations.
2. Snapshot remote-tracking tips, fetch all branches, and read the server's
   actual default branch. For an uninitialized project with no remote-tracking
   tips before or after fetch, check the full `ls-remote` result. Only a
   successful query with no advertised refs allows the checked-out branch
   with a local commit to serve as the proposed initial branch. Classify every
   branch, including remote deletions.
3. Record the checkout, HEAD, all ordinary local tips, status without optional
   index refresh, a semantic index signature (entries and relevant flags), a
   fingerprint of tracked and non-ignored untracked working files, local
   configuration, and editor path/version/dirty signature. Stat-cache refreshes
   and ignored build output do not invalidate local-work approval. Backup and
   remote replacement independently snapshot the complete preservation scope,
   including ignored files, before replacing anything.
4. For an empty remote, offer **Publish this machine’s work** and **Cancel**.
   For a populated remote, present the three authority choices plus Cancel
   when work differs. A clean matching clone finishes configuration without
   an unnecessary decision.
5. Remote authority adds backup/discard/cancel dialogs. A backup folder picker
   starts at the project's parent; discard requires a second explicit modal
   confirmation. The preview explains all-branch and working-file effects.

`executeRepositorySetup()` owns a fresh command lock for mutation. It rechecks
the complete approved state, including fetched remote tips and default branch,
before saving documents. Saved documents that change this state return
`preview-required`; the adapter can reinspect, but requires a new choice and
never carries forward old discard approval. Dirty submodules block execution.

### Local-work and external-reconciliation paths

1. `createCheckpoint()` stages ordinary changes, prompts only when needed,
   honors commit hooks, and retains the new local checkpoint. This helper is
   shared with Commit and Save; it needs no temporary initialized marker or
   nested lock.
2. Refetch and classify all branches. Divergent or ambiguous-deletion histories
   return `reconciliation-required`, identifying branches, retaining the
   checkpoint, and publishing nothing on any branch.
3. Otherwise prove atomic push support, build full fetch/tracking/initialized
   configuration, and run shared bidirectional reconciliation. First publication
   rechecks that the remote is empty and dry-runs the proposed branch creations.
   The recorded atomic push expects each destination branch to be absent.
   Recheck local and editor state before publication and before local replacement.
4. Finish on the remote default branch or stay on the proposed initial branch
   for first publication. Verify parity, local remote HEAD, and configuration.
   Return `completed`, `checkpointCreated`, `published: true`,
   `publishedBranches`, the operation ID, checkout, and branch-effect arrays.

The explicit reconciliation choice returns guidance without saving or
mutating local work. Use an existing Git tool to incorporate remote history,
then rerun Initialize and choose local work. Matching file trees do not resolve
divergent ancestry. A completed external merge is included on retry.

### Remote-adoption path

1. Save approved documents, then either make a verified complete project copy
   through [`project-backup.ts`](../src/project-backup.ts), or use the explicitly
   confirmed no-backup choice. The new destination must be outside the project;
   only this attempt's command lock is excluded. Source changes, unsupported
   external Git storage, copy failure, or cancellation stop replacement and
   identify any incomplete backup.
2. [`adoptRemoteUnlocked()`](../src/remote-adoption.ts) refuses submodule
   checkouts and ignored-path collisions. It plans exact all-branch updates,
   file removal/replacement, tracking changes, and backup provenance.
3. Revalidate before and after `beginOperation()`. Inside `file-replacement`,
   unlink only approved non-ignored untracked entries and switch detached to
   the exact remote default commit with discarded tracked changes.
4. Apply all ordinary ref transitions and recovery refs transactionally, then
   check out the default branch. No push, merge, or content commit is called.
5. Refetch and verify the remote remained unchanged, all ordinary local heads
   match it, files are clean, and ignored entries retain contents and modes.
6. Record `remote-head` and configuration boundaries, verify the result, and
   complete the receipt. Return `completed` with `published: false`, branch
   effects including `replaced`, and the full `backupPath` when present.

Completion offers Open Backup Folder only on user selection. An interruption
keeps the backup and incomplete receipt. Recover Incomplete Operation displays
the path, can keep current state without restoration, and directs a fresh
Initialize attempt; a recovered detached adoption checkout is supported.
Remote adoption is never eligible for ordinary Undo.

Completion, cancellation, and terminal warning notices do not hold command
progress open while awaiting dismissal. Their optional backup action can run
after progress has closed, with opening errors reported separately. Authority,
discard confirmation, and updated-preview review remain awaited decisions.
Modal confirmations rely on VS Code's built-in Cancel rather than adding a
duplicate action.

The legacy `initializeRepository()` clean-only API remains for compatibility
and its existing tests; the public VS Code Initialize handler uses setup
inspection/execution instead. Only `kind: "completed"` produces setup success.
Cancelled, stale, reconciliatory, or failed results report retained local work
and never imply a completed remote handoff or offer misleading Undo.

## Get from Remote (`wipstream.resume`)

### Adapter sequence

```text
resume handler(): Promise<void>
  -> selectRepository(): Promise<GitRepository>
  -> assertNoDirtyDocuments(repo): void
  -> getFromRemote(repo): Promise<GetFromRemoteResult>
  -> appendAdvisories(output, result.advisories): void
  -> showSuccess(...): void
  <- void
```

The adapter does not save documents. `assertNoDirtyDocuments()` throws when a file-backed document inside the repository has unsaved editor content, preventing retrieval from replacing files that VS Code has not written.

### Workflow sequence

`getFromRemote()` acquires the `Get from Remote` command lock and returns `getFromRemoteUnlocked()`'s result.

1. `requireRepositoryPreflight()` proves one worktree, non-bare, non-shallow, no active Git operation, no conflicts, a clean worktree, and no incomplete WipStream operation. Unlike setup inspection, Get requires clean files.
2. `readRepositoryConfiguration()` must return `{ kind: "initialized", remote }`. The workflow proves the remote exists and requires `currentBranch()` to return a branch name.
3. Snapshot pre-fetch remote-tracking tips, fetch and prune all branches, resolve the remote default, snapshot fetched tips, and return the classified inventory. The meaningful inventory inspection occurs after fetch.
4. `unsafeBranches()` rejects divergence, local-only branches, unpublished local advances, and ambiguous remote deletion. A rejection may leave updated remote-tracking refs, but it occurs before a plan or ordinary local mutation.
5. `localUpdates()` returns exact expected-old updates for remote-only creation, remote-ahead fast-forward, and proved remote deletion. `checkoutAfterGet()` returns the current branch unless it will be deleted; in that case it returns a surviving recorded parent, then the remote default as fallback, or throws if neither survives.
6. `createOperationPlan()` returns a plan with local ref and checkout transitions but no remote updates, and `beginOperation()` returns its planned receipt. A plan is recorded even when there are no ref updates.
7. Recheck that remote-tracking refs have not moved. When refs will be updated, also recheck that the worktree is still clean.
8. If the checked-out ref will change, detach. Apply all local changes plus recovery refs in one transaction. For newly created local branches, record their selected-remote tracking configuration. Switch to the selected surviving checkout when detachment occurred.
9. Verify complete branch parity. Inspect the now-equal inventory and `parentAdvisories()` returns an advisory per non-default branch with state `current`, `probably-integrated`, `parent-advanced`, or `parent-missing`.
10. Complete the receipt and return:

```ts
{
  operationId: string;
  updated: boolean; // true when at least one local ref update was applied
  checkout: string;
  created: readonly string[];
  fastForwarded: readonly string[];
  deleted: readonly string[];
  advisories: readonly ParentAdvisory[];
}
```

The adapter writes non-current advisories to the Output panel. It uses `updated` to choose between an "already current" notification and a "branches retrieved" notification.

## Commit and Save (`wipstream.saveup`)

### Adapter sequence

```text
saveup handler(): Promise<void>
  -> selectRepository(): Promise<GitRepository>
  -> saveHooks(repo): CommitAndSaveHooks
       saveDocuments(): Promise<void>
       requestCheckpointMessage(default): Promise<string>
  -> commitAndSave(repo, hooks): Promise<CommitAndSaveResult>
  -> reportSave(output, result): Promise<void>
  <- void
```

The document-saving and checkpoint-message calls happen inside the locked workflow through the supplied hooks. `reportSave()` logs parent advisories first. A result with `published: true` produces the success notification. A result with `published: false` produces a warning and, when `reconcileBranch` is present, offers to invoke `wipstream.reconcile`.

### Checkpoint sequence

`commitAndSave()` acquires the `Commit and Save` command lock and returns `commitAndSaveUnlocked()`'s result.

1. Call `hooks.saveDocuments()` and receive `void` after all dirty file-backed repository documents have been saved.
2. `requireRepositoryPreflight()` proves one worktree, non-bare, non-shallow, no active Git operation, no conflicts, no dirty submodules, and no incomplete WipStream operation. Its Commit and Save policy intentionally permits ordinary working-tree changes because they are the content to save.
3. Require initialized configuration, an existing selected remote, and a current ordinary branch.
4. Call the shared `createCheckpoint()` helper. It reads the current tip, calls `stageAll()` (`git add --all`), then checks `hasStagedChanges()`.
5. If content is staged, request and validate a message, call `commit()` and receive `void`, then record the before tip, after tip, branch, and message as a `CheckpointTransition`. Git commit hooks run normally. If no content is staged, no message is requested and `checkpointCreated` is `false`.
6. Require an empty porcelain status. If files changed during checkpoint creation, throw while retaining the local checkpoint.

### Synchronization sequence

1. Snapshot pre-fetch remote-tracking tips and fetch all branches. The workflow does not construct a discarded pre-fetch inventory.
2. A Git fetch failure classified as offline or remote-unavailable returns an unsuccessful result immediately; the local checkpoint remains. Other error types still throw.
3. Resolve the remote default, snapshot fetched tips, and classify the inventory. Divergence or an ambiguous remote deletion returns an unsuccessful `unsafe-branches` result. If the checked-out branch diverged, that result also returns `reconcileBranch` so the UI can offer Reconcile with Remote.
4. Calculate the target checkout and tracking-configuration transitions, then call the shared `applyBidirectionalReconciliation()` with the optional checkpoint.
5. If reconciliation succeeds, inspect parent advisories and return a successful `CommitAndSaveResult`.
6. If reconciliation throws after its receipt was created, inspect the incomplete receipt created by this command and convert the error to an unsuccessful result. Preflight ensures that no older incomplete receipt exists:
   - a cancelled network command becomes `failure: "incomplete"` because the receipt must be inspected;
   - another network error becomes `failure: "offline"`;
   - an exact-lease rejection at `before-remote-push` becomes `failure: "remote-changed"`;
   - another push rejection at that phase becomes `failure: "remote-unavailable"`;
   - a stop at any other recorded phase becomes `failure: "incomplete"`.

If no incomplete receipt exists, the error is rethrown instead of being guessed into a result.

Cancellation before reconciliation creates its receipt returns `failure: "cancelled"`; any local checkpoint remains safe and the user is told not to resume from another clone. After `beginOperation()`, cancellation leaves the receipt incomplete, so inspection and the existing do-not-resume behavior take precedence. Initialize, Get, and other network-capable commands follow the same receipt boundary when a cancellation is thrown to the command adapter. Local ref, checkout, configuration, and commit mutations do not consume the cancellation signal.

### Returned result

```ts
{
  operationId?: string;
  checkpointCreated: boolean;
  published: boolean;
  handoff: "complete" | "do-not-resume";
  message: string;
  checkout: string;
  publishedBranches: readonly string[];
  created: readonly string[];
  fastForwarded: readonly string[];
  deleted: readonly string[];
  advisories: readonly ParentAdvisory[];
  failure?:
    | "cancelled"
    | "offline"
    | "unsafe-branches"
    | "remote-changed"
    | "remote-unavailable"
    | "incomplete";
  unsafeBranches?: readonly UnsafeBranch[];
  reconcileBranch?: string;
}
```

On success, `published` is `true`, `handoff` is `"complete"`, and `publishedBranches` is the shared reconciliation engine's `published` list. `published: true` means the handoff is complete even when that list is empty because every branch was already equal or only local updates were needed.

On a handled synchronization failure, `published` is `false`, `handoff` is `"do-not-resume"`, the returned `checkout` field names the original branch, the branch-effect and advisory arrays are empty, and the message includes the instruction not to resume from another clone. For `failure: "incomplete"`, callers must inspect the receipt rather than infer the repository's current checkout or ref state from that field; the empty branch-effect arrays also do not prove that no boundary completed. `operationId` is present only when reconciliation created a receipt; fetch and unsafe-classification failures occur before that point.

## Mutation and observation summary

| Stage | Initialize | Get | Commit and Save |
| --- | --- | --- | --- |
| Save VS Code documents | Only after proceeding, under lock; changes require fresh preview | No; refuses unsaved documents | Yes, through a locked hook |
| Permit dirty ordinary files | Yes, authority choice determines treatment | No | Yes, then stages and checkpoints them |
| Fetch before ordinary ref mutation | Yes | Yes | Yes |
| Publish local-ahead/local-only branches | Local-work path only; never remote adoption | No | Yes |
| Apply remote-ahead/remote-only branches locally | Yes | Yes | Yes |
| Target checkout | Remote default or current branch on first publication | Preserve current unless safely deleted | Preserve current unless safely deleted |
| Operation plan written | Local work: after checkpoint; remote adoption: after verified backup/confirmed discard | Before local mutations, even for no-op parity | Before shared reconciliation mutations, after optional checkpoint |
| Parent advisories returned | No | Yes | Yes on success |
| Successful return contract | `SetupResult` with `kind: "completed"` | `GetFromRemoteResult` | `CommitAndSaveResult` with complete handoff |
| Expected safe refusal contract | Tagged result during execution; inspection can throw | Throw | Often `CommitAndSaveResult` with do-not-resume handoff |
