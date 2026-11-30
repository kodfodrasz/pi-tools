import test from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, unlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  DEFAULT_QUOTA_WATCHDOG_CONFIG,
  HARD_STOP_SAFETY_MESSAGE,
  applyPeriodicQuotaSample,
  createQuotaTargetMutationGuard,
  createQuotaWatchdogState,
  mergeQuotaWatchdogConfig,
  quotaWatchdogConfigPaths,
  readQuotaWatchdogConfig,
  readQuotaWatchdogResult,
  readPeriodicQuotaSample,
  setProjectHardStopEnabled,
  setProjectQuotaTarget,
  startPeriodicQuotaChecks,
  takePendingQuotaAdvisory,
  transitionQuotaWatchdog,
  weeklyQuotaText,
} from "../.pi/weekly-quota-core.ts";

const config = (overrides = {}) => ({ ...DEFAULT_QUOTA_WATCHDOG_CONFIG, ...overrides });
const fresh = (percent) => ({ freshness: "fresh", weeklyRemainingFraction: percent / 100 });
const stale = { freshness: "stale", weeklyRemainingFraction: null };
const unavailable = { freshness: "unavailable", weeklyRemainingFraction: null };
const quotaSnapshot = (remainingFraction, fetchedAt = new Date(Date.now() - 1_000).toISOString()) => ({
  state: "ok",
  fetchedAt,
  accounts: [{
    provider: "openai-codex",
    metrics: [{ kind: "quota-window", id: "secondary-window", label: "Codex 7d", remainingFraction }],
  }],
});

async function withDirectories(run) {
  const directory = await mkdtemp(join(tmpdir(), "quota-watchdog-"));
  try { await run(join(directory, "agent"), join(directory, "worktree")); }
  finally { await rm(directory, { recursive: true, force: true }); }
}

test("configuration merges field by field and normalizes positive hard offsets", () => {
  const merged = mergeQuotaWatchdogConfig(
    { stopAtRemainingPercent: 40, hardWarningOffsetPercent: 3, hardWarningEnabled: true, softWarningMessage: "user" },
    { stopAtRemainingPercent: 30 },
    { stopAtRemainingPercent: null, periodicCheckIntervalMinutes: 0, softWarningMessage: "project" },
  );
  assert.equal(merged.stopAtRemainingPercent, null);
  assert.equal(merged.periodicChecksEnabled, true);
  assert.equal(merged.periodicCheckIntervalMinutes, 0);
  assert.equal(merged.hardWarningEnabled, true);
  assert.equal(DEFAULT_QUOTA_WATCHDOG_CONFIG.hardWarningEnabled, false);
  assert.equal(merged.hardWarningOffsetPercent, -3);
  assert.equal(merged.softWarningMessage, "project");
  assert.equal(merged.hardWarningMessage, DEFAULT_QUOTA_WATCHDOG_CONFIG.hardWarningMessage);
});

test("configuration paths use a stable cwd hash outside the working tree", async () => {
  await withDirectories(async (agentDir, cwd) => {
    const first = quotaWatchdogConfigPaths(agentDir, cwd);
    const second = quotaWatchdogConfigPaths(agentDir, cwd);
    assert.deepEqual(first, second);
    assert.equal(first.userPath, join(agentDir, "quota-watchdog.json"));
    assert.equal(first.legacyPath, join(cwd, ".pi", "weekly-quota.json"));
    assert.match(first.projectPath, /quota-watchdog[\\/]projects[\\/][a-f0-9]{64}\.json$/);
    assert.equal(first.projectPath.includes(cwd), false);
  });
});

test("project target writes preserve settings, retain null overrides, and save offsets nonpositive", async () => {
  await withDirectories(async (agentDir, cwd) => {
    const { projectPath } = quotaWatchdogConfigPaths(agentDir, cwd);
    await mkdir(join(agentDir, "quota-watchdog", "projects"), { recursive: true });
    await writeFile(projectPath, JSON.stringify({ hardWarningOffsetPercent: 4, hardWarningEnabled: true, extensionField: "keep" }));
    await setProjectQuotaTarget(agentDir, cwd, 52.5);
    const saved = JSON.parse(await readFile(projectPath, "utf8"));
    assert.deepEqual(saved, {
      hardWarningOffsetPercent: -4,
      hardWarningEnabled: true,
      extensionField: "keep",
      stopAtRemainingPercent: 52.5,
    });
    await setProjectQuotaTarget(agentDir, cwd, null);
    assert.equal(JSON.parse(await readFile(projectPath, "utf8")).stopAtRemainingPercent, null);
    await setProjectHardStopEnabled(agentDir, cwd, true);
    const enabled = JSON.parse(await readFile(projectPath, "utf8"));
    assert.equal(enabled.hardWarningEnabled, true);
    assert.equal(enabled.stopAtRemainingPercent, null);
    assert.equal(enabled.extensionField, "keep");
    await setProjectHardStopEnabled(agentDir, cwd, false);
    assert.equal(JSON.parse(await readFile(projectPath, "utf8")).hardWarningEnabled, false);
    await writeFile(join(agentDir, "quota-watchdog.json"), JSON.stringify({ stopAtRemainingPercent: 60, periodicChecksEnabled: false }));
    const loaded = await readQuotaWatchdogConfig(agentDir, cwd);
    assert.equal(loaded.config.stopAtRemainingPercent, null);
    assert.equal(loaded.config.periodicChecksEnabled, false);
  });
});

test("legacy project target is a read-only fallback below the new project override", async () => {
  await withDirectories(async (agentDir, cwd) => {
    const { legacyPath, projectPath, userPath } = quotaWatchdogConfigPaths(agentDir, cwd);
    await mkdir(join(cwd, ".pi"), { recursive: true });
    await mkdir(agentDir, { recursive: true });
    const legacyBytes = '{"stopAtRemainingPercent":30}\n';
    await writeFile(userPath, '{"stopAtRemainingPercent":20}\n');
    await writeFile(legacyPath, legacyBytes);
    assert.equal((await readQuotaWatchdogConfig(agentDir, cwd)).config.stopAtRemainingPercent, 30);
    await assert.rejects(readFile(projectPath, "utf8"), { code: "ENOENT" });
    await setProjectQuotaTarget(agentDir, cwd, null);
    assert.equal((await readQuotaWatchdogConfig(agentDir, cwd)).config.stopAtRemainingPercent, null);
    assert.equal(await readFile(legacyPath, "utf8"), legacyBytes);

    await writeFile(legacyPath, "malformed legacy settings");
    assert.equal((await readQuotaWatchdogConfig(agentDir, cwd)).config.stopAtRemainingPercent, null);
    await unlink(projectPath);
    await assert.rejects(readQuotaWatchdogConfig(agentDir, cwd));
    await setProjectQuotaTarget(agentDir, cwd, 45);
    assert.equal((await readQuotaWatchdogConfig(agentDir, cwd)).config.stopAtRemainingPercent, 45);
    assert.equal(await readFile(legacyPath, "utf8"), "malformed legacy settings");
  });
});

test("invalid explicit cutoff fails closed for the manual quota result", async () => {
  await withDirectories(async (agentDir, cwd) => {
    await mkdir(agentDir, { recursive: true });
    await writeFile(join(agentDir, "quota-watchdog.json"), '{"stopAtRemainingPercent":"20"}\n');
    let fetches = 0;
    const result = await readQuotaWatchdogResult(agentDir, cwd, undefined, async () => {
      fetches++;
      return quotaSnapshot(0.9);
    });
    assert.equal(fetches, 0);
    assert.equal(result.freshness, "unavailable");
    assert.equal(result.stop, true);
    assert.equal(result.stopAtRemainingPercent, null);
    assert.match(weeklyQuotaText(result), /Stop unattended work/);
  });
});

test("manual quota reads keep their structured result and project target set/clear behavior", async () => {
  await withDirectories(async (agentDir, cwd) => {
    const now = Date.parse("2026-05-04T12:00:00.000Z");
    const loadSnapshot = async (remainingFraction) => ({
      state: "ok",
      fetchedAt: new Date(now).toISOString(),
      accounts: [{
        provider: "openai-codex",
        metrics: [{ kind: "quota-window", id: "secondary-window", label: "Codex 7d", remainingFraction }],
      }],
    });
    const set = await readQuotaWatchdogResult(agentDir, cwd, 55, async () => loadSnapshot(0.5499), now);
    assert.deepEqual(Object.keys(set).sort(), ["fetchedAt", "freshness", "resetAt", "stop", "stopAtRemainingPercent", "weeklyRemainingPercent"].sort());
    assert.equal(set.stopAtRemainingPercent, 55);
    assert.equal(set.stop, true);
    const cleared = await readQuotaWatchdogResult(agentDir, cwd, null, async () => loadSnapshot(0.8), now);
    assert.equal(cleared.stopAtRemainingPercent, null);
    assert.equal(cleared.stop, false);
  });
});

test("fresh quota samples timestamped during fetch are compared after fetch completion", async () => {
  const invokedAt = Date.now();
  let fetchedAtMs;
  const sample = await readPeriodicQuotaSample(config({ stopAtRemainingPercent: 20 }), async () => {
    const fetchedAt = new Date(Date.now() + 20).toISOString();
    fetchedAtMs = Date.parse(fetchedAt);
    await new Promise((resolve) => setTimeout(resolve, 40));
    return quotaSnapshot(0.1, fetchedAt);
  });
  assert.ok(fetchedAtMs > invokedAt);
  assert.equal(sample.freshness, "fresh");
  assert.equal(sample.weeklyRemainingFraction, 0.1);
});

test("soft warnings use unrounded fresh samples and fire once until recovery", () => {
  const policy = config({ stopAtRemainingPercent: 55.5 });
  let state = createQuotaWatchdogState();
  let transition = transitionQuotaWatchdog(state, fresh(55.5001), policy);
  assert.equal(transition.notification, undefined);
  state = transition.state;
  transition = transitionQuotaWatchdog(state, fresh(55.4999), policy);
  assert.equal(transition.notification.kind, "soft");
  assert.equal(transition.state.pendingAdvisory.message, policy.softWarningMessage);
  transition = transitionQuotaWatchdog(transition.state, fresh(55), policy);
  assert.equal(transition.notification, undefined);
  transition = transitionQuotaWatchdog(transition.state, fresh(55.6), policy);
  assert.equal(transition.state.softWarned, false);
  transition = transitionQuotaWatchdog(transition.state, fresh(55.5), policy);
  assert.equal(transition.notification.kind, "soft");
});

test("hard threshold uses exact offset, replaces soft advisory, and wins at coincident thresholds", () => {
  const policy = config({ stopAtRemainingPercent: 55.5, hardWarningEnabled: true, hardWarningOffsetPercent: -5 });
  let state = createQuotaWatchdogState();
  let transition = transitionQuotaWatchdog(state, fresh(55), policy);
  assert.equal(transition.notification.kind, "soft");
  transition = transitionQuotaWatchdog(transition.state, fresh(50.5001), policy);
  assert.equal(transition.notification, undefined);
  transition = transitionQuotaWatchdog(transition.state, fresh(50.5), policy);
  assert.equal(transition.notification.kind, "hard");
  assert.deepEqual(transition.state.pendingAdvisory, {
    kind: "hard",
    message: `${policy.hardWarningMessage}\n\n${HARD_STOP_SAFETY_MESSAGE}`,
  });

  const coincident = config({ stopAtRemainingPercent: 40, hardWarningEnabled: true, hardWarningOffsetPercent: 0 });
  const sameSample = transitionQuotaWatchdog(createQuotaWatchdogState(), fresh(40), coincident);
  assert.equal(sameSample.notification.kind, "hard");
  assert.equal(sameSample.state.pendingAdvisory.kind, "hard");
});

test("hard stop is opt-in and soft target warnings remain advisory", () => {
  assert.equal(DEFAULT_QUOTA_WATCHDOG_CONFIG.hardWarningEnabled, false);
  const policy = config({ stopAtRemainingPercent: 40 });
  const transition = transitionQuotaWatchdog(createQuotaWatchdogState(), fresh(40), policy, 100, 1_000);
  assert.equal(transition.notification.kind, "soft");
  assert.equal(transition.state.hardStopGrace, undefined);
});

test("hard stop waits a full interval, aborts an active run once, and uses a fixed safety instruction", () => {
  const policy = config({ stopAtRemainingPercent: 40, hardWarningEnabled: true, periodicCheckIntervalMinutes: 1 });
  const crossing = transitionQuotaWatchdog(createQuotaWatchdogState(), fresh(40), policy, 1_000, 1_000, 1);
  assert.equal(crossing.notification.kind, "hard");
  assert.match(crossing.notification.message, /Stop the current run safely as soon as possible/);
  assert.equal(crossing.state.hardStopGrace.startedAt, 1_000);
  assert.equal(crossing.state.hardStopGrace.runGeneration, 1);

  const early = applyPeriodicQuotaSample(crossing.state, fresh(40), policy, crossing.state.policyKey, 1_999, 1_000, 1);
  assert.equal(early.abort, false);
  const due = applyPeriodicQuotaSample(early.state, fresh(40), policy, early.state.policyKey, 2_000, 1_000, 1);
  assert.equal(due.abort, true);
  const later = applyPeriodicQuotaSample(due.state, stale, policy, due.state.policyKey, 5_000, 1_000, 1);
  assert.equal(later.abort, false);
});

test("hard-stop disable cancels grace and idle completion cannot abort a later run", () => {
  const policy = config({ stopAtRemainingPercent: 40, hardWarningEnabled: true, periodicCheckIntervalMinutes: 1 });
  const crossing = transitionQuotaWatchdog(createQuotaWatchdogState(), fresh(40), policy, 1_000, 1_000, 1);
  const disabled = config({ ...policy, hardWarningEnabled: false });
  const stopped = applyPeriodicQuotaSample(crossing.state, unavailable, disabled, crossing.state.policyKey, 2_000, 1_000, 1);
  assert.equal(stopped.abort, false);
  assert.equal(stopped.state.hardStopGrace, undefined);

  const nextCrossing = transitionQuotaWatchdog(createQuotaWatchdogState(), fresh(40), policy, 3_000, 1_000, 1);
  const idle = applyPeriodicQuotaSample(nextCrossing.state, stale, policy, nextCrossing.state.policyKey, 4_000, 1_000, undefined);
  assert.equal(idle.abort, false);
  assert.equal(idle.state.hardStopGrace.completed, true);
  const activeLater = applyPeriodicQuotaSample(idle.state, fresh(40), policy, idle.state.policyKey, 5_000, 1_000, 2);
  assert.equal(activeLater.abort, false);
});

test("an idle hard-threshold warning never arms a later run", () => {
  const policy = config({ stopAtRemainingPercent: 40, hardWarningEnabled: true, periodicCheckIntervalMinutes: 1 });
  const idleWarning = transitionQuotaWatchdog(createQuotaWatchdogState(), fresh(40), policy, 1_000, 1_000);
  assert.equal(idleWarning.notification.kind, "hard");
  assert.equal(idleWarning.state.hardStopGrace, undefined);
  const laterRun = applyPeriodicQuotaSample(idleWarning.state, fresh(40), policy, idleWarning.state.policyKey, 2_000, 1_000, 2);
  assert.equal(laterRun.abort, false);
  assert.equal(laterRun.state.hardStopGrace, undefined);
});

test("run replacement during grace prevents escalation to the replacement run", () => {
  const policy = config({ stopAtRemainingPercent: 40, hardWarningEnabled: true, periodicCheckIntervalMinutes: 1 });
  const warning = transitionQuotaWatchdog(createQuotaWatchdogState(), fresh(40), policy, 1_000, 1_000, 7);
  const replacement = applyPeriodicQuotaSample(warning.state, stale, policy, warning.state.policyKey, 1_500, 1_000, 8);
  assert.equal(replacement.abort, false);
  assert.equal(replacement.state.hardStopGrace.completed, true);
  const afterDeadline = applyPeriodicQuotaSample(replacement.state, fresh(40), policy, replacement.state.policyKey, 2_000, 1_000, 8);
  assert.equal(afterDeadline.abort, false);
});

test("clearing the target or disabling periodic checks cancels hard-stop grace", () => {
  const policy = config({ stopAtRemainingPercent: 40, hardWarningEnabled: true, periodicCheckIntervalMinutes: 1 });
  const crossing = transitionQuotaWatchdog(createQuotaWatchdogState(), fresh(40), policy, 1_000, 1_000, 1);
  for (const disabled of [
    config({ ...policy, stopAtRemainingPercent: null }),
    config({ ...policy, periodicChecksEnabled: false }),
    config({ ...policy, periodicCheckIntervalMinutes: 0 }),
  ]) {
    const reset = transitionQuotaWatchdog(crossing.state, unavailable, disabled, 2_000, 1_000);
    assert.equal(reset.state.hardStopGrace, undefined);
  }
});

test("fresh hard-threshold recovery cancels grace and a later crossing starts a new interval", () => {
  const policy = config({ stopAtRemainingPercent: 55, hardWarningEnabled: true, hardWarningOffsetPercent: -5, periodicCheckIntervalMinutes: 1 });
  const crossing = transitionQuotaWatchdog(createQuotaWatchdogState(), fresh(50), policy, 1_000, 1_000, 1);
  const recovery = applyPeriodicQuotaSample(crossing.state, fresh(50.1), policy, crossing.state.policyKey, 1_500, 1_000, 1);
  assert.equal(recovery.abort, false);
  assert.equal(recovery.state.hardStopGrace, undefined);
  const recrossing = applyPeriodicQuotaSample(recovery.state, fresh(50), policy, recovery.state.policyKey, 2_000, 1_000, 1);
  assert.equal(recrossing.abort, false);
  assert.equal(recrossing.state.hardStopGrace.startedAt, 2_000);
});

test("stale and unavailable deadline samples use the last confirmed hard-threshold crossing", () => {
  const policy = config({ stopAtRemainingPercent: 20, hardWarningEnabled: true, hardWarningOffsetPercent: -5, periodicCheckIntervalMinutes: 1 });
  const crossing = transitionQuotaWatchdog(createQuotaWatchdogState(), fresh(15), policy, 100, 1_000, 1);
  const staleBeforeDeadline = applyPeriodicQuotaSample(crossing.state, stale, policy, crossing.state.policyKey, 1_099, 1_000, 1);
  assert.equal(staleBeforeDeadline.abort, false);
  const unavailableAtDeadline = applyPeriodicQuotaSample(staleBeforeDeadline.state, unavailable, policy, staleBeforeDeadline.state.policyKey, 1_100, 1_000, 1);
  assert.equal(unavailableAtDeadline.abort, true);
});

test("fresh recovery above the hard threshold rearms that warning independently", () => {
  const policy = config({ stopAtRemainingPercent: 55, hardWarningEnabled: true, hardWarningOffsetPercent: -5 });
  let transition = transitionQuotaWatchdog(createQuotaWatchdogState(), fresh(49), policy);
  assert.equal(transition.notification.kind, "hard");
  transition = transitionQuotaWatchdog(transition.state, fresh(51), policy);
  assert.equal(transition.notification, undefined);
  assert.equal(transition.state.softWarned, true);
  assert.equal(transition.state.hardWarned, false);
  transition = transitionQuotaWatchdog(transition.state, fresh(49), policy);
  assert.equal(transition.notification.kind, "hard");
});

test("context delivery consumes the latest advisory once without queuing a turn", () => {
  const policy = config({ stopAtRemainingPercent: 55, hardWarningEnabled: true, hardWarningOffsetPercent: -5 });
  let state = transitionQuotaWatchdog(createQuotaWatchdogState(), fresh(54), policy).state;
  state = transitionQuotaWatchdog(state, fresh(49), policy).state;
  const delivery = takePendingQuotaAdvisory(state);
  assert.equal(delivery.advisory.kind, "hard");
  assert.equal(delivery.advisory.message, `${policy.hardWarningMessage}\n\n${HARD_STOP_SAFETY_MESSAGE}`);
  assert.equal(delivery.state.pendingAdvisory, undefined);
  assert.equal(takePendingQuotaAdvisory(delivery.state).advisory, undefined);
});

test("cutoff writes invalidate deferred config reads and samples, including failed writes", async () => {
  const guard = createQuotaTargetMutationGuard();
  const writeAlreadyInFlight = guard.begin();
  const revisionDuringWrite = guard.revision();
  assert.equal(guard.canApply(revisionDuringWrite), false);
  writeAlreadyInFlight();
  assert.equal(guard.canApply(guard.revision()), true);
  const beforeFailedWrite = guard.revision();
  await assert.rejects(guard.run(async () => { throw new Error("failed cutoff write"); }), /failed cutoff write/);
  assert.ok(guard.revision() > beforeFailedWrite);
  assert.equal(guard.canApply(guard.revision()), true);

  const policy = config({ stopAtRemainingPercent: 20 });
  let fetches = 0;
  const revisionBeforeRead = guard.revision();
  let finishRead;
  const deferredConfigRead = new Promise((resolve) => { finishRead = resolve; });
  const checkAfterRead = deferredConfigRead.then(async (loadedConfig) => {
    if (!guard.canApply(revisionBeforeRead)) return undefined;
    fetches++;
    return readPeriodicQuotaSample(loadedConfig, async () => quotaSnapshot(0.1));
  });
  const failedWrite = guard.begin();
  finishRead(policy);
  assert.equal(await checkAfterRead, undefined);
  assert.equal(fetches, 0);
  failedWrite();
  assert.equal(guard.canApply(revisionBeforeRead), false);

  const revisionBeforeFetch = guard.revision();
  let finishFetch;
  const pendingSample = readPeriodicQuotaSample(policy, () => new Promise((resolve) => { finishFetch = resolve; }));
  const checkAfterFetch = pendingSample.then((sample) => guard.canApply(revisionBeforeFetch) ? sample : undefined);
  const failedSecondWrite = guard.begin();
  finishFetch(quotaSnapshot(0.1));
  const sample = await checkAfterFetch;
  failedSecondWrite();
  assert.equal(sample, undefined);
  assert.equal(guard.canApply(revisionBeforeFetch), false);
  assert.equal(guard.canApply(guard.revision()), true);
});

test("a deferred periodic fetch applies to live state and discards a changed policy", async () => {
  const policy = config({ stopAtRemainingPercent: 20 });
  let state = transitionQuotaWatchdog(createQuotaWatchdogState(), fresh(10), policy).state;
  const policyKeyAtFetch = state.policyKey;
  let finishFetch;
  const pendingSample = readPeriodicQuotaSample(policy, () => new Promise((resolve) => { finishFetch = resolve; }));
  const delivery = takePendingQuotaAdvisory(state);
  state = delivery.state;
  finishFetch(quotaSnapshot(0.1));
  const sample = await pendingSample;
  const applied = applyPeriodicQuotaSample(state, sample, policy, policyKeyAtFetch);
  assert.equal(applied.notification, undefined);
  assert.equal(applied.state.pendingAdvisory, undefined);
  assert.equal(applied.state.softWarned, true);

  let finishChangedFetch;
  const oldPolicyKey = applied.state.policyKey;
  const changedFetch = readPeriodicQuotaSample(policy, () => new Promise((resolve) => { finishChangedFetch = resolve; }));
  const newPolicy = config({ stopAtRemainingPercent: 5 });
  state = transitionQuotaWatchdog(applied.state, unavailable, newPolicy).state;
  finishChangedFetch(quotaSnapshot(0.01));
  const changedSample = await changedFetch;
  const afterPolicyChange = applyPeriodicQuotaSample(state, changedSample, newPolicy, oldPolicyKey);
  assert.equal(afterPolicyChange.notification, undefined);
  assert.equal(afterPolicyChange.state.policyKey, state.policyKey);
  assert.equal(afterPolicyChange.state.pendingAdvisory, undefined);
});

test("hard offsets larger than the target make the hard threshold unreachable", () => {
  const policy = config({ stopAtRemainingPercent: 5, hardWarningEnabled: true, hardWarningOffsetPercent: -10 });
  const transition = transitionQuotaWatchdog(createQuotaWatchdogState(), fresh(0), policy);
  assert.equal(transition.notification.kind, "soft");
});

test("stale and unavailable samples neither trigger nor clear warning episodes", () => {
  const policy = config({ stopAtRemainingPercent: 20 });
  let transition = transitionQuotaWatchdog(createQuotaWatchdogState(), fresh(10), policy);
  const pending = transition.state.pendingAdvisory;
  transition = transitionQuotaWatchdog(transition.state, stale, policy);
  assert.equal(transition.notification, undefined);
  assert.equal(transition.state.softWarned, true);
  assert.deepEqual(transition.state.pendingAdvisory, pending);
  transition = transitionQuotaWatchdog(transition.state, unavailable, policy);
  assert.equal(transition.state.softWarned, true);
  transition = transitionQuotaWatchdog(transition.state, fresh(10), policy);
  assert.equal(transition.notification, undefined);
  transition = transitionQuotaWatchdog(transition.state, fresh(21), policy);
  assert.equal(transition.state.softWarned, false);
});

test("a threshold policy change rearms from the next fresh sample", () => {
  const firstPolicy = config({ stopAtRemainingPercent: 20 });
  const first = transitionQuotaWatchdog(createQuotaWatchdogState(), fresh(10), firstPolicy);
  const changed = transitionQuotaWatchdog(first.state, fresh(10), config({ stopAtRemainingPercent: 15 }));
  assert.equal(changed.notification.kind, "soft");
});

test("periodic checks do not fetch without an enabled target", async () => {
  let fetches = 0;
  const sample = await readPeriodicQuotaSample(config(), async () => {
    fetches++;
    throw new Error("must not fetch");
  });
  assert.equal(fetches, 0);
  assert.equal(sample, undefined);
});

test("periodicChecksEnabled false and interval zero skip quota fetches", async () => {
  let fetches = 0;
  for (const policy of [
    config({ stopAtRemainingPercent: 20, periodicChecksEnabled: false }),
    config({ stopAtRemainingPercent: 20, periodicCheckIntervalMinutes: 0 }),
  ]) {
    await readPeriodicQuotaSample(policy, async () => {
      fetches++;
      throw new Error("must not fetch");
    });
  }
  assert.equal(fetches, 0);
});

test("periodic timer waits for its first interval, skips overlaps, and stops cleanly", async () => {
  let scheduled = 0;
  const noTimer = startPeriodicQuotaChecks(0, async () => { throw new Error("must not run"); }, {
    setInterval() { scheduled++; return 0; },
    clearInterval() {},
  });
  noTimer();
  assert.equal(scheduled, 0);

  let tick;
  let cleared = 0;
  let calls = 0;
  let finishFirst;
  const scheduler = {
    setInterval(callback, interval) { tick = callback; assert.equal(interval, 300_000); return 17; },
    clearInterval(handle) { assert.equal(handle, 17); cleared++; },
  };
  const stop = startPeriodicQuotaChecks(300_000, () => {
    calls++;
    if (calls === 1) return new Promise((resolve) => { finishFirst = resolve; });
    return Promise.resolve();
  }, scheduler);
  assert.equal(calls, 0);
  tick();
  await new Promise(setImmediate);
  assert.equal(calls, 1);
  tick();
  await new Promise(setImmediate);
  assert.equal(calls, 1);
  finishFirst();
  await new Promise(setImmediate);
  tick();
  await new Promise(setImmediate);
  assert.equal(calls, 2);
  stop();
  stop();
  assert.equal(cleared, 1);
  tick();
  await new Promise(setImmediate);
  assert.equal(calls, 2);
});

test("a zero target disables advisory and hard-stop escalation", async () => {
  const policy = config({ stopAtRemainingPercent: 0, hardWarningEnabled: true, periodicCheckIntervalMinutes: 1 });
  const transition = transitionQuotaWatchdog(createQuotaWatchdogState(), fresh(1), policy);
  assert.equal(transition.notification, undefined);
  assert.equal(await readPeriodicQuotaSample(policy, async () => quotaSnapshot(0.1)), undefined);
});
