# Install and configure GitHub App access

This guide installs the repository's `pi-gh` wrapper and configures GitHub App credentials for it. It does not create an App, install an App, generate a key, or change GitHub permissions automatically. Ask the operator before doing any of those setup steps.

See the [GitHub App skill](SKILL.md) for operating rules and examples. The wrapper source is [`tools/github-app/scripts/pi-gh`](../../tools/github-app/scripts/pi-gh).

## Requirements and dependency provenance

- Python 3.11 or newer, because `pi-gh` uses the standard-library `tomllib` module.
- [`Link-/gh-token`](https://github.com/Link-/gh-token) as a standalone `gh-token` executable on `PATH`. Download the standalone asset for your platform from the [v2.0.10 release](https://github.com/Link-/gh-token/releases/tag/v2.0.10) or a newer approved release, verify its SHA-256 against the release asset digest, then install it as shown below. The GitHub CLI extension alone provides `gh token`, not the `gh-token` executable that this wrapper requires. `pi-gh` invokes `gh-token generate --app-id APP_ID --key KEY_PATH --jwt --duration 2` and captures the JWT. Never substitute `gh auth token` or another personal-authentication flow.
- GitHub CLI (`gh`) is optional for `pi-gh`; install it separately only if you want to run `gh` commands through the wrapper. Git is likewise needed only for Git commands. The wrapper itself uses Python's standard library for GitHub API requests.

The wrapper captures `gh-token` output and does not relay dependency error output, because it could contain credentials. Do not run the JWT-generation command directly: it prints a JWT. Do not copy key material or token output into a chat, log, shell transcript, Git URL, or repository.

## Choose or create an App

Use GitHub's authoritative guides for [registering a GitHub App](https://docs.github.com/en/apps/creating-github-apps/registering-a-github-app/registering-a-github-app), [choosing App permissions](https://docs.github.com/en/apps/creating-github-apps/registering-a-github-app/choosing-permissions-for-a-github-app), and [installing an App](https://docs.github.com/en/apps/using-github-apps/installing-a-github-app). The App must be installed on the owner of the repositories it will access.

There are two setup paths:

1. **Create a new App.** Register it under the user or organization that will own the installation. Record its numeric App ID. Request only permissions needed for the tasks below. Webhooks are not used by `pi-gh`; do not enable a webhook unless another approved use needs one. Generate an App private key as described in [GitHub's private-key guide](https://docs.github.com/en/apps/creating-github-apps/authenticating-with-a-github-app/managing-private-keys-for-github-apps). Install the App on the owner and select only the repositories it needs.
2. **Use an existing App.** Ask its owner or administrator to confirm the App ID, installation ID, granted permissions, and selected repositories. Generate a new private key in the App's settings if you are authorized, or securely obtain an existing GitHub App PEM private-key file from its owner. GitHub does not let you re-download an existing private key. Do not use a TLS certificate, a public certificate, or a personal SSH key in place of the App private key. Do not change the App's permissions or installation selection without authorization.

Record the numeric installation ID for the installation on the target owner. Grant permissions at the App, then approve them for the installation. Select only repositories that require access; `pi-gh` additionally applies its local allow/deny policy. The wrapper cannot access a repository that is not included in the installation, even if the local allowlist permits it.

### Minimum permissions by task

All Apps need the GitHub-required repository `Metadata: read` permission. Add only the permission for the operation you intend to run. These are GitHub App permission names, not personal access token scopes.

| Task performed through `pi-gh` | App permission to grant |
| --- | --- |
| Read repository contents, clone, fetch, or pull | `Contents: read` |
| Push commits or change repository files | `Contents: write` |
| List or view issues | `Issues: read` |
| Create, edit, or close issues | `Issues: write` |
| List or view pull requests | `Pull requests: read` |
| Create or update pull requests | `Pull requests: write`; add `Contents: write` only if also pushing branch contents |
| Create a repository with `pi-gh create` | `Repository creation: write`, only when repository creation is needed |

`pi-gh create` requests only `repository_creation: write` for its repository-creation token. GitHub documents Repository creation as the narrower permission to use instead of Administration when an App only needs to create repositories. Do not grant broad `Administration` as a substitute. Repository creation is not needed for ordinary reads, pushes, issues, or pull requests. The wrapper creates an empty repository and checks whether the installation can access it; if access is not confirmed, add that repository to the installation's selected repositories before using it. Do not create it again.

For other `gh api` operations, use GitHub's permission guide and the endpoint documentation to choose the minimum permission. Do not grant unrelated permissions preemptively.

## Install `pi-gh`

From a checkout of this repository, install the executable in a user-owned directory on `PATH`:

```sh
install -d -m 755 ~/.local/bin
install -m 755 tools/github-app/scripts/pi-gh ~/.local/bin/pi-gh
```

Install the verified standalone `gh-token` release asset in the same directory. For example, on Linux x86-64, the v2.0.10 asset is called `linux-amd64`:

```sh
sha256sum ~/Downloads/linux-amd64
# Compare with the release asset digest before installing.
install -m 755 ~/Downloads/linux-amd64 ~/.local/bin/gh-token
```

Add `~/.local/bin` to `PATH` using your shell's normal configuration if needed. The source tree contains the wrapper only; it does not bundle third-party executables, credentials, or private keys.

## Place the private key and configure `pi-gh`

Keep the downloaded or securely supplied GitHub App private key on the local machine. Place it directly at `~/.config/pi-gh/private-key.pem`, or configure `app.key_file` to point to a different protected file. Use a private-key PEM generated for this GitHub App; it is not a TLS certificate. Keep the key out of source control and do not paste or print its contents.

For example, to place a downloaded file locally:

```sh
umask 077
mkdir -p ~/.config/pi-gh
chmod 700 ~/.config/pi-gh
chmod 600 ~/Downloads/APP_PRIVATE_KEY.pem
install -m 600 ~/Downloads/APP_PRIVATE_KEY.pem ~/.config/pi-gh/private-key.pem
```

Replace `APP_PRIVATE_KEY.pem` with the actual downloaded filename on the local machine. Do not include the key file in a repository or send it to an assistant. The config and key must be user-private; `pi-gh` rejects key files with any group or other permission bits.

Create `~/.config/pi-gh/config.toml` with the App ID, installation ID, and a nonempty allowlist. The numbers below are placeholders, not usable identifiers:

```toml
[app]
app_id = 123456
installation_id = 123456
# Optional. Defaults to ~/.config/pi-gh/private-key.pem.
# key_file = "~/.config/pi-gh/private-key.pem"

[repositories]
allow = ["OWNER/REPO"]
deny = []
```

Protect the config file too:

```sh
chmod 600 ~/.config/pi-gh/config.toml
```

`repositories.allow` must contain at least one `OWNER/REPO` pattern. `deny` is optional and overrides an allow match. Wildcards are supported. For a user config, `pi-gh` reads `~/.config/pi-gh/config.toml`; `XDG_CONFIG_HOME` changes that base directory. It falls back to `/etc/pi-gh/config.toml` only when the user config is absent. The config contains identifiers and repository policy, not a key or token.

By default, the key is read from the user config directory's `private-key.pem`, then `/etc/pi-gh/private-key.pem`. An `app.key_file` path overrides those defaults; a relative path is relative to the config file. Use `~` for a user home path. `pi-gh --config PATH ...` uses only that config file, with no config fallback. The key default remains the user key location, then the system key location, unless `app.key_file` is set.

## Verify without exposing credentials

Run these checks locally. Keep output local; `pi-gh check` prints local config and key paths, though it does not print their contents or a token.

```sh
python3 --version
command -v pi-gh
command -v gh-token
pi-gh --help
pi-gh check
```

`pi-gh check` validates local configuration, key-file permissions, and the presence of `gh-token`; it performs no network requests and does not prove that GitHub will authorize the App. For an authorized read-only check of a selected repository, `gh` must be installed:

```sh
pi-gh exec OWNER/REPO -- gh api repos/OWNER/REPO --silent
```

This performs a GitHub API read and suppresses the successful response body. Run it only when an operator has authorized the check. Never use `env`, `printenv`, shell tracing, `GH_DEBUG`, or Git tracing to verify authentication; never ask for or display `GH_TOKEN`, a JWT, or private-key contents. `pi-gh` does not use a personal login as a fallback. If configuration, dependencies, repository selection, or App authorization is missing, stop and resolve that setup explicitly.
