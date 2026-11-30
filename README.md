# Pi tools

This is [@kodfodrasz](https://github.com/kodfodrasz)’s collection of tools, skills, and shell completions for Pi Coding Agent.

## Install the Pi package

With GitHub SSH read access to this repository, install the Pi skills and quota watchdog extension:

```sh
pi install git:git@github.com:kodfodrasz/pi-tools.git
```

This Pi package exposes the two skills and quota watchdog extension only. It does not install the Fish completion or the Python `pi-gh` helper; set up those shell tools separately using their guides below.

## Features

- [Quota watchdog](#quota-watchdog) — Warn Pi at your Codex quota target, with an optional delayed abort of the active Pi run.
- [Kodfodrasz coding skill](#kodfodrasz-coding-skill) — Guide Pi toward a pragmatic, minimalist coding style that favors functional programming where it helps.
- [GitHub App access](#github-app-access) — Work with approved GitHub repositories without using your personal login.

- [Fish shell completion](#fish-shell-completion) — Get tab completion for Pi commands and options in Fish.

### Quota watchdog

Use the watchdog when Pi will be working unattended for a long time. It checks your weekly Codex quota periodically and gives an advisory at your chosen target. Optional hard stop is disabled by default; when enabled, Pi warns at its hard threshold and aborts the same active Pi run after one check interval if it is still running. This does not force-kill child processes, undo side effects, or enforce a hard cap. See the [quota watchdog guide](tools/quota-watchdog/README.md) for configuration and limits.

The watchdog also requires the [`@wayner6/pi-usage`](https://www.npmjs.com/package/@wayner6/pi-usage) Pi plugin. Install it separately; the package above does not install external plugins automatically:

```sh
pi install npm:@wayner6/pi-usage
```

Before leaving Pi to work unattended, run `/quota-watchdog 20` to set a 20% advisory target. A target of `0` disables quota restrictions (the same as `clear`). Run `/quota-watchdog hard-stop-offset 5` to place the hard threshold five percentage points below that target, then `/quota-watchdog hard-stop on` to enable delayed cancellation; `/quota-watchdog hard-stop off` disables it again. The offset can be set while hard stop is off. Use `/quota-watchdog status` to see the saved offset and applicable threshold, or use `pi-usage` itself when you just want to see your usage.

### Kodfodrasz coding skill

Use this skill to guide Pi toward pragmatic, minimalist code. It favors pure functions for logic, keeps side effects explicit, and avoids abstractions that don’t earn their keep. It also encourages focused tests and plain technical writing. See the [coding skill guide](skills/kodfodrasz/README.md) for details.

For example: “Use the Kodfodrasz skill to review this change for readability and suggest a simpler approach where it helps.”

### GitHub App access

Give Pi access to selected repositories through a GitHub App instead of your personal GitHub login. The [GitHub App setup guide](skills/github-app/README.md) covers installing `pi-gh` and configuring the App.

Once set up, ask Pi, “Use `pi-gh` to list the open pull requests in `OWNER/REPO`.”

### Fish shell completion

Get tab completion for Pi commands, options, models, and session files. The [Fish completion guide](integrations/fish-completion/README.md) covers requirements and updates. This installs into Fish, not Pi.

From a checkout of this repository:

```fish
fish integrations/fish-completion/deploy.fish
```

In Fish, type `pi --thi` or `pi auth ` and press Tab.

## Licensing

First-party materials in this collection, including the Fish shell completion, are licensed under [AGPL-3.0-only](LICENSE).
