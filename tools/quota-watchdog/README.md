# Quota watchdog

The quota tool reads the OpenAI Codex 7-day usage window. With a configured target, the extension checks quota during a Pi session. Reaching the target queues an advisory not to start new work. An optional hard stop is disabled by default; when enabled, reaching its hard threshold warns Pi to stop safely and gives the same active Pi run one check interval before aborting it if it is still active. A target of `0` is treated as disabled (no restriction), the same as `null`.

## Settings

Settings are JSON objects merged field by field in this order: built-in defaults, user settings, the legacy project cutoff, then the new project settings. The user file is:

```text
<getAgentDir()>/quota-watchdog.json
```

The existing project cutoff remains a read-only fallback at:

```text
<ctx.cwd>/.pi/weekly-quota.json
```

Only its `stopAtRemainingPercent` field is read. The new project settings file is:

```text
<getAgentDir()>/quota-watchdog/projects/<sha256-of-absolute-ctx.cwd>.json
```

User and new project settings are outside the Git working tree. `/quota-watchdog status` displays the effective quota threshold and normalized signed hard-stop offset on line one, the hard threshold on line two, and the project settings path on line three. The hard threshold is shown even while hard stop is disabled; it is unavailable without a quota threshold, and marked unreachable when negative. `/quota-watchdog <0–100>` and `/quota-watchdog clear` keep their existing target-setting behavior and write only the new project file. A clear writes `stopAtRemainingPercent: null`, overriding both user and legacy targets. `/quota-watchdog hard-stop on` and `/quota-watchdog hard-stop off` toggle and persist the existing `hardWarningEnabled` option in that same project file. `/quota-watchdog hard-stop-offset <number>` saves an offset in percentage points. CLI values may be decimal numbers from -100 to 100; either sign is accepted and stored as a nonpositive value. This changes only the offset and does not toggle hard stop. Status and command feedback show the normalized signed offset, including while hard stop is disabled, and the effective hard threshold whenever a target exists. A negative effective threshold is marked unreachable. The command takes effect in the current session without a restart; turning it off cancels any pending hard-stop grace period. These writes preserve other project settings. A finite positive hard-warning offset is normalized to a nonpositive value when saved.

The legacy file is never copied, migrated, or written. A former standalone/script-relative `.pi/weekly-quota.json` beside a shared extension is not consulted or migrated: reading it could apply one checkout's target in another project. An invalid cwd-scoped legacy file fails closed unless the new project file has an explicit valid target, including `null`. Invalid cutoff values in user or new project JSON fail closed rather than being ignored.

Supported fields and defaults:

| Field | Default | Meaning |
|---|---:|---|
| `stopAtRemainingPercent` | `null` | Inclusive 7-day remaining target, from 1 to 100. `0` or `null` means no target/restriction; periodic checks make no quota service requests. |
| `periodicChecksEnabled` | `true` | Enables session-managed periodic checks when a target exists. |
| `periodicCheckIntervalMinutes` | `5` | Interval in minutes. Zero disables periodic checks. |
| `hardWarningEnabled` | `false` | The single opt-in for hard-stop escalation. When enabled, the hard threshold warns and starts the delayed Pi-run abort. |
| `hardWarningOffsetPercent` | `0` | Percentage-point offset below the target. The hard threshold is `target + normalized offset`. Finite signed values are accepted and interpreted as `-abs(value)`. Set it with `/quota-watchdog hard-stop-offset <number>`; either sign is accepted for values from -100 to 100. |
| `softWarningMessage` | built-in advisory | Literal replacement text for the advisory at the ordinary target. |
| `hardWarningMessage` | built-in warning | Literal replacement text for the hard-threshold warning. A fixed stop-safely instruction is also included when hard stop is enabled. |

Example project or user override:

```json
{
  "stopAtRemainingPercent": 20,
  "periodicChecksEnabled": true,
  "periodicCheckIntervalMinutes": 5,
  "hardWarningEnabled": true,
  "hardWarningOffsetPercent": -5,
  "softWarningMessage": "Do not start another work item; pause at the next safe boundary.",
  "hardWarningMessage": "The hard quota threshold has been reached."
}
```

With this example, the ordinary 20% target is advisory. Hard-stop escalation starts at 15% remaining. The default offset is zero, so if hard stop is enabled without another offset, its threshold coincides with the ordinary target.

Messages are literal strings. There is no template expansion, Markdown template system, or message-related command option. Each periodic check uses one config snapshot. Externally edited JSON is read on the next tick; reload Pi after changing interval or periodic-check settings so the session timer is applied consistently. The runtime hard-stop command does not require a restart. Target and hard-stop writes use the existing mutation guard to discard an in-flight check that started before the write.

The extension reads usage through the installed `pi-usage` package's `ProviderUsageController` and `loadConfig` runtime APIs. Install it with:

```sh
pi install npm:@wayner6/pi-usage
```

Those runtime APIs are private package APIs; incompatibility or unavailable quota data produces no depletion warning. The manual `quota_watchdog` tool remains available and retains its structured result.

## Delivery and limits

A session starts its timer at `session_start`; it does not check immediately. The first check runs after one full interval. Checks do not overlap. The timer is cleared on `session_shutdown`, including reload and session replacement. A missing target, disabled periodic checks, or interval zero skips quota fetches and cancels any pending hard-stop grace period.

Only a fresh sample at or below the ordinary target queues one soft advisory for the next model boundary. This remains advisory even when hard stop is enabled. Hard-stop escalation is separate: only when `hardWarningEnabled` is true and a fresh sample reaches `target - abs(hardWarningOffsetPercent)` does the extension issue an immediate warning and queue the stop-safely instruction for the model. The hard threshold can coincide with the target; an offset whose magnitude exceeds the target makes the hard threshold negative and unreachable. Comparisons use the raw quota fraction without rounding. Fresh recovery above the hard threshold cancels the pending grace period and rearms the hard warning; recovery above the ordinary target also rearms the soft warning. Threshold policy changes rearm warnings. Stale or unavailable samples do not start or clear an episode.

Hard-stop escalation belongs only to the low-level Pi run active when a fresh hard-threshold sample issues the warning. A crossing while Pi is idle still warns, but does not start a grace period; starting work later does not arm that already-warned episode. For a warning issued during a run, the grace period is one full configured check interval. The next scheduled check at or after that interval aborts once only if the same run is still active. If that run ends and another starts before the deadline, the extension will not abort the replacement run, even if quota remains below the hard threshold. There is no late escalation for that episode unless a fresh sample shows recovery above the hard threshold and a later fresh crossing starts a new warning. This does not queue, steer, or cancel new user turns.

Stale or unavailable samples at the deadline use the last confirmed fresh hard-threshold crossing if the warned run is still active; they do not by themselves cancel the grace period. A fresh recovery, turning hard stop off, clearing the target, disabling periodic checks, or setting the interval to zero cancels the pending abort. If Pi is idle at the deadline, the extension does not abort. Session shutdown also prevents an abort.

The immediate warning uses Pi's built-in UI notification when UI is available. The stop-safely instruction is delivered to the model at its next request through the `context` hook as transient context, not as a saved transcript message. It does not use steer or follow-up queues and does not start a turn. If no model request follows, the model will not receive the instruction, although an active run may still be aborted at the deadline. In print and JSON modes `ctx.hasUI` is false, so no immediate UI notification is shown.

Hard stop calls Pi's supported `ctx.abort()` for the current active run. It does not shut down Pi, force-kill child processes, escalate to manual signals, or undo completed side effects. Child tools and processes may not stop immediately or may ignore cancellation; this is not a hard quota cap. The watchdog cannot guarantee that work pauses at a safe boundary.
