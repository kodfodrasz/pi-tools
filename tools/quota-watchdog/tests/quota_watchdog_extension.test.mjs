import test from "node:test";
import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { readQuotaWatchdogConfig } from "../.pi/weekly-quota-core.ts";

const extensionRuntime = `data:text/javascript,${encodeURIComponent(`
  export const defineTool = (tool) => tool;
  export const getAgentDir = () => globalThis.__quotaWatchdogTestAgentDir;
`)}`;
const typeboxRuntime = `data:text/javascript,${encodeURIComponent(`
  export const Type = new Proxy({}, { get: () => (...args) => ({}) });
`)}`;
const usageControllerRuntime = `data:text/javascript,${encodeURIComponent(`
  export class ProviderUsageController {
    constructor(config) { this.config = config; }
    async target() { return {}; }
    async fetchTarget() { return globalThis.__quotaWatchdogTestSnapshot; }
  }
`)}`;
const usageConfigRuntime = `data:text/javascript,${encodeURIComponent(`
  export async function loadConfig() {
    return { adapters: { openaiCodex: {} }, refresh: {} };
  }
`)}`;

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === "@earendil-works/pi-coding-agent") return { url: extensionRuntime, shortCircuit: true };
    if (specifier === "typebox") return { url: typeboxRuntime, shortCircuit: true };
    if (specifier.endsWith("/src/modules/provider/controller.ts")) return { url: usageControllerRuntime, shortCircuit: true };
    if (specifier.endsWith("/src/core/config.ts")) return { url: usageConfigRuntime, shortCircuit: true };
    return nextResolve(specifier, context);
  },
});

const quotaSnapshot = (remainingFraction, now) => ({
  state: "ok",
  fetchedAt: new Date(now).toISOString(),
  accounts: [{
    provider: "openai-codex",
    metrics: [{ kind: "quota-window", id: "secondary-window", label: "Codex 7d", remainingFraction }],
  }],
});

async function flushUntil(predicate) {
  for (let attempt = 0; attempt < 100; attempt++) {
    if (await predicate()) return;
    await new Promise(setImmediate);
  }
  assert.fail("extension check did not finish");
}

test("runtime hard-stop command is run-scoped and never escalates to an idle or replacement run", async () => {
  const root = await mkdtemp(join(tmpdir(), "quota-watchdog-extension-"));
  const agentDir = join(root, "agent");
  const cwd = join(root, "project");
  const oldAgentDir = globalThis.__quotaWatchdogTestAgentDir;
  const oldSnapshot = globalThis.__quotaWatchdogTestSnapshot;
  const originalSetInterval = globalThis.setInterval;
  const originalClearInterval = globalThis.clearInterval;
  const originalNow = Date.now;
  const originalPerformance = globalThis.performance;
  let now = 1_000;
  let monotonicNow = 0;
  Date.now = () => now;
  globalThis.performance = { now: () => monotonicNow };
  globalThis.__quotaWatchdogTestAgentDir = agentDir;
  globalThis.__quotaWatchdogTestSnapshot = quotaSnapshot(0.4, now);

  try {
    await mkdir(agentDir, { recursive: true });
    await mkdir(cwd, { recursive: true });
    await writeFile(join(agentDir, "quota-watchdog.json"), JSON.stringify({
      stopAtRemainingPercent: 40,
      periodicCheckIntervalMinutes: 1,
      hardWarningEnabled: false,
    }));

    let intervalTick;
    let intervalSchedules = 0;
    globalThis.setInterval = (callback, intervalMs) => {
      intervalTick = callback;
      intervalSchedules++;
      assert.equal(intervalMs, 60_000);
      return 19;
    };
    globalThis.clearInterval = (handle) => assert.equal(handle, 19);

    const { default: registerExtension } = await import(pathToFileURL(
      join(import.meta.dirname, "../.pi/extensions/quota-watchdog.ts"),
    ).href);
    const handlers = new Map();
    let command;
    let completeArguments;
    const pi = {
      registerTool() {},
      on(name, handler) { handlers.set(name, handler); },
      registerCommand(name, definition) {
        assert.equal(name, "quota-watchdog");
        command = definition.handler;
        completeArguments = definition.getArgumentCompletions;
      },
    };
    registerExtension(pi);

    assert.deepEqual(completeArguments("").map((item) => item.value), ["status", "clear", "set", "hard-stop on", "hard-stop off", "hard-stop-offset"]);
    assert.deepEqual(completeArguments("   ").map((item) => item.value), ["status", "clear", "set", "hard-stop on", "hard-stop off", "hard-stop-offset"]);
    assert.deepEqual(completeArguments(" sta").map((item) => item.value), ["status"]);
    assert.deepEqual(completeArguments("sta").map((item) => item.value), ["status"]);
    assert.deepEqual(completeArguments("hard-stop ").map((item) => item.value), ["hard-stop on", "hard-stop off"]);
    assert.deepEqual(completeArguments("hard-stop-o").map((item) => item.value), ["hard-stop-offset"]);
    assert.equal(completeArguments("hard-stop-offset "), null);
    let idle = false;
    let aborts = 0;
    const notifications = [];
    const ctx = {
      cwd,
      hasUI: true,
      ui: { notify: (message) => notifications.push(message) },
      isIdle: () => { completedChecks++; return idle; },
      abort: () => { aborts++; },
    };
    await handlers.get("session_start")({ type: "session_start" }, ctx);
    assert.equal(intervalSchedules, 1);
    let completedChecks = 0;
    const runTick = async () => {
      const before = completedChecks;
      intervalTick();
      await flushUntil(() => completedChecks > before);
      await new Promise(setImmediate);
    };

    await command("hard-stop-offset 5.25", ctx);
    let offsetSettings = await readQuotaWatchdogConfig(agentDir, cwd);
    assert.equal(offsetSettings.config.hardWarningOffsetPercent, -5.25);
    const expectedStatus = `Quota threshold: 40%; hard-stop offset: -5.25 percentage points; hard stop: disabled\nHard threshold: 34.75%\nProject settings: ${offsetSettings.projectPath}`;
    assert.equal(notifications.at(-1), expectedStatus);
    const rawSettings = JSON.parse(await readFile(offsetSettings.projectPath, "utf8"));
    assert.equal(rawSettings.hardWarningOffsetPercent, -5.25);
    await command("status", ctx);
    assert.equal(notifications.at(-1), expectedStatus);
    const projectSettingsPath = offsetSettings.projectPath;
    const projectSettings = JSON.parse(await readFile(projectSettingsPath, "utf8"));
    assert.equal(projectSettings.hardWarningEnabled, undefined);
    await command("set .5", ctx);
    assert.equal((await readQuotaWatchdogConfig(agentDir, cwd)).config.stopAtRemainingPercent, 0.5);
    await command("40", ctx);
    await command("hard-stop-offset .5", ctx);
    assert.equal((await readQuotaWatchdogConfig(agentDir, cwd)).config.hardWarningOffsetPercent, -0.5);
    await command("hard-stop-offset 2.5", ctx);
    offsetSettings = await readQuotaWatchdogConfig(agentDir, cwd);
    assert.equal(offsetSettings.config.hardWarningOffsetPercent, -2.5);
    const beforeInvalidOffset = await readFile(projectSettingsPath, "utf8");
    await command("hard-stop-offset nope", ctx);
    assert.match(notifications.at(-1), /Hard-stop offset must be a number with magnitude at most 100/);
    assert.equal(await readFile(projectSettingsPath, "utf8"), beforeInvalidOffset);
    await command("hard-stop-offset -1", ctx);
    assert.equal((await readQuotaWatchdogConfig(agentDir, cwd)).config.hardWarningOffsetPercent, -1);
    await command("hard-stop-offset -100", ctx);
    assert.equal((await readQuotaWatchdogConfig(agentDir, cwd)).config.hardWarningOffsetPercent, -100);
    const beforeTooLargeOffset = await readFile(projectSettingsPath, "utf8");
    await command("hard-stop-offset -100.1", ctx);
    assert.match(notifications.at(-1), /Hard-stop offset must be a number with magnitude at most 100/);
    assert.equal(await readFile(projectSettingsPath, "utf8"), beforeTooLargeOffset);
    await command("hard-stop-offset 100.1", ctx);
    assert.match(notifications.at(-1), /Hard-stop offset must be a number with magnitude at most 100/);
    await command("set 100.1", ctx);
    assert.match(notifications.at(-1), /Value must be a number from 0 to 100/);
    await command("set -1", ctx);
    assert.match(notifications.at(-1), /Value must be a number from 0 to 100/);
    assert.equal(await readFile(projectSettingsPath, "utf8"), beforeTooLargeOffset);

    await command("hard-stop-offset 2.5", ctx);
    await command("hard-stop on", ctx);
    assert.match(notifications.at(-1), /hard-stop offset: -2.5 percentage points; hard stop: enabled\nHard threshold: 37.5%/);
    await command("hard-stop-offset 35", ctx);
    assert.match(notifications.at(-1), /hard-stop offset: -35 percentage points; hard stop: enabled\nHard threshold: 5%/);
    assert.equal((await readQuotaWatchdogConfig(agentDir, cwd)).config.hardWarningEnabled, true);
    await command("hard-stop-offset 0", ctx);
    assert.match(notifications.at(-1), /hard-stop offset: 0 percentage points; hard stop: enabled\nHard threshold: 40%/);
    const enabledConfig = await readQuotaWatchdogConfig(agentDir, cwd);
    assert.equal(enabledConfig.config.stopAtRemainingPercent, 40);
    assert.equal(enabledConfig.config.hardWarningEnabled, true);
    assert.equal(enabledConfig.config.periodicChecksEnabled, true);
    assert.equal(enabledConfig.config.periodicCheckIntervalMinutes, 1);
    handlers.get("agent_start")({ type: "agent_start" }, ctx);
    now = 2_000;
    globalThis.__quotaWatchdogTestSnapshot = quotaSnapshot(0.4, now);
    await runTick();
    assert.ok(notifications.some((message) => message.includes("Stop the current run safely as soon as possible")));
    assert.equal(aborts, 0);
    const contextHandler = handlers.get("context");
    const delivered = await contextHandler({ messages: [] });
    assert.equal(delivered.messages.length, 1);
    assert.match(delivered.messages[0].content, /Stop the current run safely as soon as possible/);
    assert.equal(await contextHandler({ messages: [] }), undefined);

    handlers.get("agent_end")({ type: "agent_end", messages: [] }, ctx);
    handlers.get("agent_start")({ type: "agent_start" }, ctx);
    now = 62_000;
    monotonicNow = 60_000;
    globalThis.__quotaWatchdogTestSnapshot = quotaSnapshot(0.4, now);
    await runTick();
    assert.equal(aborts, 0);
    now = 122_000;
    monotonicNow = 120_000;
    globalThis.__quotaWatchdogTestSnapshot = quotaSnapshot(0.4, now);
    await runTick();
    assert.equal(aborts, 0);

    await command("hard-stop off", ctx);
    assert.match(notifications.at(-1), /hard stop: disabled/);
    assert.equal(intervalSchedules, 1);
    now = 182_000;
    monotonicNow = 180_000;
    globalThis.__quotaWatchdogTestSnapshot = quotaSnapshot(0.4, now);
    await runTick();
    const offDelivery = await contextHandler({ messages: [] });
    assert.ok(offDelivery);
    assert.equal(aborts, 0);
    assert.doesNotMatch(offDelivery.messages[0].content, /Stop the current run safely as soon as possible/);

    await command("hard-stop on", ctx);
    assert.equal(intervalSchedules, 1);
    now = 183_000;
    monotonicNow = 181_000;
    globalThis.__quotaWatchdogTestSnapshot = quotaSnapshot(0.4, now);
    await runTick();
    assert.equal(notifications.filter((message) => message.includes("Stop the current run safely as soon as possible")).length, 2);

    handlers.get("agent_end")({ type: "agent_end", messages: [] }, ctx);
    idle = true;
    now = 184_000;
    monotonicNow = 182_000;
    globalThis.__quotaWatchdogTestSnapshot = quotaSnapshot(0.41, now);
    await runTick();
    now = 185_000;
    monotonicNow = 183_000;
    globalThis.__quotaWatchdogTestSnapshot = quotaSnapshot(0.4, now);
    await runTick();
    assert.equal(notifications.filter((message) => message.includes("Stop the current run safely as soon as possible")).length, 3);
    handlers.get("agent_start")({ type: "agent_start" }, ctx);
    idle = false;
    now = 245_000;
    monotonicNow = 243_000;
    globalThis.__quotaWatchdogTestSnapshot = quotaSnapshot(0.4, now);
    await runTick();
    assert.equal(aborts, 0);
    await handlers.get("session_shutdown")({ type: "session_shutdown" }, ctx);
  } finally {
    globalThis.setInterval = originalSetInterval;
    globalThis.clearInterval = originalClearInterval;
    Date.now = originalNow;
    globalThis.performance = originalPerformance;
    if (oldAgentDir === undefined) delete globalThis.__quotaWatchdogTestAgentDir;
    else globalThis.__quotaWatchdogTestAgentDir = oldAgentDir;
    if (oldSnapshot === undefined) delete globalThis.__quotaWatchdogTestSnapshot;
    else globalThis.__quotaWatchdogTestSnapshot = oldSnapshot;
    await rm(root, { recursive: true, force: true });
  }
});
