const assert = require("assert/strict");
const { writeFileSync } = require("fs");
const path = require("path");
const { GitRepository } = require("../out/git");
const { initializeRepository, getFromRemote, commitAndSave } = require("../out/generalized-workflow");
const { inspectRepositorySetup, executeRepositorySetup } = require("../out/setup-workflow");
const { listOperationReceipts, readOperationReceipt } = require("../out/operations");
const { git, heads, withFixture, commitFile } = require("./setup-fixture");

const localWork = { kind: "local-work" };

async function withNewProject(action) {
  await withFixture(async ({ seed, remote, clone }) => {
    assert.equal(git(seed, ["ls-remote", "origin"]), "");
    await action({ seed, remote, clone, repo: await GitRepository.open(seed) });
  }, { emptyRemote: true });
}

async function firstPublication() {
  await withNewProject(async ({ seed, remote, repo, clone }) => {
    const original = await repo.hash("HEAD");
    const preview = await inspectRepositorySetup(repo);
    assert.equal(preview.requiresChoice, true);
    assert.deepEqual(preview.remoteTips, []);
    assert.equal(preview.remoteDefaultBranch, "main");
    assert.equal(heads(remote), "");
    assert.deepEqual(await listOperationReceipts(repo), []);

    const result = await executeRepositorySetup(repo, preview, localWork);
    assert.equal(result.kind, "completed", result.message);
    assert.equal(result.checkpointCreated, false);
    assert.deepEqual(result.publishedBranches, ["main"]);
    assert.equal(git(remote, ["rev-parse", "main"]), original);
    assert.equal(await repo.hash("HEAD"), original);
    assert.equal(git(seed, ["rev-parse", "--abbrev-ref", "@{upstream}"]), "origin/main");
    assert.equal(await repo.symbolicRef("refs/remotes/origin/HEAD"), "refs/remotes/origin/main");
    assert.equal(await repo.getConfig("wipstream.remote"), "origin");
    const receipt = await readOperationReceipt(repo, result.operationId);
    assert.equal(receipt.status, "completed");
    assert.deepEqual(receipt.plan.remoteRefUpdates, [{ ref: "refs/heads/main", expected: null, proposed: original }]);
    assert.deepEqual(receipt.plan.remoteHead, { remote: "origin", before: null, after: "refs/remotes/origin/main" });

    await getFromRemote(repo);
    writeFileSync(path.join(seed, "next.txt"), "next change\n");
    const saved = await commitAndSave(repo);
    assert.equal(saved.published, true, saved.message);
    const observer = await clone("observer");
    assert.equal(await observer.repo.hash("HEAD"), await repo.hash("HEAD"));
  });
}

async function cleanInitializationApi() {
  await withNewProject(async ({ seed, remote, repo }) => {
    git(seed, ["remote", "rename", "origin", "upstream"]);
    git(seed, ["branch", "topic"]);
    const result = await initializeRepository(repo, "upstream");
    assert.deepEqual(result.published, ["main", "topic"]);
    assert.equal(heads(remote), heads(seed));
    assert.equal(await repo.symbolicRef("refs/remotes/upstream/HEAD"), "refs/remotes/upstream/main");
  });
}

async function noRemoteWorkToAdopt() {
  await withNewProject(async ({ seed, remote, repo }) => {
    writeFileSync(path.join(seed, "draft.txt"), "unsaved\n");
    const preview = await inspectRepositorySetup(repo);
    const hooks = { saveDocuments: async () => assert.fail("no documents should be saved") };
    const adopt = { kind: "remote", backup: { kind: "discard", confirmed: true } };
    assert.equal((await executeRepositorySetup(repo, preview, adopt, hooks)).kind, "failed");
    assert.equal((await executeRepositorySetup(repo, preview, { kind: "cancel" }, hooks)).kind, "cancelled");
    assert.equal(heads(remote), "");
    assert.deepEqual(await listOperationReceipts(repo), []);
    assert.match(await repo.statusPorcelain(), /draft.txt/);
    const result = await executeRepositorySetup(repo, preview, localWork);
    assert.equal(result.kind, "completed", result.message);
    assert.equal(result.checkpointCreated, true);
    assert.equal(git(remote, ["show", "main:draft.txt"]), "unsaved");
  });
}

async function refuseBrokenDefault() {
  await withNewProject(async ({ seed, remote, repo }) => {
    git(seed, ["push", "origin", "main:other"]);
    const before = heads(remote);
    await assert.rejects(() => inspectRepositorySetup(repo), { code: "REMOTE_HEAD_MISSING" });
    await assert.rejects(() => initializeRepository(repo), { code: "REMOTE_HEAD_MISSING" });
    assert.equal(heads(remote), before);
    assert.deepEqual(await listOperationReceipts(repo), []);
  });
}

async function concurrentFirstPush() {
  await withNewProject(async ({ seed, remote, repo, clone }) => {
    const other = await clone("other");
    commitFile(other.directory, "other.txt", "someone else's work\n");
    const preview = await inspectRepositorySetup(repo);
    git(other.directory, ["push", "origin", "main"]);
    const result = await executeRepositorySetup(repo, preview, localWork);
    assert.equal(result.kind, "preview-required");
    assert.equal(heads(remote), heads(other.directory));
    assert.notEqual(heads(remote), heads(seed));
    assert.deepEqual(await listOperationReceipts(repo), []);
  });
  await withNewProject(async ({ seed, remote, repo, clone }) => {
    git(seed, ["branch", "topic"]);
    const other = await clone("other");
    commitFile(other.directory, "other.txt", "someone else's work\n");
    const result = await executeRepositorySetup(repo, await inspectRepositorySetup(repo), localWork, {
      beforeRemotePush: async () => git(other.directory, ["push", "origin", "main"]),
    });
    assert.equal(result.kind, "failed");
    assert.equal(heads(remote), heads(other.directory), "a rejected creation lease also protects the companion branch");
    assert.equal(await repo.getConfig("wipstream.remote"), undefined);
    assert.equal((await readOperationReceipt(repo, result.operationId)).phase, "before-remote-push");
  });
}

Promise.resolve().then(firstPublication).then(cleanInitializationApi).then(noRemoteWorkToAdopt)
  .then(refuseBrokenDefault).then(concurrentFirstPush)
  .then(() => console.log("WipStream empty remote initialization tests passed."))
  .catch(error => { console.error(error.stack || error); process.exitCode = 1; });
