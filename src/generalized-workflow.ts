import { GitError, GitRefUpdate, GitRemoteRefUpdate, GitRepository } from "./git";
import { CONFIG_KEYS } from "./constants";
import { WipStreamError } from "./errors";
import {
  BranchInventoryEntry,
  getBranchParent,
  inspectBranchInventory,
  ReadRepositoryConfiguration,
  readRepositoryConfiguration,
  resolveRemoteTrackingDefaultBranch,
  snapshotRemoteTrackingTips,
} from "./repository-model";
import { requireRepositoryPreflight, withRepositoryWorkflow } from "./repository-safety";
import {
  applyLocalRefTransaction,
  applyRemoteHeadTransition,
  withRecordedOperation,
  CheckpointTransition,
  ConfigurationTransition,
  RemoteHeadTransition,
  OperationPlan,
  completeOperation,
  createOperationPlan,
  inspectIncompleteOperations,
  readOperationReceipt,
  recoveryRef,
  withMutationBoundary,
} from "./operations";

export interface UnsafeBranch {
  readonly name: string;
  readonly relation: BranchInventoryEntry["relation"];
  readonly reason: string;
}

export type ParentAdvisoryState = "current" | "probably-integrated" | "parent-advanced" | "parent-missing";

export interface ParentAdvisory {
  readonly branch: string;
  readonly parent: string;
  readonly source: "recorded" | "assumed-default";
  readonly state: ParentAdvisoryState;
}

export interface GetFromRemoteResult {
  readonly operationId: string;
  readonly updated: boolean;
  readonly checkout: string;
  readonly created: readonly string[];
  readonly fastForwarded: readonly string[];
  readonly deleted: readonly string[];
  readonly advisories: readonly ParentAdvisory[];
}

export interface InitializeRepositoryHooks {
  readonly beforeRemotePush?: () => Promise<void>;
  readonly afterRemotePush?: () => Promise<void>;
}

export interface InitializeRepositoryResult {
  readonly operationId: string;
  readonly checkout: string;
  readonly published: readonly string[];
  readonly created: readonly string[];
  readonly fastForwarded: readonly string[];
  readonly deleted: readonly string[];
}

export type CommitAndSaveFailure =
  | "cancelled"
  | "offline"
  | "unsafe-branches"
  | "remote-changed"
  | "remote-unavailable"
  | "incomplete";

export interface CommitAndSaveHooks extends InitializeRepositoryHooks {
  readonly saveDocuments?: () => Promise<void>;
  readonly requestCheckpointMessage?: (defaultMessage: string) => Promise<string>;
  readonly beforeRemotePush?: () => Promise<void>;
}

export interface CommitAndSaveResult {
  readonly operationId?: string;
  readonly checkpointCreated: boolean;
  readonly published: boolean;
  readonly handoff: "complete" | "do-not-resume";
  readonly message: string;
  readonly checkout: string;
  readonly publishedBranches: readonly string[];
  readonly created: readonly string[];
  readonly fastForwarded: readonly string[];
  readonly deleted: readonly string[];
  readonly advisories: readonly ParentAdvisory[];
  readonly failure?: CommitAndSaveFailure;
  readonly unsafeBranches?: readonly UnsafeBranch[];
  readonly reconcileBranch?: string;
}

export interface AppliedReconciliationResult {
  readonly operationId: string;
  readonly checkout: string;
  readonly published: readonly string[];
  readonly created: readonly string[];
  readonly fastForwarded: readonly string[];
  readonly deleted: readonly string[];
}

export interface ApplyReconciliationOptions {
  readonly command: string;
  readonly remote: string;
  readonly currentBranch: string;
  readonly targetCheckout: string;
  readonly fetchedRemoteTips: ReadonlyMap<string, string>;
  readonly inventory: readonly BranchInventoryEntry[];
  readonly checkpoint?: CheckpointTransition;
  readonly hooks?: Pick<CommitAndSaveHooks, "beforeRemotePush" | "afterRemotePush"> & {
    readonly beforeLocalMutation?: () => Promise<void>;
    readonly onOperationStarted?: (operationId: string) => void;
  };
  readonly configurationChanges?: readonly ConfigurationTransition[];
  readonly remoteHead?: RemoteHeadTransition;
}

interface ReconciliationPlan {
  readonly operationPlan: OperationPlan;
  readonly classifiedLocalTips: ReadonlyMap<string, string>;
  readonly publishUpdates: readonly GitRemoteRefUpdate[];
  readonly expectedRemoteTrackingTips: ReadonlyMap<string, string>;
  readonly currentRefWillChange: boolean;
  readonly effects: Omit<AppliedReconciliationResult, "operationId">;
}

export class GeneralizedWorkflowError extends WipStreamError {
  public readonly unsafeBranches: readonly UnsafeBranch[];

  constructor(code: string, message: string, unsafeBranches: readonly UnsafeBranch[] = []) {
    super(code, message);
    this.name = "GeneralizedWorkflowError";
    this.unsafeBranches = unsafeBranches;
  }
}

function fail(code: string, message: string, unsafeBranches: readonly UnsafeBranch[] = []): never {
  throw new GeneralizedWorkflowError(code, message, unsafeBranches);
}

const DO_NOT_RESUME_MESSAGE = "Remote handoff did not complete. Do not resume this work from the remote in another clone.";

function defaultCheckpointMessage(): string {
  return `WIP checkpoint ${new Date().toISOString()}`;
}

function isNetworkFailure(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error);
  return /(could not resolve host|failed to connect|network is unreachable|no route to host|connection timed out|connection reset|could not read from remote|does not appear to be a git repository)/i.test(message);
}

function unsafeBranches(inventory: readonly BranchInventoryEntry[]): readonly UnsafeBranch[] {
  const result: UnsafeBranch[] = [];
  for (const branch of inventory) {
    if (["local-ahead", "local-only", "diverged"].includes(branch.relation)) {
      result.push({
        name: branch.name,
        relation: branch.relation,
        reason: branch.relation === "diverged"
          ? "local and remote history diverged"
          : branch.relation === "local-only"
            ? "the branch has no fetched remote counterpart"
            : "the branch contains unpublished local commits",
      });
      continue;
    }
    if (branch.relation === "remotely-deleted" && branch.localTip && branch.localTip !== branch.previousRemoteTip) {
      result.push({
        name: branch.name,
        relation: branch.relation,
        reason: "the branch changed locally after its last observed remote tip",
      });
    }
  }
  return result;
}

function localUpdates(inventory: readonly BranchInventoryEntry[], repo: GitRepository): readonly GitRefUpdate[] {
  return inventory.flatMap((branch) => {
    if (branch.relation === "remote-only") {
      return [{ ref: repo.localRef(branch.name), expectedOld: null, proposed: branch.fetchedRemoteTip ?? null }];
    }
    if (branch.relation === "remote-ahead") {
      return [{ ref: repo.localRef(branch.name), expectedOld: branch.localTip ?? null, proposed: branch.fetchedRemoteTip ?? null }];
    }
    if (branch.relation === "remotely-deleted" && branch.localTip) {
      return [{ ref: repo.localRef(branch.name), expectedOld: branch.localTip, proposed: null }];
    }
    return [];
  });
}

function initializeUnsafeBranches(inventory: readonly BranchInventoryEntry[]): readonly UnsafeBranch[] {
  return inventory.flatMap<UnsafeBranch>((branch) => {
    if (branch.relation === "diverged") {
      return [{ name: branch.name, relation: branch.relation, reason: "local and remote history diverged" }];
    }
    if (branch.relation === "remotely-deleted" && branch.localTip && branch.localTip !== branch.previousRemoteTip) {
      return [{
        name: branch.name,
        relation: branch.relation,
        reason: "the branch changed locally after its last observed remote tip",
      }];
    }
    return [];
  });
}

function remoteUpdates(inventory: readonly BranchInventoryEntry[], repo: GitRepository): readonly GitRemoteRefUpdate[] {
  return inventory.flatMap((branch) => {
    if (branch.relation === "local-ahead" || branch.relation === "local-only") {
      return [{
        ref: repo.localRef(branch.name),
        expected: branch.fetchedRemoteTip ?? null,
        proposed: branch.localTip ?? null,
      }];
    }
    return [];
  });
}

function mapsEqual(left: ReadonlyMap<string, string>, right: ReadonlyMap<string, string>): boolean {
  return left.size === right.size && [...left].every(([name, tip]) => right.get(name) === tip);
}

function inventoryLocalTips(inventory: readonly BranchInventoryEntry[]): ReadonlyMap<string, string> {
  return new Map(inventory.flatMap((branch) => branch.localTip ? [[branch.name, branch.localTip]] : []));
}

async function snapshotLocalTips(repo: GitRepository): Promise<ReadonlyMap<string, string>> {
  const prefix = "refs/heads/";
  return new Map((await repo.listRefs(prefix)).map((ref) => [ref.name.slice(prefix.length), ref.objectId]));
}

export async function trackingConfigurationChanges(
  repo: GitRepository,
  remote: string,
  branches: readonly string[]
): Promise<ConfigurationTransition[]> {
  const changes: ConfigurationTransition[] = [];
  for (const branch of [...branches].sort()) {
    for (const [key, value] of [
      [`branch.${branch}.remote`, remote],
      [`branch.${branch}.merge`, `refs/heads/${branch}`],
    ] as const) {
      const before = await repo.getConfigValues(key);
      if (before.length !== 1 || before[0] !== value) {
        changes.push({ key, before, after: [value] });
      }
    }
  }
  return changes;
}

export async function initializationConfigurationChanges(
  repo: GitRepository,
  remote: string,
  branches: readonly string[]
): Promise<readonly ConfigurationTransition[]> {
  return [
    { key: `remote.${remote}.fetch`, before: await repo.getConfigValues(`remote.${remote}.fetch`), after: [`+refs/heads/*:refs/remotes/${remote}/*`] },
    ...await trackingConfigurationChanges(repo, remote, branches),
    { key: CONFIG_KEYS.remote, before: await repo.getConfigValues(CONFIG_KEYS.remote), after: [remote] },
  ];
}

export async function initializationRemoteHead(
  repo: GitRepository,
  remote: string,
  branch: string
): Promise<RemoteHeadTransition> {
  return {
    remote,
    before: await repo.symbolicRef(`refs/remotes/${remote}/HEAD`) ?? null,
    after: repo.remoteTrackingRef(remote, branch),
  };
}

/** Inspect the server before either initialization path plans any publication. */
export async function fetchInitializationBranches(
  repo: GitRepository,
  remote: string,
  configuration: ReadRepositoryConfiguration
) {
  const previousTips = await snapshotRemoteTrackingTips(repo, remote);
  await repo.fetchAllBranches(remote);
  const remoteTips = await snapshotRemoteTrackingTips(repo, remote);

  // Never reinterpret the disappearance of previously tracked branches as a new project.
  if (configuration.kind === "uninitialized" && !previousTips.size && !remoteTips.size && await repo.isRemoteEmpty(remote)) {
    const branch = await repo.currentBranch();
    if (!branch) return fail("DETACHED_HEAD", "Check out an ordinary branch before publishing a new project.");
    if (!await repo.branchExists(branch)) return fail("INITIAL_COMMIT_REQUIRED", "Make the first local commit before initializing an empty remote.");
    return { previousTips, remoteTips, remoteDefaultBranch: branch };
  }

  const remoteDefaultBranch = await repo.readRemoteDefaultBranch(remote);
  if (!remoteTips.has(remoteDefaultBranch)) {
    return fail("REMOTE_DEFAULT_MISSING", `Remote default branch “${remoteDefaultBranch}” has no fetched commit.`);
  }
  return { previousTips, remoteTips, remoteDefaultBranch };
}

export async function prepareInitialization(
  repo: GitRepository,
  remote: string,
  remoteDefaultBranch: string,
  fetchedRemoteTips: ReadonlyMap<string, string>,
  inventory: readonly BranchInventoryEntry[]
) {
  if (fetchedRemoteTips.size === 0) {
    // Probe the same create-only leases as the recorded push. There is no remote tip yet.
    const updates = remoteUpdates(inventory, repo);
    if (!updates.some(update => update.ref === repo.localRef(remoteDefaultBranch))) {
      return fail("SETUP_STATE_CHANGED", "The initial branch changed. Run Initialize Repository again.");
    }
    await repo.pushRefsAtomic(remote, updates, true);
  } else {
    const defaultTip = fetchedRemoteTips.get(remoteDefaultBranch);
    if (!defaultTip) return fail("REMOTE_DEFAULT_MISSING", "The remote default branch disappeared. Run Initialize Repository again.");
    await repo.verifyAtomicPushSupport(remote, repo.localRef(remoteDefaultBranch), defaultTip);
  }
  const synchronizedBranches = inventory
    .filter(branch => branch.fetchedRemoteTip || branch.relation === "local-only")
    .map(branch => branch.name);
  const configurationChanges = await initializationConfigurationChanges(repo, remote, synchronizedBranches);
  const remoteHead = await initializationRemoteHead(repo, remote, remoteDefaultBranch);
  return { configurationChanges, remoteHead };
}

async function requireUnchangedReconciliationCheckout(
  repo: GitRepository,
  command: string,
  expectedBranch: string,
  expectedTips: ReadonlyMap<string, string>
): Promise<void> {
  if (
    (await repo.currentBranch()) !== expectedBranch
    || !mapsEqual(expectedTips, await snapshotLocalTips(repo))
    || (await repo.statusPorcelain()).trim()
  ) {
    fail(
      "LOCAL_STATE_CHANGED_DURING_RECONCILIATION",
      `The checkout, local branches, or working tree changed after ${command} classified them. Inspect any incomplete operation before retrying.`
    );
  }
}

async function checkoutAfterGet(
  repo: GitRepository,
  currentBranch: string,
  remoteDefaultBranch: string,
  inventory: readonly BranchInventoryEntry[]
): Promise<string> {
  const current = inventory.find((branch) => branch.name === currentBranch);
  const currentWillBeDeleted = current?.relation === "remotely-deleted" && Boolean(current.localTip);
  if (!currentWillBeDeleted) {
    return currentBranch;
  }
  const recordedParent = await getBranchParent(repo, currentBranch);
  if (recordedParent) {
    const parent = inventory.find((branch) => branch.name === recordedParent);
    if (parent?.fetchedRemoteTip) {
      return recordedParent;
    }
  }
  const fallback = inventory.find((branch) => branch.name === remoteDefaultBranch);
  if (!fallback?.fetchedRemoteTip) {
    return fail("NO_SURVIVING_CHECKOUT", "The deleted current branch has no surviving parent or remote default branch.");
  }
  return remoteDefaultBranch;
}

async function verifyBranchParity(repo: GitRepository, remote: string, command: string): Promise<void> {
  const currentRemoteTips = await snapshotRemoteTrackingTips(repo, remote);
  const inventory = await inspectBranchInventory(repo, remote, currentRemoteTips);
  const mismatches = inventory.filter((branch) => branch.relation !== "equal");
  if (mismatches.length) {
    fail(
      "BRANCH_PARITY_FAILED",
      `${command} did not establish branch parity: ${mismatches.map((branch) => `${branch.name} (${branch.relation})`).join(", ")}.`
    );
  }
}

async function parentAdvisories(
  repo: GitRepository,
  remoteDefaultBranch: string,
  inventory: readonly BranchInventoryEntry[]
): Promise<readonly ParentAdvisory[]> {
  const result: ParentAdvisory[] = [];
  const names = new Set(inventory.filter((branch) => branch.fetchedRemoteTip).map((branch) => branch.name));
  for (const branch of [...names].sort()) {
    if (branch === remoteDefaultBranch) {
      continue;
    }
    const recordedParent = await getBranchParent(repo, branch);
    const parent = recordedParent ?? remoteDefaultBranch;
    let state: ParentAdvisoryState;
    if (!names.has(parent)) {
      state = "parent-missing";
    } else if (await repo.isAncestor(repo.localRef(parent), repo.localRef(branch))) {
      state = "current";
    } else if (await repo.isAncestor(repo.localRef(branch), repo.localRef(parent))) {
      state = "probably-integrated";
    } else {
      state = "parent-advanced";
    }
    result.push({ branch, parent, source: recordedParent ? "recorded" : "assumed-default", state });
  }
  return result;
}

function buildReconciliationPlan(repo: GitRepository, options: ApplyReconciliationOptions): ReconciliationPlan {
  const { command, currentBranch, targetCheckout, fetchedRemoteTips, inventory, checkpoint } = options;
  const publishUpdates = remoteUpdates(inventory, repo);
  const updates = localUpdates(inventory, repo);
  const deleted = inventory
    .filter((branch) => branch.relation === "remotely-deleted" && branch.localTip)
    .map((branch) => branch.name);
  const expectedRemoteTrackingTips = new Map(fetchedRemoteTips);
  for (const update of publishUpdates) {
    expectedRemoteTrackingTips.set(update.ref.slice("refs/heads/".length), update.proposed as string);
  }
  const operationPlan = createOperationPlan({
    command,
    localRefUpdates: updates,
    remoteRefUpdates: publishUpdates,
    checkpoint,
    configurationChanges: options.configurationChanges,
    remoteHead: options.remoteHead,
    checkout: { before: currentBranch, after: targetCheckout },
    destructiveEffects: [
      ...deleted.map((branch) => ({
        kind: "delete-local-ref" as const,
        ref: repo.localRef(branch),
        description: `Delete local branch ${branch} after proving it still matches the previously fetched remote tip`,
      })),
      ...(currentBranch !== targetCheckout ? [{
        kind: "replace-checkout" as const,
        ref: repo.localRef(currentBranch),
        description: `Replace checkout ${currentBranch} with ${targetCheckout}`,
      }] : []),
    ],
  });
  return {
    operationPlan,
    classifiedLocalTips: inventoryLocalTips(inventory),
    publishUpdates,
    expectedRemoteTrackingTips,
    currentRefWillChange: updates.some((update) => update.ref === repo.localRef(currentBranch)),
    effects: {
      checkout: targetCheckout,
      published: inventory
        .filter((branch) => branch.relation === "local-ahead" || branch.relation === "local-only")
        .map((branch) => branch.name),
      created: inventory.filter((branch) => branch.relation === "remote-only").map((branch) => branch.name),
      fastForwarded: inventory.filter((branch) => branch.relation === "remote-ahead").map((branch) => branch.name),
      deleted,
    },
  };
}

async function verifyReconciliationInputs(
  repo: GitRepository,
  options: ApplyReconciliationOptions,
  reconciliation: ReconciliationPlan
): Promise<void> {
  if (!mapsEqual(options.fetchedRemoteTips, await snapshotRemoteTrackingTips(repo, options.remote))) {
    return fail(
      "REMOTE_TRACKING_CHANGED",
      `Remote-tracking refs changed after ${options.command} classified them. No recorded mutations began; review the current state and retry.`
    );
  }
  await requireUnchangedReconciliationCheckout(repo, options.command, options.currentBranch, reconciliation.classifiedLocalTips);
}

async function verifyPublishedRemoteTrackingTips(
  repo: GitRepository,
  options: ApplyReconciliationOptions,
  reconciliation: ReconciliationPlan
): Promise<void> {
  if (!mapsEqual(
    reconciliation.expectedRemoteTrackingTips,
    await snapshotRemoteTrackingTips(repo, options.remote)
  )) {
    return fail(
      "REMOTE_CHANGED_DURING_RECONCILIATION",
      `A remote branch changed while ${options.command} was publishing. The atomic publication succeeded, but local refs remain unchanged; inspect the incomplete operation and retry.`
    );
  }
  await requireUnchangedReconciliationCheckout(repo, options.command, options.currentBranch, reconciliation.classifiedLocalTips);
}

async function executeReconciliationPlan(
  repo: GitRepository,
  options: ApplyReconciliationOptions,
  reconciliation: ReconciliationPlan
): Promise<void> {
  const { currentBranch, targetCheckout, checkpoint, hooks = {} } = options;
  const { operationPlan, publishUpdates, currentRefWillChange } = reconciliation;
  if (checkpoint && checkpoint.before !== checkpoint.after) {
    await withMutationBoundary(repo, operationPlan.operationId, "local-refs", () => repo.updateRefs([{
      ref: recoveryRef(operationPlan.operationId, operationPlan.localRefUpdates.length),
      expectedOld: null,
      proposed: checkpoint.before,
    }]));
  }
  if (publishUpdates.length) {
    await hooks.beforeRemotePush?.();
    await withMutationBoundary(repo, operationPlan.operationId, "remote-push", () => (
      repo.pushRefsAtomic(options.remote, publishUpdates)
    ));
    await hooks.afterRemotePush?.();
    await withMutationBoundary(repo, operationPlan.operationId, "remote-fetch", () => (
      repo.fetchAllBranches(options.remote)
    ));
    await verifyPublishedRemoteTrackingTips(repo, options, reconciliation);
  }
  await hooks.beforeLocalMutation?.();
  if (currentRefWillChange) {
    await withMutationBoundary(repo, operationPlan.operationId, "checkout", () => repo.detach());
  }
  if (operationPlan.localRefUpdates.length) {
    await applyLocalRefTransaction(repo, operationPlan);
  }
  if (currentRefWillChange || currentBranch !== targetCheckout) {
    await withMutationBoundary(repo, operationPlan.operationId, "checkout", () => repo.switch(targetCheckout));
  }
}

async function applyReconciliationConfiguration(repo: GitRepository, plan: OperationPlan): Promise<void> {
  if (!plan.configurationChanges.length) {
    return;
  }
  await withMutationBoundary(repo, plan.operationId, "configuration", async () => {
    for (const change of plan.configurationChanges) {
      await repo.replaceConfigValues(change.key, change.after);
    }
  });
}

async function verifyReconciliationCheckout(repo: GitRepository, options: ApplyReconciliationOptions): Promise<void> {
  await verifyBranchParity(repo, options.remote, options.command);
  if (await repo.currentBranch() !== options.targetCheckout || (await repo.statusPorcelain()).trim()) {
    return fail("RECONCILIATION_VERIFICATION_FAILED", `${options.command} did not finish with a clean checkout on “${options.targetCheckout}”. Inspect the incomplete operation before retrying.`);
  }
}

export async function applyBidirectionalReconciliation(
  repo: GitRepository,
  options: ApplyReconciliationOptions
): Promise<AppliedReconciliationResult> {
  const reconciliation = buildReconciliationPlan(repo, options);
  const { operationPlan } = reconciliation;
  return withRecordedOperation(repo, operationPlan, async () => {
    options.hooks?.onOperationStarted?.(operationPlan.operationId);
    await verifyReconciliationInputs(repo, options, reconciliation);
    await executeReconciliationPlan(repo, options, reconciliation);
    await verifyReconciliationCheckout(repo, options);
    await applyRemoteHeadTransition(repo, operationPlan);
    await applyReconciliationConfiguration(repo, operationPlan);
    await verifyReconciliationCheckout(repo, options);
    for (const change of operationPlan.configurationChanges) {
      if (JSON.stringify(await repo.getConfigValues(change.key)) !== JSON.stringify(change.after)) {
        return fail("CONFIGURATION_VERIFICATION_FAILED", `${options.command} could not verify configuration “${change.key}”. Inspect the incomplete operation before retrying.`);
      }
    }
    if (operationPlan.remoteHead && await repo.symbolicRef(`refs/remotes/${options.remote}/HEAD`) !== operationPlan.remoteHead.after) {
      return fail("REMOTE_HEAD_VERIFICATION_FAILED", `${options.command} could not verify the remote default ref.`);
    }
    await completeOperation(repo, operationPlan.operationId);
    return { operationId: operationPlan.operationId, ...reconciliation.effects };
  });
}

export async function initializeRepository(
  repo: GitRepository,
  requestedRemote?: string,
  hooks: InitializeRepositoryHooks = {}
): Promise<InitializeRepositoryResult> {
  return withRepositoryWorkflow(
    repo,
    "Initialize Repository",
    () => initializeRepositoryUnlocked(repo, requestedRemote, hooks)
  );
}

async function initializeRepositoryUnlocked(
  repo: GitRepository,
  requestedRemote: string | undefined,
  hooks: InitializeRepositoryHooks
): Promise<InitializeRepositoryResult> {
  await requireRepositoryPreflight(repo, {
    command: "Initialize Repository",
    cleanWorktree: true,
    cleanSubmodules: false,
    refuse: fail,
  });
  const configuration = await readRepositoryConfiguration(repo);
  const selectedRemote = requestedRemote?.trim();
  if (requestedRemote !== undefined && !selectedRemote) {
    return fail("INVALID_REMOTE", "Initialize Repository requires a non-empty remote name.");
  }
  if (configuration.kind === "initialized" && selectedRemote && selectedRemote !== configuration.remote) {
    return fail(
      "REMOTE_MISMATCH",
      `This repository is initialized for remote “${configuration.remote}”, not “${selectedRemote}”.`
    );
  }
  const remote = configuration.kind === "initialized" ? configuration.remote : selectedRemote ?? "origin";
  await repo.requireConfiguredRemote(remote);
  const currentBranch = await repo.currentBranch();
  if (!currentBranch) {
    return fail("DETACHED_HEAD", "Check out an ordinary branch before Initialize Repository.");
  }

  const { previousTips, remoteTips: fetchedRemoteTips, remoteDefaultBranch } =
    await fetchInitializationBranches(repo, remote, configuration);
  const inventory = await inspectBranchInventory(repo, remote, previousTips);
  const unsafe = initializeUnsafeBranches(inventory);
  if (unsafe.length) {
    return fail(
      "INITIALIZE_UNSAFE_BRANCHES",
      `Initialize Repository fetched safely but changed no ordinary local or remote branch because ${unsafe.map((branch) => `${branch.name}: ${branch.reason}`).join("; ")}.`,
      unsafe
    );
  }

  const { configurationChanges, remoteHead } =
    await prepareInitialization(repo, remote, remoteDefaultBranch, fetchedRemoteTips, inventory);
  return applyBidirectionalReconciliation(repo, {
    command: "Initialize Repository",
    remote,
    currentBranch,
    targetCheckout: remoteDefaultBranch,
    fetchedRemoteTips,
    inventory,
    hooks,
    configurationChanges,
    remoteHead,
  });
}

export interface CheckpointHooks {
  readonly requestCheckpointMessage?: CommitAndSaveHooks["requestCheckpointMessage"];
  readonly onCheckpoint?: (checkpoint: CheckpointTransition) => void;
}

/** Caller holds the command lock and has checked repository safety. */
export async function createCheckpoint(
  repo: GitRepository,
  currentBranch: string,
  hooks: CheckpointHooks = {}
): Promise<CheckpointTransition | undefined> {
  const beforeCheckpoint = await repo.hash(repo.localRef(currentBranch));
  await repo.stageAll();
  let checkpoint: CheckpointTransition | undefined;
  if (await repo.hasStagedChanges()) {
    const suggestedMessage = defaultCheckpointMessage();
    const requestedMessage = hooks.requestCheckpointMessage
      ? await hooks.requestCheckpointMessage(suggestedMessage)
      : suggestedMessage;
    const message = requestedMessage?.trim();
    if (!message) {
      return fail("INVALID_CHECKPOINT_MESSAGE", "Checkpoint commit messages cannot be blank.");
    }
    await repo.commit(message);
    checkpoint = {
      branch: currentBranch,
      before: beforeCheckpoint,
      after: await repo.hash(repo.localRef(currentBranch)),
      message,
    };
    hooks.onCheckpoint?.(checkpoint);
  }
  if ((await repo.statusPorcelain()).trim()) {
    return fail(
      "WORKTREE_CHANGED_DURING_CHECKPOINT",
      "The working tree changed while creating the checkpoint. The checkpoint is retained locally; inspect the remaining files before retrying."
    );
  }
  return checkpoint;
}

export async function commitAndSave(
  repo: GitRepository,
  hooks: CommitAndSaveHooks = {}
): Promise<CommitAndSaveResult> {
  return withRepositoryWorkflow(repo, "Commit and Save", () => commitAndSaveUnlocked(repo, hooks));
}

async function commitAndSaveUnlocked(
  repo: GitRepository,
  hooks: CommitAndSaveHooks
): Promise<CommitAndSaveResult> {
  await hooks.saveDocuments?.();
  await requireRepositoryPreflight(repo, {
    command: "Commit and Save",
    cleanWorktree: false,
    cleanSubmodules: true,
    refuse: fail,
  });
  const configuration = await readRepositoryConfiguration(repo);
  if (configuration.kind !== "initialized") {
    return fail("NOT_INITIALIZED", "Run Initialize Repository before using Commit and Save.");
  }
  await repo.requireConfiguredRemote(configuration.remote);
  const currentBranch = await repo.currentBranch();
  if (!currentBranch) {
    return fail("DETACHED_HEAD", "Check out an ordinary branch before Commit and Save.");
  }

  const checkpoint = await createCheckpoint(repo, currentBranch, hooks);
  const checkpointCreated = Boolean(checkpoint);

  const unsuccessful = (
    failure: CommitAndSaveFailure,
    message: string,
    details: {
      operationId?: string;
      unsafeBranches?: readonly UnsafeBranch[];
      reconcileBranch?: string;
    } = {}
  ): CommitAndSaveResult => ({
    ...details,
    checkpointCreated,
    published: false,
    handoff: "do-not-resume",
    message: `${message} ${DO_NOT_RESUME_MESSAGE}`,
    checkout: currentBranch,
    publishedBranches: [],
    created: [],
    fastForwarded: [],
    deleted: [],
    advisories: [],
    failure,
  });

  const previousRemoteTips = await snapshotRemoteTrackingTips(repo, configuration.remote);
  try {
    await repo.fetchAllBranches(configuration.remote);
  } catch (error) {
    if (error instanceof GitError) {
      if (error.cancelled) {
        return unsuccessful(
          "cancelled",
          "The local checkpoint is safe, but the remote handoff was cancelled."
        );
      }
      return unsuccessful(
        isNetworkFailure(error) ? "offline" : "remote-unavailable",
        isNetworkFailure(error)
          ? "The local checkpoint is safe, but the remote could not be reached."
          : "The local checkpoint is safe, but the remote did not permit synchronization."
      );
    }
    throw error;
  }
  const remoteDefaultBranch = await resolveRemoteTrackingDefaultBranch(repo, configuration.remote);
  const fetchedRemoteTips = await snapshotRemoteTrackingTips(repo, configuration.remote);
  const inventory = await inspectBranchInventory(repo, configuration.remote, previousRemoteTips);
  const unsafe = initializeUnsafeBranches(inventory);
  if (unsafe.length) {
    const reconcileBranch = unsafe.some(
      (branch) => branch.name === currentBranch && branch.relation === "diverged"
    ) ? currentBranch : undefined;
    return unsuccessful(
      "unsafe-branches",
      `The local checkpoint is safe, but automatic reconciliation stopped because ${unsafe.map((branch) => `${branch.name}: ${branch.reason}`).join("; ")}.${reconcileBranch ? " Different history does not necessarily mean file conflicts. Run Reconcile with Remote to merge the histories." : ""}`,
      { unsafeBranches: unsafe, reconcileBranch }
    );
  }

  const targetCheckout = await checkoutAfterGet(repo, currentBranch, remoteDefaultBranch, inventory);
  const synchronizedBranches = [...new Set([
    ...fetchedRemoteTips.keys(),
    ...inventory.filter((branch) => branch.relation === "local-only").map((branch) => branch.name),
  ])].sort();
  const configurationChanges = await trackingConfigurationChanges(
    repo,
    configuration.remote,
    synchronizedBranches
  );
  let applied: AppliedReconciliationResult;
  let operationId: string | undefined;
  try {
    applied = await applyBidirectionalReconciliation(repo, {
      command: "Commit and Save",
      remote: configuration.remote,
      currentBranch,
      targetCheckout,
      fetchedRemoteTips,
      inventory,
      checkpoint,
      hooks: { ...hooks, onOperationStarted: id => { operationId = id; } },
      configurationChanges,
    });
  } catch (error) {
    const incomplete = (await inspectIncompleteOperations(repo)).find(receipt => receipt.plan.operationId === operationId);
    const ownReceipt = operationId ? await readOperationReceipt(repo, operationId) : undefined;
    if (ownReceipt?.status === "aborted") {
      return unsuccessful("incomplete",
        "Synchronization stopped before its recorded mutations began. Any checkpoint is retained locally; retry Commit and Save.",
        { operationId: ownReceipt.plan.operationId });
    }
    if (!incomplete) {
      throw error;
    }
    const details = { operationId: incomplete.plan.operationId };
    if (error instanceof GitError && error.cancelled) {
      return unsuccessful(
        "incomplete",
        `The remote handoff was cancelled at phase “${incomplete.phase}”. Inspect operation “${incomplete.plan.operationId}” before continuing.`,
        details
      );
    }
    if (error instanceof GitError && isNetworkFailure(error)) {
      return unsuccessful(
        "offline",
        `The local checkpoint is safe, but the network failed during the handoff at phase “${incomplete.phase}”.`,
        details
      );
    }
    if (incomplete.phase === "before-remote-push") {
      const remoteChanged = error instanceof GitError && /(stale info|fetch first|\[rejected\])/i.test(error.message);
      return unsuccessful(
        remoteChanged ? "remote-changed" : "remote-unavailable",
        remoteChanged
          ? "The remote rejected the complete exact-leased atomic publication because its branch state changed."
          : "The remote did not accept the complete atomic publication.",
        details
      );
    }
    return unsuccessful(
      "incomplete",
      `The handoff stopped at phase “${incomplete.phase}”. Inspect operation “${incomplete.plan.operationId}” and its recorded local and remote state before continuing.`,
      details
    );
  }

  const currentInventory = await inspectBranchInventory(
    repo,
    configuration.remote,
    await snapshotRemoteTrackingTips(repo, configuration.remote)
  );
  const advisories = await parentAdvisories(repo, remoteDefaultBranch, currentInventory);
  return {
    ...applied,
    checkpointCreated,
    published: true,
    handoff: "complete",
    message: checkpointCreated
      ? "Checkpoint committed and every ordinary branch is synchronized. It is safe to resume from the remote."
      : "Every ordinary branch is synchronized. It is safe to resume from the remote.",
    publishedBranches: applied.published,
    advisories,
  };
}

export async function getFromRemote(repo: GitRepository): Promise<GetFromRemoteResult> {
  return withRepositoryWorkflow(repo, "Get from Remote", () => getFromRemoteUnlocked(repo));
}

async function getFromRemoteUnlocked(repo: GitRepository): Promise<GetFromRemoteResult> {
  await requireRepositoryPreflight(repo, {
    command: "Get from Remote",
    cleanWorktree: true,
    cleanSubmodules: false,
    refuse: fail,
  });
  const configuration = await readRepositoryConfiguration(repo);
  if (configuration.kind !== "initialized") {
    return fail("NOT_INITIALIZED", "Run Initialize Repository before using Get from Remote.");
  }
  await repo.requireConfiguredRemote(configuration.remote);
  const currentBranch = await repo.currentBranch();
  if (!currentBranch) {
    return fail("DETACHED_HEAD", "Check out an ordinary branch before Get from Remote.");
  }

  const previousRemoteTips = await snapshotRemoteTrackingTips(repo, configuration.remote);
  await repo.fetchAllBranches(configuration.remote);
  const remoteDefaultBranch = await resolveRemoteTrackingDefaultBranch(repo, configuration.remote);
  const fetchedRemoteTips = await snapshotRemoteTrackingTips(repo, configuration.remote);
  const inventory = await inspectBranchInventory(repo, configuration.remote, previousRemoteTips);
  const unsafe = unsafeBranches(inventory);
  if (unsafe.length) {
    return fail(
      "GET_UNSAFE_BRANCHES",
      `Get from Remote fetched safely but did not move local branches because ${unsafe.map((branch) => `${branch.name}: ${branch.reason}`).join("; ")}.`,
      unsafe
    );
  }

  const updates = localUpdates(inventory, repo);
  const targetCheckout = await checkoutAfterGet(repo, currentBranch, remoteDefaultBranch, inventory);
  const created = inventory.filter((branch) => branch.relation === "remote-only").map((branch) => branch.name);
  const configurationChanges = await trackingConfigurationChanges(repo, configuration.remote, created);
  const fastForwarded = inventory.filter((branch) => branch.relation === "remote-ahead").map((branch) => branch.name);
  const deleted = inventory
    .filter((branch) => branch.relation === "remotely-deleted" && branch.localTip)
    .map((branch) => branch.name);
  const currentRef = repo.localRef(currentBranch);
  const replaceCheckout = updates.some((update) => update.ref === currentRef);
  const plan = createOperationPlan({
    command: "Get from Remote",
    localRefUpdates: updates,
    configurationChanges,
    checkout: { before: currentBranch, after: targetCheckout },
    destructiveEffects: [
      ...deleted.map((branch) => ({
        kind: "delete-local-ref" as const,
        ref: repo.localRef(branch),
        description: `Delete local branch ${branch} after proving it still matches the previously fetched remote tip`,
      })),
      ...(targetCheckout !== currentBranch ? [{
        kind: "replace-checkout" as const,
        ref: repo.localRef(currentBranch),
        description: `Replace the deleted checkout ${currentBranch} with ${targetCheckout}`,
      }] : []),
    ],
  });
  return withRecordedOperation(repo, plan, async () => {

    if (!mapsEqual(fetchedRemoteTips, await snapshotRemoteTrackingTips(repo, configuration.remote))) {
      return fail(
        "REMOTE_TRACKING_CHANGED",
        "Remote-tracking refs changed after Get from Remote classified them. No recorded mutations began; review the current state and retry."
      );
    }
    if (updates.length && (await repo.statusPorcelain()).trim()) {
      return fail(
        "WORKTREE_CHANGED_DURING_GET",
        "The working tree changed after Get from Remote preflight. No recorded mutations began; review the current files and retry."
      );
    }

    if (replaceCheckout) {
      await withMutationBoundary(repo, plan.operationId, "checkout", () => repo.detach());
    }
    if (updates.length) {
      await applyLocalRefTransaction(repo, plan);
    }
    if (configurationChanges.length) {
      await withMutationBoundary(repo, plan.operationId, "configuration", async () => {
        for (const change of configurationChanges) await repo.replaceConfigValues(change.key, change.after);
      });
    }
    if (replaceCheckout) {
      await withMutationBoundary(repo, plan.operationId, "checkout", () => repo.switch(targetCheckout));
    }

    await verifyBranchParity(repo, configuration.remote, "Get from Remote");
    const currentInventory = await inspectBranchInventory(
      repo,
      configuration.remote,
      await snapshotRemoteTrackingTips(repo, configuration.remote)
    );
    const advisories = await parentAdvisories(repo, remoteDefaultBranch, currentInventory);
    await completeOperation(repo, plan.operationId);
    return {
      operationId: plan.operationId,
      updated: updates.length > 0,
      checkout: targetCheckout,
      created,
      fastForwarded,
      deleted,
      advisories,
    };
  });
}
