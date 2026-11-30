import { defineTool, getAgentDir, type ExtensionAPI, type ExtensionContext } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import {
  applyPeriodicQuotaSample,
  createQuotaTargetMutationGuard,
  createQuotaWatchdogState,
  formatQuotaCutoff,
  readQuotaWatchdogConfig,
  readQuotaWatchdogResult,
  readPeriodicQuotaSample,
  setProjectHardStopEnabled,
  setProjectHardWarningOffset,
  setProjectQuotaTarget,
  startPeriodicQuotaChecks,
  takePendingQuotaAdvisory,
  transitionQuotaWatchdog,
  weeklyQuotaText,
  type QuotaWatchdogState,
} from "../weekly-quota-core.ts";

const resultSchema = Type.Object({
  weeklyRemainingPercent: Type.Union([Type.Number(), Type.Null()]),
  resetAt: Type.Union([Type.String(), Type.Null()]),
  fetchedAt: Type.Union([Type.String(), Type.Null()]),
  freshness: Type.Union([Type.Literal("fresh"), Type.Literal("stale"), Type.Literal("unavailable")]),
  stop: Type.Boolean(),
  stopAtRemainingPercent: Type.Union([Type.Number(), Type.Null()]),
});

function packageFile(relativePath: string): string {
  return pathToFileURL(join(getAgentDir(), "npm", "node_modules", "@wayner6", "pi-usage", relativePath)).href;
}

async function loadSnapshot(ctx: ExtensionContext): Promise<unknown> {
  const [{ ProviderUsageController }, { loadConfig }] = await Promise.all([
    import(packageFile("src/modules/provider/controller.ts")),
    import(packageFile("src/core/config.ts")),
  ]);
  if (typeof ProviderUsageController !== "function" || typeof loadConfig !== "function") {
    throw new Error("Installed pi-usage has an incompatible private API");
  }
  const config = await loadConfig();
  if (!config?.adapters?.openaiCodex || !config?.refresh) {
    throw new Error("Installed pi-usage returned an incompatible configuration");
  }
  const controller = new ProviderUsageController(config);
  const target = await controller.target(ctx, "openai-codex");
  return controller.fetchTarget(target);
}

function applyConfigToState(state: QuotaWatchdogState, config: Awaited<ReturnType<typeof readQuotaWatchdogConfig>>["config"]): QuotaWatchdogState {
  return transitionQuotaWatchdog(state, { weeklyRemainingFraction: null, freshness: "unavailable" }, config).state;
}

export default function (pi: ExtensionAPI) {
  let watchdogState = createQuotaWatchdogState();
  let stopPeriodicChecks: (() => void) | undefined;
  let sessionActive = false;
  let lifecycleGeneration = 0;
  let runGeneration = 0;
  let activeRunGeneration: number | undefined;
  const targetMutations = createQuotaTargetMutationGuard();
  const agentDir = () => getAgentDir();

  const tool = defineTool({
    name: "quota_watchdog",
    label: "Weekly quota",
    description: "Read the OpenAI Codex 7-day quota. An explicitly authorized human may set the stop threshold (0 disables; 1–100%).",
    promptSnippet: "Check the local OpenAI Codex weekly quota before autonomous work batches.",
    parameters: Type.Object({ setStopAtRemainingPercent: Type.Optional(Type.Union([Type.Number(), Type.Null()])) }),
    outputSchema: resultSchema,
    async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
      const readResult = async () => {
        const result = await readQuotaWatchdogResult(
          agentDir(),
          ctx.cwd,
          params.setStopAtRemainingPercent,
          () => loadSnapshot(ctx),
        );
        try {
          const { config } = await readQuotaWatchdogConfig(agentDir(), ctx.cwd);
          watchdogState = applyConfigToState(watchdogState, config);
        } catch {
          // The manual result already reports an unavailable configuration.
        }
        return result;
      };
      const result = params.setStopAtRemainingPercent === undefined
        ? await readResult()
        : await targetMutations.run(readResult);
      return { content: [{ type: "text", text: weeklyQuotaText(result) }], details: result, structuredContent: result };
    },
  });
  pi.registerTool(tool);

  pi.on("agent_start", () => {
    activeRunGeneration = ++runGeneration;
  });

  pi.on("agent_end", () => {
    activeRunGeneration = undefined;
  });

  pi.on("session_start", async (_event, ctx) => {
    stopPeriodicChecks?.();
    stopPeriodicChecks = undefined;
    activeRunGeneration = undefined;
    sessionActive = true;
    const generation = ++lifecycleGeneration;
    try {
      const { config } = await readQuotaWatchdogConfig(agentDir(), ctx.cwd);
      if (!sessionActive || generation !== lifecycleGeneration) return;
      watchdogState = applyConfigToState(watchdogState, config);
      const intervalMs = config.periodicCheckIntervalMinutes * 60_000;
      if (!config.periodicChecksEnabled || intervalMs === 0) return;
      stopPeriodicChecks = startPeriodicQuotaChecks(intervalMs, async () => {
        if (!sessionActive || generation !== lifecycleGeneration) return;
        const mutationRevision = targetMutations.revision();
        if (!targetMutations.canApply(mutationRevision)) return;
        const latest = await readQuotaWatchdogConfig(agentDir(), ctx.cwd);
        if (!sessionActive || generation !== lifecycleGeneration || !targetMutations.canApply(mutationRevision)) return;
        if (!latest.config.periodicChecksEnabled || latest.config.periodicCheckIntervalMinutes === 0) {
          watchdogState = applyConfigToState(watchdogState, latest.config);
          stopPeriodicChecks?.();
          stopPeriodicChecks = undefined;
          return;
        }
        watchdogState = applyConfigToState(watchdogState, latest.config);
        const policyKeyAtFetch = watchdogState.policyKey;
        const sample = await readPeriodicQuotaSample(latest.config, () => loadSnapshot(ctx));
        if (!sessionActive || generation !== lifecycleGeneration || !sample
          || !targetMutations.canApply(mutationRevision)) return;
        const transition = applyPeriodicQuotaSample(
          watchdogState,
          sample,
          latest.config,
          policyKeyAtFetch,
          performance.now(),
          intervalMs,
          ctx.isIdle() ? undefined : activeRunGeneration,
        );
        watchdogState = transition.state;
        if (transition.notification?.kind === "hard" && ctx.hasUI) {
          ctx.ui.notify(transition.notification.message, "warning");
        }
        if (transition.abort && sessionActive && generation === lifecycleGeneration && targetMutations.canApply(mutationRevision)) {
          ctx.abort();
        }
      });
    } catch {
      if (sessionActive && generation === lifecycleGeneration && ctx.hasUI) {
        ctx.ui.notify("Quota watchdog settings could not be read; periodic checks are disabled.", "error");
      }
    }
  });

  pi.on("session_shutdown", async () => {
    sessionActive = false;
    lifecycleGeneration++;
    stopPeriodicChecks?.();
    stopPeriodicChecks = undefined;
    activeRunGeneration = undefined;
    watchdogState = createQuotaWatchdogState();
  });

  pi.on("context", async (event) => {
    if (!sessionActive) return;
    const delivery = takePendingQuotaAdvisory(watchdogState);
    watchdogState = delivery.state;
    if (!delivery.advisory) return;
    return {
      messages: [...event.messages, {
        role: "user" as const,
        content: `[Quota watchdog ${delivery.advisory.kind} advisory] ${delivery.advisory.message}`,
        timestamp: Date.now(),
      }],
    };
  });

  pi.registerCommand("quota-watchdog", {
    description: "Show or change the quota cutoff and hard-stop setting",
    getArgumentCompletions: (prefix) => {
      const normalizedPrefix = prefix.trimStart();
      const options = ["status", "clear", "set", "hard-stop on", "hard-stop off", "hard-stop-offset"];
      const candidates = options
        .filter((value) => value.startsWith(normalizedPrefix))
        .map((value) => ({ value, label: value }));
      return candidates.length > 0 ? candidates : null;
    },
    handler: async (args, ctx) => {
      const input = args.trim();
      let requested: number | null | undefined;
      let requestedHardStop: boolean | undefined;
      let requestedOffset: number | undefined;
      if (input === "" || input === "status") requested = undefined;
      else if (input === "clear") requested = null;
      else if (input === "hard-stop on") requestedHardStop = true;
      else if (input === "hard-stop off") requestedHardStop = false;
      else {
        const match = /^(set|hard-stop-offset)\s+(.+)$/.exec(input);
        const value = match?.[2] ?? (/^[+\-.\d]/.test(input) ? input : undefined);
        if (value === undefined) {
          ctx.ui.notify("Usage: /quota-watchdog [status | <0–100> (0 disables) | set <0–100> | clear | hard-stop on | hard-stop off | hard-stop-offset <0–100>]", "error");
          return;
        }
        const offsetInput = match?.[1] === "hard-stop-offset";
        const parsed = /^(?:[+-]?(?:\d+(?:\.\d+)?|\.\d+))$/.test(value) ? Number(value) : NaN;
        if (!Number.isFinite(parsed) || (offsetInput ? Math.abs(parsed) > 100 : parsed < 0 || parsed > 100)) {
          ctx.ui.notify(offsetInput ? "Hard-stop offset must be a number with magnitude at most 100." : "Value must be a number from 0 to 100 (0 disables the quota target).", "error"); return;
        }
        if (offsetInput) requestedOffset = parsed;
        else requested = parsed;
      }
      const updateSettings = async () => {
        if (requested !== undefined) await setProjectQuotaTarget(agentDir(), ctx.cwd, requested);
        if (requestedHardStop !== undefined) await setProjectHardStopEnabled(agentDir(), ctx.cwd, requestedHardStop);
        if (requestedOffset !== undefined) await setProjectHardWarningOffset(agentDir(), ctx.cwd, requestedOffset);
        const { config, projectPath } = await readQuotaWatchdogConfig(agentDir(), ctx.cwd);
        watchdogState = applyConfigToState(watchdogState, config);
        const cutoff = config.stopAtRemainingPercent;
        const hardStop = config.hardWarningEnabled ? "enabled" : "disabled";
        const offset = Number(config.hardWarningOffsetPercent.toPrecision(12));
        const threshold = cutoff === null ? null : Number((cutoff + config.hardWarningOffsetPercent).toPrecision(12));
        const hardThreshold = threshold === null
          ? "unavailable (no quota threshold)"
          : `${threshold}%${threshold < 0 ? " (unreachable)" : ""}`;
        ctx.ui.notify(
          `Quota threshold: ${cutoff === null ? "unavailable (no quota threshold)" : formatQuotaCutoff(cutoff)}; hard-stop offset: ${offset} percentage points; hard stop: ${hardStop}\nHard threshold: ${hardThreshold}\nProject settings: ${projectPath}`,
          "info",
        );
      };
      try {
        if (requested === undefined && requestedHardStop === undefined && requestedOffset === undefined) await updateSettings();
        else await targetMutations.run(updateSettings);
      } catch {
        ctx.ui.notify("Could not read or update the quota watchdog settings.", "error");
      }
    },
  });
}
