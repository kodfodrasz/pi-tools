import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { normalizeWeeklyQuota, readWeeklyQuota, readWeeklyQuotaWithPolicy, weeklyQuotaText } from "../.pi/weekly-quota-core.ts";

const now = Date.parse("2026-05-04T12:00:00.000Z");
const snapshot = (remaining, metrics = []) => ({
  state: "ok",
  fetchedAt: new Date(now).toISOString(),
  accounts: [{
    id: "private-account-id", label: "private@example.test", provider: "openai-codex",
    metrics: [
      { kind: "quota-window", id: "primary-window", label: "Codex 5h", remainingFraction: 0.02 },
      { kind: "quota-window", id: "secondary-window", label: "Codex 7d", remainingFraction: remaining, resetAt: "2026-05-08T12:00:00.000Z" },
      ...metrics,
    ],
  }],
});

async function withPolicyPath(run) {
  const directory = await mkdtemp(join(tmpdir(), "weekly-quota-"));
  try { await run(join(directory, "weekly-quota.json"), directory); }
  finally { await rm(directory, { recursive: true, force: true }); }
}

function assertFullResult(result) {
  assert.deepEqual(Object.keys(result).sort(), ["fetchedAt", "freshness", "resetAt", "stop", "stopAtRemainingPercent", "weeklyRemainingPercent"].sort());
}

test("weekly cutoff is inclusive and compares the raw fraction before rounding output", () => {
  assert.equal(normalizeWeeklyQuota(snapshot(0.5499), now, 55).stop, true);
  assert.equal(normalizeWeeklyQuota(snapshot(0.55), now, 55).stop, true);
  const above = normalizeWeeklyQuota(snapshot(0.551), now, 55);
  assert.equal(above.stop, false);
  assert.equal(above.weeklyRemainingPercent, 55);
  assert.equal(weeklyQuotaText(above), "Codex 7d remaining: 55% (cutoff: 55%). Unattended work may continue.");
  assert.equal(normalizeWeeklyQuota(snapshot(0.91), now).weeklyRemainingPercent, 91);
});

test("uses the ordinary primary or secondary 7-day metric, not short or additional caps", () => {
  const secondary = normalizeWeeklyQuota(snapshot(0.91, [
    { kind: "quota-window", id: "additional-0-secondary", label: "Extra cap · Codex 7d", remainingFraction: 0.01 },
  ]), now);
  assert.equal(secondary.weeklyRemainingPercent, 91);
  assert.equal(secondary.resetAt, "2026-05-08T12:00:00.000Z");

  const primary = snapshot(0.78);
  primary.accounts[0].metrics = [
    { kind: "quota-window", id: "primary-window", label: "Codex 5h", remainingFraction: 0.01 },
    { kind: "quota-window", id: "primary-window", label: "Codex 7d", remainingFraction: 0.78 },
    { kind: "quota-window", id: "additional-0-secondary", label: "Extra cap · Codex 7d", remainingFraction: 0.02 },
  ];
  assert.equal(normalizeWeeklyQuota(primary, now).weeklyRemainingPercent, 78);
});

test("rejects duplicate, mislabeled, or malformed weekly metrics", () => {
  assert.equal(normalizeWeeklyQuota(snapshot(0.8, [
    { kind: "quota-window", id: "secondary-window", label: "Codex 7d", remainingFraction: 0.9 },
  ]), now).freshness, "unavailable");
  assert.equal(normalizeWeeklyQuota(snapshot(0.8, [
    { kind: "quota-window", id: "additional-0-secondary", label: "Codex 7d", remainingFraction: 0.9 },
  ]), now).freshness, "unavailable");
  assert.equal(normalizeWeeklyQuota(snapshot(1.1), now).freshness, "unavailable");
});

test("freshness and unavailable reads stop only when a cutoff is configured", async () => {
  const old = snapshot(0.95);
  old.fetchedAt = new Date(now - 60_001).toISOString();
  const stale = normalizeWeeklyQuota(old, now, 55);
  assert.equal(stale.freshness, "stale");
  assert.equal(stale.weeklyRemainingPercent, null);
  assert.equal(stale.stop, true);
  const providerStale = snapshot(0.95);
  providerStale.state = "stale";
  assert.equal(normalizeWeeklyQuota(providerStale, now, 55).freshness, "stale");
  const noCutoffStale = normalizeWeeklyQuota(old, now);
  assert.equal(noCutoffStale.stop, false);
  assert.match(weeklyQuotaText(noCutoffStale), /does not require stopping/);
  const failed = await readWeeklyQuota(async () => { throw new Error("private raw failure"); }, now, 55);
  assert.equal(failed.stop, true);
  assertFullResult(failed);
  const failedWithoutCutoff = await readWeeklyQuota(async () => { throw new Error("private raw failure"); }, now);
  assert.equal(failedWithoutCutoff.stop, false);
  assert.match(weeklyQuotaText(failedWithoutCutoff), /does not require stopping/);
  for (const state of ["unauthorized", "unsupported"]) {
    assert.equal(normalizeWeeklyQuota({ state, fetchedAt: new Date(now).toISOString(), accounts: [] }, now).freshness, "unavailable");
  }
});

test("writes valid newline-terminated policy and rereads it for the next quota result", async () => {
  await withPolicyPath(async (path) => {
    await writeFile(path, '{"stopAtRemainingPercent":20}\n');
    const first = await readWeeklyQuotaWithPolicy(path, 55.5, async () => snapshot(0.556), now);
    assert.equal(first.stop, false);
    assert.equal(first.weeklyRemainingPercent, 56);
    assert.match(weeklyQuotaText(first), /56% \(cutoff: 55\.5%\)/);
    const exactCutoff = normalizeWeeklyQuota(snapshot(0.55505), now, 55.504);
    assert.equal(exactCutoff.stop, false);
    assert.equal(exactCutoff.stopAtRemainingPercent, 55.504);
    assert.match(weeklyQuotaText(exactCutoff), /56% \(cutoff: 55\.5%\)/);
    const bytes = await readFile(path, "utf8");
    assert.ok(bytes.endsWith("\n"));
    assert.deepEqual(JSON.parse(bytes), { stopAtRemainingPercent: 55.5 });

    const next = await readWeeklyQuotaWithPolicy(path, undefined, async () => snapshot(0.555), now);
    assert.equal(next.stopAtRemainingPercent, 55.5);
    assert.equal(next.stop, true);
    assertFullResult(next);
  });
});

test("absent, omitted, and null policy values mean no threshold", async () => {
  await withPolicyPath(async (path) => {
    const absent = await readWeeklyQuotaWithPolicy(path, undefined, async () => snapshot(0.7), now);
    assert.equal(absent.stop, false);
    assert.equal(absent.stopAtRemainingPercent, null);
    await assert.rejects(readFile(path, "utf8"), { code: "ENOENT" });
    assert.match(weeklyQuotaText(absent), /cutoff: disabled.*may continue/);

    await writeFile(path, "{}\n");
    const omitted = await readWeeklyQuotaWithPolicy(path, undefined, async () => snapshot(0.7), now);
    assert.equal(omitted.stop, false);
    await writeFile(path, '{"stopAtRemainingPercent":null}\n');
    const explicitNull = await readWeeklyQuotaWithPolicy(path, undefined, async () => snapshot(0.7), now);
    assert.equal(explicitNull.stop, false);
    assertFullResult(explicitNull);

    const cleared = await readWeeklyQuotaWithPolicy(path, null, async () => snapshot(0.7), now);
    assert.equal(cleared.stopAtRemainingPercent, null);
    assert.equal(JSON.parse(await readFile(path, "utf8")).stopAtRemainingPercent, null);
  });
});

test("configured cutoff applies to fresh, stale, and unavailable snapshots", async () => {
  await withPolicyPath(async (path) => {
    await writeFile(path, '{"stopAtRemainingPercent":55}\n');
    assert.equal((await readWeeklyQuotaWithPolicy(path, undefined, async () => snapshot(0.9), now)).stop, false);
    const stale = snapshot(0.9);
    stale.fetchedAt = new Date(now - 60_001).toISOString();
    const staleResult = await readWeeklyQuotaWithPolicy(path, undefined, async () => stale, now);
    assert.equal(staleResult.freshness, "stale");
    assert.equal(staleResult.stop, true);
    const unavailable = await readWeeklyQuotaWithPolicy(path, undefined, async () => { throw new Error("offline"); }, now);
    assert.equal(unavailable.freshness, "unavailable");
    assert.equal(unavailable.stop, true);
    assert.match(weeklyQuotaText(unavailable), /unavailable \(cutoff: 55%\)/);
    assertFullResult(unavailable);
  });
});

test("invalid, malformed, and unreadable policy fails closed with complete output", async () => {
  await withPolicyPath(async (path, directory) => {
    const invalidJson = async () => readWeeklyQuotaWithPolicy(path, undefined, async () => snapshot(0.9), now);
    await writeFile(path, "not json");
    const malformed = await invalidJson();
    assert.equal(malformed.stop, true);
    assert.equal(malformed.stopAtRemainingPercent, null);
    assert.match(weeklyQuotaText(malformed), /cutoff: unavailable.*Stop unattended work/);
    assertFullResult(malformed);

    await writeFile(path, '{"stopAtRemainingPercent":"55.5"}');
    assert.equal((await invalidJson()).stop, true);
    const unreadable = await readWeeklyQuotaWithPolicy(directory, undefined, async () => snapshot(0.9), now);
    assert.equal(unreadable.stop, true);
    assert.equal(unreadable.freshness, "unavailable");
    assertFullResult(unreadable);

    const badSetter = await readWeeklyQuotaWithPolicy(path, 101, async () => snapshot(0.9), now);
    assert.equal(badSetter.stop, true);
    assertFullResult(badSetter);
    const failedWrite = await readWeeklyQuotaWithPolicy(join(directory, "missing", "policy.json"), 55, async () => snapshot(0.9), now);
    assert.equal(failedWrite.stop, true);
    assertFullResult(failedWrite);
  });
});

test("a zero cutoff means no restriction", async () => {
  assert.equal(normalizeWeeklyQuota(snapshot(0.01), now, 0).stop, false);
  const stale = snapshot(0.95);
  stale.fetchedAt = new Date(now - 60_001).toISOString();
  assert.equal(normalizeWeeklyQuota(stale, now, 0).stop, false);
  const failed = await readWeeklyQuota(async () => { throw new Error("offline"); }, now, 0);
  assert.equal(failed.stop, false);
});
