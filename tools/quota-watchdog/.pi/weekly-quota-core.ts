import { createHash, randomUUID } from "node:crypto";
import { mkdir, readFile, rename, unlink, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";

export type WeeklyQuotaResult = {
  weeklyRemainingPercent: number | null;
  resetAt: string | null;
  fetchedAt: string | null;
  freshness: "fresh" | "stale" | "unavailable";
  stop: boolean;
  stopAtRemainingPercent: number | null;
};

const unavailable = (threshold: number | null, freshness: "stale" | "unavailable" = "unavailable", fetchedAt: string | null = null): WeeklyQuotaResult => ({
  weeklyRemainingPercent: null, resetAt: null, fetchedAt, freshness,
  stop: !!threshold, stopAtRemainingPercent: threshold,
});

export type WeeklyQuotaSample = {
  weeklyRemainingFraction: number | null;
  freshness: "fresh" | "stale" | "unavailable";
};

function parseWeeklyQuotaSample(snapshot: unknown, now: number): WeeklyQuotaSample {
  if (!snapshot || typeof snapshot !== "object") return { weeklyRemainingFraction: null, freshness: "unavailable" };
  const data = snapshot as { state?: unknown; fetchedAt?: unknown; accounts?: unknown };
  if (typeof data.fetchedAt !== "string" || !Array.isArray(data.accounts)) return { weeklyRemainingFraction: null, freshness: "unavailable" };
  const fetchedMs = Date.parse(data.fetchedAt);
  if (!Number.isFinite(fetchedMs)) return { weeklyRemainingFraction: null, freshness: "unavailable" };
  if (data.state !== "ok" && data.state !== "stale") return { weeklyRemainingFraction: null, freshness: "unavailable" };
  const age = now - fetchedMs;
  if (data.state === "stale" || age < 0 || age > 60_000) return { weeklyRemainingFraction: null, freshness: "stale" };
  const accounts = data.accounts.filter((a: any) => a && typeof a === "object" && a.provider === "openai-codex" && !a.disabled && !a.unavailable);
  if (accounts.length !== 1 || !Array.isArray(accounts[0]?.metrics)) return { weeklyRemainingFraction: null, freshness: "unavailable" };
  const weekly = accounts[0].metrics.filter((m: any) => m && typeof m === "object" && m.label === "Codex 7d");
  if (weekly.length !== 1 || weekly[0].kind !== "quota-window" || !["primary-window", "secondary-window"].includes(weekly[0].id)) return { weeklyRemainingFraction: null, freshness: "unavailable" };
  const remaining = weekly[0].remainingFraction;
  if (typeof remaining !== "number" || !Number.isFinite(remaining) || remaining < 0 || remaining > 1) return { weeklyRemainingFraction: null, freshness: "unavailable" };
  return { weeklyRemainingFraction: remaining, freshness: "fresh" };
}

export function normalizeWeeklyQuota(snapshot: unknown, now = Date.now(), threshold: number | null = null): WeeklyQuotaResult {
  const sample = parseWeeklyQuotaSample(snapshot, now);
  if (sample.freshness !== "fresh" || sample.weeklyRemainingFraction === null) {
    return unavailable(threshold, sample.freshness === "stale" ? "stale" : "unavailable",
      sample.freshness === "stale" && snapshot && typeof snapshot === "object" && typeof (snapshot as { fetchedAt?: unknown }).fetchedAt === "string"
        ? (snapshot as { fetchedAt: string }).fetchedAt : null);
  }
  const data = snapshot as { accounts: Array<{ metrics: Array<{ resetAt?: unknown }> }> };
  const account = data.accounts.filter((a: any) => a && typeof a === "object" && a.provider === "openai-codex" && !a.disabled && !a.unavailable)[0]!;
  const weekly = account.metrics.filter((m: any) => m && typeof m === "object" && m.label === "Codex 7d")[0]!;
  const resetAt = weekly.resetAt;
  return {
    weeklyRemainingPercent: Math.round(sample.weeklyRemainingFraction * 100),
    resetAt: typeof resetAt === "string" && Number.isFinite(Date.parse(resetAt)) ? resetAt : null,
    fetchedAt: (snapshot as { fetchedAt: string }).fetchedAt,
    freshness: "fresh",
    stop: !!threshold && sample.weeklyRemainingFraction <= threshold / 100,
    stopAtRemainingPercent: threshold,
  };
}

export function normalizeWeeklyQuotaSample(snapshot: unknown, now = Date.now()): WeeklyQuotaSample {
  return parseWeeklyQuotaSample(snapshot, now);
}

export async function readWeeklyQuota(loadSnapshot: () => Promise<unknown>, now?: number, threshold: number | null = null): Promise<WeeklyQuotaResult> {
  try { return normalizeWeeklyQuota(await loadSnapshot(), now ?? Date.now(), threshold); }
  catch { return unavailable(threshold); }
}

function validThreshold(value: unknown): value is number | null {
  return value === null || (typeof value === "number" && Number.isFinite(value) && value >= 0 && value <= 100);
}

export async function configureWeeklyQuotaPolicy(policyPath: string, requested?: number | null): Promise<number | null> {
  if (requested !== undefined) {
    if (!validThreshold(requested)) throw new Error("Invalid weekly quota cutoff");
    const temporaryPath = join(dirname(policyPath), `.${randomUUID()}.tmp`);
    try {
      await writeFile(temporaryPath, `${JSON.stringify({ stopAtRemainingPercent: requested })}\n`, { flag: "wx" });
      await rename(temporaryPath, policyPath);
    } catch (error) {
      await unlink(temporaryPath).catch(() => {});
      throw error;
    }
  }
  try {
    const policy = JSON.parse(await readFile(policyPath, "utf8"));
    if (!policy || typeof policy !== "object" || Array.isArray(policy)) throw new Error("Invalid weekly quota policy");
    const value = policy.stopAtRemainingPercent;
    if (value === undefined || value === null) return null;
    if (validThreshold(value)) return value;
    throw new Error("Invalid weekly quota policy");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
}

export async function readWeeklyQuotaWithPolicy(
  policyPath: string,
  requested: number | null | undefined,
  loadSnapshot: () => Promise<unknown>,
  now?: number,
): Promise<WeeklyQuotaResult> {
  let threshold: number | null;
  try { threshold = await configureWeeklyQuotaPolicy(policyPath, requested); }
  catch { return { ...unavailable(null), stop: true }; }
  return readWeeklyQuota(loadSnapshot, now, threshold);
}

export function formatQuotaCutoff(cutoff: number): string {
  return `${Number(cutoff.toFixed(2))}%`;
}

export function weeklyQuotaText(result: WeeklyQuotaResult): string {
  const cutoff = result.stopAtRemainingPercent === null
    ? (result.stop ? "unavailable" : "disabled")
    : formatQuotaCutoff(result.stopAtRemainingPercent);
  const usage = result.freshness === "fresh"
    ? `Codex 7d remaining: ${result.weeklyRemainingPercent}%`
    : `Weekly quota is ${result.freshness}`;
  const decision = result.stop ? "Stop unattended work." : result.freshness === "fresh"
    ? "Unattended work may continue." : "This tool does not require stopping.";
  return `${usage} (cutoff: ${cutoff}). ${decision}`;
}

export type QuotaWatchdogConfig = {
  stopAtRemainingPercent: number | null;
  periodicChecksEnabled: boolean;
  periodicCheckIntervalMinutes: number;
  hardWarningEnabled: boolean;
  hardWarningOffsetPercent: number;
  softWarningMessage: string;
  hardWarningMessage: string;
};

export const DEFAULT_QUOTA_WATCHDOG_CONFIG: QuotaWatchdogConfig = {
  stopAtRemainingPercent: null,
  periodicChecksEnabled: true,
  periodicCheckIntervalMinutes: 5,
  hardWarningEnabled: false,
  hardWarningOffsetPercent: 0,
  softWarningMessage: "Weekly quota is at or below its configured target. Do not start new work; finish the current safe unit and pause at the next safe boundary.",
  hardWarningMessage: "Weekly quota has reached the hard warning threshold. Do not start new work; finish or safely pause current work at the next safe boundary.",
};

export const HARD_STOP_SAFETY_MESSAGE = "Stop the current run safely as soon as possible. Do not start new work; pause at the next safe boundary.";

function hardStopMessage(message: string): string {
  return message.includes(HARD_STOP_SAFETY_MESSAGE) ? message : `${message}\n\n${HARD_STOP_SAFETY_MESSAGE}`;
}

const MAX_INTERVAL_MINUTES = 2_147_483_647 / 60_000;

function readConfigFields(value: unknown): Partial<QuotaWatchdogConfig> {
  if (!value || typeof value !== "object" || Array.isArray(value)) return {};
  const raw = value as Record<string, unknown>;
  const result: Partial<QuotaWatchdogConfig> = {};
  if (Object.hasOwn(raw, "stopAtRemainingPercent")) {
    if (!validThreshold(raw.stopAtRemainingPercent)) throw new Error("Invalid weekly quota cutoff");
    result.stopAtRemainingPercent = raw.stopAtRemainingPercent as number | null;
  }
  if (typeof raw.periodicChecksEnabled === "boolean") result.periodicChecksEnabled = raw.periodicChecksEnabled;
  if (typeof raw.periodicCheckIntervalMinutes === "number" && Number.isFinite(raw.periodicCheckIntervalMinutes)
    && raw.periodicCheckIntervalMinutes >= 0 && raw.periodicCheckIntervalMinutes <= MAX_INTERVAL_MINUTES) {
    result.periodicCheckIntervalMinutes = raw.periodicCheckIntervalMinutes;
  }
  if (typeof raw.hardWarningEnabled === "boolean") result.hardWarningEnabled = raw.hardWarningEnabled;
  if (typeof raw.hardWarningOffsetPercent === "number" && Number.isFinite(raw.hardWarningOffsetPercent)) {
    result.hardWarningOffsetPercent = -Math.abs(raw.hardWarningOffsetPercent);
  }
  if (typeof raw.softWarningMessage === "string" && raw.softWarningMessage.length > 0) result.softWarningMessage = raw.softWarningMessage;
  if (typeof raw.hardWarningMessage === "string" && raw.hardWarningMessage.length > 0) result.hardWarningMessage = raw.hardWarningMessage;
  return result;
}

function readLegacyTarget(value: unknown): Partial<QuotaWatchdogConfig> {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("Invalid legacy weekly quota policy");
  const raw = value as Record<string, unknown>;
  if (!Object.hasOwn(raw, "stopAtRemainingPercent")) return {};
  if (!validThreshold(raw.stopAtRemainingPercent)) throw new Error("Invalid legacy weekly quota cutoff");
  return { stopAtRemainingPercent: raw.stopAtRemainingPercent as number | null };
}

export function mergeQuotaWatchdogConfig(userValue: unknown, legacyProjectValue: unknown, projectValue: unknown): QuotaWatchdogConfig {
  return {
    ...DEFAULT_QUOTA_WATCHDOG_CONFIG,
    ...readConfigFields(userValue),
    ...readLegacyTarget(legacyProjectValue),
    ...readConfigFields(projectValue),
  };
}

export function createQuotaTargetMutationGuard(): {
  begin(): () => void;
  run<T>(operation: () => Promise<T>): Promise<T>;
  revision(): number;
  canApply(revision: number): boolean;
} {
  let revision = 0;
  let writesInFlight = 0;
  const begin = () => {
    revision++;
    writesInFlight++;
    let finished = false;
    return () => {
      if (finished) return;
      finished = true;
      writesInFlight--;
    };
  };
  return {
    begin,
    async run<T>(operation: () => Promise<T>): Promise<T> {
      const finish = begin();
      try { return await operation(); }
      finally { finish(); }
    },
    revision: () => revision,
    canApply: (expectedRevision) => writesInFlight === 0 && revision === expectedRevision,
  };
}

export function quotaWatchdogConfigPaths(agentDir: string, cwd: string): { userPath: string; projectPath: string; legacyPath: string } {
  const absoluteCwd = resolve(cwd);
  const projectHash = createHash("sha256").update(absoluteCwd).digest("hex");
  return {
    userPath: join(agentDir, "quota-watchdog.json"),
    projectPath: join(agentDir, "quota-watchdog", "projects", `${projectHash}.json`),
    legacyPath: join(absoluteCwd, ".pi", "weekly-quota.json"),
  };
}

async function readConfigFile(path: string): Promise<unknown> {
  try {
    return JSON.parse(await readFile(path, "utf8"));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return {};
    throw error;
  }
}

export async function readQuotaWatchdogConfig(agentDir: string, cwd: string): Promise<{
  config: QuotaWatchdogConfig;
  userPath: string;
  projectPath: string;
  legacyPath: string;
}> {
  const paths = quotaWatchdogConfigPaths(agentDir, cwd);
  const [userValue, projectValue] = await Promise.all([readConfigFile(paths.userPath), readConfigFile(paths.projectPath)]);
  const userSettings = readConfigFields(userValue);
  const projectSettings = readConfigFields(projectValue);
  let legacySettings: Partial<QuotaWatchdogConfig> = {};
  try {
    legacySettings = readLegacyTarget(await readConfigFile(paths.legacyPath));
  } catch (error) {
    if (projectSettings.stopAtRemainingPercent === undefined) throw error;
  }
  const config = {
    ...DEFAULT_QUOTA_WATCHDOG_CONFIG,
    ...userSettings,
    ...legacySettings,
    ...projectSettings,
  };
  return { config, userPath: paths.userPath, projectPath: paths.projectPath, legacyPath: paths.legacyPath };
}

async function updateProjectQuotaConfig(agentDir: string, cwd: string, updates: Record<string, unknown>): Promise<string> {
  const { projectPath } = quotaWatchdogConfigPaths(agentDir, cwd);
  const existing = await readConfigFile(projectPath);
  if (!existing || typeof existing !== "object" || Array.isArray(existing)) throw new Error("Invalid quota watchdog configuration");
  const local = { ...(existing as Record<string, unknown>), ...updates };
  if (Object.hasOwn(local, "hardWarningOffsetPercent")) {
    const offset = local.hardWarningOffsetPercent;
    if (typeof offset !== "number" || !Number.isFinite(offset)) throw new Error("Invalid hard warning offset");
    local.hardWarningOffsetPercent = -Math.abs(offset);
  }
  await mkdir(dirname(projectPath), { recursive: true });
  const temporaryPath = join(dirname(projectPath), `.${randomUUID()}.tmp`);
  try {
    await writeFile(temporaryPath, `${JSON.stringify(local)}\n`, { flag: "wx" });
    await rename(temporaryPath, projectPath);
  } catch (error) {
    await unlink(temporaryPath).catch(() => {});
    throw error;
  }
  return projectPath;
}

export async function setProjectQuotaTarget(agentDir: string, cwd: string, target: number | null): Promise<string> {
  if (!validThreshold(target)) throw new Error("Invalid weekly quota cutoff");
  return updateProjectQuotaConfig(agentDir, cwd, { stopAtRemainingPercent: target });
}

export async function setProjectHardStopEnabled(agentDir: string, cwd: string, enabled: boolean): Promise<string> {
  if (typeof enabled !== "boolean") throw new Error("Invalid hard-stop setting");
  return updateProjectQuotaConfig(agentDir, cwd, { hardWarningEnabled: enabled });
}

export async function setProjectHardWarningOffset(agentDir: string, cwd: string, offset: number): Promise<string> {
  if (typeof offset !== "number" || !Number.isFinite(offset)) throw new Error("Invalid hard warning offset");
  return updateProjectQuotaConfig(agentDir, cwd, { hardWarningOffsetPercent: offset });
}

export async function readQuotaWatchdogResult(
  agentDir: string,
  cwd: string,
  requestedTarget: number | null | undefined,
  loadSnapshot: () => Promise<unknown>,
  now?: number,
): Promise<WeeklyQuotaResult> {
  try {
    if (requestedTarget !== undefined) await setProjectQuotaTarget(agentDir, cwd, requestedTarget);
    const { config } = await readQuotaWatchdogConfig(agentDir, cwd);
    return readWeeklyQuota(loadSnapshot, now, config.stopAtRemainingPercent);
  } catch {
    return { ...unavailable(null), stop: true };
  }
}

export async function readWeeklyQuotaSample(loadSnapshot: () => Promise<unknown>, now?: number): Promise<WeeklyQuotaSample> {
  try {
    const snapshot = await loadSnapshot();
    return normalizeWeeklyQuotaSample(snapshot, now ?? Date.now());
  } catch {
    return { weeklyRemainingFraction: null, freshness: "unavailable" };
  }
}

export type QuotaAdvisory = { kind: "soft" | "hard"; message: string };
export type QuotaWatchdogState = {
  policyKey: string | undefined;
  softWarned: boolean;
  hardWarned: boolean;
  hardStopGrace: { startedAt: number; intervalMs: number; runGeneration: number; completed: boolean } | undefined;
  pendingAdvisory: QuotaAdvisory | undefined;
};

export function createQuotaWatchdogState(): QuotaWatchdogState {
  return { policyKey: undefined, softWarned: false, hardWarned: false, hardStopGrace: undefined, pendingAdvisory: undefined };
}

export function takePendingQuotaAdvisory(state: QuotaWatchdogState): { state: QuotaWatchdogState; advisory: QuotaAdvisory | undefined } {
  if (!state.pendingAdvisory) return { state, advisory: undefined };
  return { state: { ...state, pendingAdvisory: undefined }, advisory: state.pendingAdvisory };
}

export function transitionQuotaWatchdog(
  state: QuotaWatchdogState,
  sample: WeeklyQuotaSample,
  config: QuotaWatchdogConfig,
  now = Date.now(),
  intervalMs = config.periodicCheckIntervalMinutes * 60_000,
  runGeneration?: number,
): { state: QuotaWatchdogState; notification: QuotaAdvisory | undefined } {
  const policyKey = JSON.stringify([config.stopAtRemainingPercent, config.hardWarningEnabled, config.hardWarningOffsetPercent]);
  let next = state;
  if (state.policyKey !== policyKey) {
    next = { policyKey, softWarned: false, hardWarned: false, hardStopGrace: undefined, pendingAdvisory: undefined };
  }
  if (!config.hardWarningEnabled || !config.periodicChecksEnabled || config.periodicCheckIntervalMinutes === 0
    || !config.stopAtRemainingPercent) {
    next = { ...next, hardStopGrace: undefined };
  }
  if (sample.freshness !== "fresh" || sample.weeklyRemainingFraction === null || !config.stopAtRemainingPercent) {
    return { state: next, notification: undefined };
  }

  const remainingFraction = sample.weeklyRemainingFraction;
  const targetFraction = config.stopAtRemainingPercent / 100;
  const hardThresholdFraction = (config.stopAtRemainingPercent - Math.abs(config.hardWarningOffsetPercent)) / 100;
  if (remainingFraction > targetFraction) {
    next = { ...next, softWarned: false, hardWarned: false, hardStopGrace: undefined, pendingAdvisory: undefined };
  } else if (config.hardWarningEnabled && remainingFraction > hardThresholdFraction) {
    next = { ...next, hardWarned: false, hardStopGrace: undefined };
    if (next.pendingAdvisory?.kind === "hard") next = { ...next, pendingAdvisory: undefined };
  }

  const atHardThreshold = config.hardWarningEnabled && remainingFraction <= hardThresholdFraction;
  if (atHardThreshold && !next.hardWarned) {
    const hardStopGrace = runGeneration !== undefined && config.periodicChecksEnabled && intervalMs > 0
      ? { startedAt: now, intervalMs, runGeneration, completed: false }
      : undefined;
    const advisory = { kind: "hard" as const, message: hardStopMessage(config.hardWarningMessage) };
    return {
      state: { ...next, softWarned: true, hardWarned: true, hardStopGrace, pendingAdvisory: advisory },
      notification: advisory,
    };
  }
  if (remainingFraction <= targetFraction && !next.softWarned) {
    const advisory = { kind: "soft" as const, message: config.softWarningMessage };
    return { state: { ...next, softWarned: true, pendingAdvisory: advisory }, notification: advisory };
  }
  return { state: next, notification: undefined };
}

export async function readPeriodicQuotaSample(
  config: QuotaWatchdogConfig,
  loadSnapshot: () => Promise<unknown>,
  now?: number,
): Promise<WeeklyQuotaSample | undefined> {
  if (!config.periodicChecksEnabled || config.periodicCheckIntervalMinutes === 0 || !config.stopAtRemainingPercent) return undefined;
  return readWeeklyQuotaSample(loadSnapshot, now);
}

export function applyPeriodicQuotaSample(
  currentState: QuotaWatchdogState,
  sample: WeeklyQuotaSample,
  currentConfig: QuotaWatchdogConfig,
  policyKeyAtFetch: string | undefined,
  now = Date.now(),
  intervalMs = currentConfig.periodicCheckIntervalMinutes * 60_000,
  runGeneration?: number,
): { state: QuotaWatchdogState; notification: QuotaAdvisory | undefined; abort: boolean } {
  if (currentState.policyKey !== policyKeyAtFetch) return { state: currentState, notification: undefined, abort: false };
  const stateForCurrentPolicy = transitionQuotaWatchdog(
    currentState,
    { weeklyRemainingFraction: null, freshness: "unavailable" },
    currentConfig,
    now,
    intervalMs,
  ).state;
  if (stateForCurrentPolicy.policyKey !== policyKeyAtFetch) {
    return { state: stateForCurrentPolicy, notification: undefined, abort: false };
  }
  const transition = transitionQuotaWatchdog(currentState, sample, currentConfig, now, intervalMs, runGeneration);
  const grace = transition.state.hardStopGrace;
  if (!grace || grace.completed) return { ...transition, abort: false };
  if (runGeneration === undefined || grace.runGeneration !== runGeneration) {
    return {
      ...transition,
      state: { ...transition.state, hardStopGrace: { ...grace, completed: true } },
      abort: false,
    };
  }
  if (now - grace.startedAt < grace.intervalMs) return { ...transition, abort: false };
  return {
    ...transition,
    state: { ...transition.state, hardStopGrace: { ...grace, completed: true } },
    abort: true,
  };
}

export function startPeriodicQuotaChecks(
  intervalMs: number,
  check: () => Promise<void>,
  scheduler: Pick<typeof globalThis, "setInterval" | "clearInterval"> = globalThis,
): () => void {
  if (!Number.isFinite(intervalMs) || intervalMs <= 0 || intervalMs > 2_147_483_647) return () => {};
  let stopped = false;
  let inFlight = false;
  const timer = scheduler.setInterval(() => {
    if (stopped || inFlight) return;
    inFlight = true;
    void Promise.resolve().then(check).catch(() => {}).finally(() => { inFlight = false; });
  }, intervalMs);
  return () => {
    if (stopped) return;
    stopped = true;
    scheduler.clearInterval(timer);
  };
}
