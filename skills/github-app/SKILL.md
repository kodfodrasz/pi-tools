---
name: github-app
description: Use pi-gh for GitHub App-authenticated operations and remote mutations. Supports GitHub SSH origins through command-local HTTPS URLs and anonymous HTTPS reads of public repositories outside App access. Never fall back to personal authentication for remote mutations.
---

# GitHub App access

Use the installed `pi-gh` executable for GitHub remote mutations and operations that require GitHub App authentication. It uses `gh-token` to sign an app JWT and requests a fresh, repository-scoped installation token for each command. It does not replace `gh` or `pi`.

If `pi-gh` or `gh-token` is missing, politely tell the operator which dependency is unavailable, offer setup help, and point to the [installation and configuration guide](README.md). Guide or perform setup only after an explicit request. Never switch to personal GitHub authentication.

The App repository policy governs App-authenticated access, not anonymous reads of public repositories. Clone, fetch, pull and ls-remote do not inherently require App tokens. Follow the operator's local transport preference when choosing origins; this skill does not require HTTPS origins.

## Public repository reads

For a public GitHub repository outside the configured App allowlist or installation access, prefer anonymous HTTPS directly. Do not request an App token or change App policy merely to clone public source. Lack of App access does not prove a repository is public: an anonymous read must succeed.

Disable credential helpers and authentication prompts for anonymous Git reads:

```sh
GIT_TERMINAL_PROMPT=0 git -c credential.helper= -c core.askPass= -c http.extraHeader= clone https://github.com/OWNER/REPO.git
```

Use the same command-local options for anonymous fetch or ls-remote. Do not send personal credentials. If anonymous access fails, report the failure; do not assume the repository is private or try unrelated credentials.

For repositories covered by App access, follow local read-transport preferences. If a GitHub SSH read fails because SSH authentication is unavailable, automatically retry over HTTPS: use anonymous HTTPS for public source, or `pi-gh` for authorized authenticated access. A network error, missing ref, or host-key failure is not an authentication failure; do not bypass host-key verification.

## GitHub SSH origins and HTTPS authentication

Inspect existing remotes and select the full `OWNER/REPO` explicitly. For a GitHub origin such as `git@github.com:OWNER/REPO.git` or `ssh://git@github.com/OWNER/REPO.git`, use `https://github.com/OWNER/REPO.git` as a command-local URL when App authentication is needed. Do this automatically; it does not require changing origin or asking for transport approval.

This conversion applies only to an exact `github.com` host. Do not convert other hosts, SSH aliases, unusual ports, or ambiguous URLs automatically. Never send App tokens to a different host. GitHub Enterprise requires separately configured host-specific authorization.

For mutations, use App-authenticated HTTPS immediately rather than attempting an SSH write under the operator's identity. Preserve the existing origin and specify the destination and intended refspec explicitly:

```sh
pi-gh exec OWNER/REPO -- git fetch https://github.com/OWNER/REPO.git
pi-gh exec OWNER/REPO -- git push https://github.com/OWNER/REPO.git HEAD:refs/heads/BRANCH
```

An explicit-URL fetch updates FETCH_HEAD; it does not necessarily update origin's remote-tracking branches. Supply an appropriate explicit refspec when those are required. Preserve the intended branch and upstream behavior rather than assuming URL-based operations behave exactly like a named remote.

## Commands

```sh
pi-gh check
pi-gh repos
pi-gh create OWNER/NEW-REPO --private --description 'Repository description'
pi-gh exec OWNER/REPO -- gh pr list
pi-gh exec OWNER/REPO -- gh pr create --title 'Title' --body 'Description'
pi-gh exec OWNER/REPO -- gh issue list
pi-gh exec OWNER/REPO -- gh api repos/OWNER/REPO/pulls
pi-gh exec OWNER/REPO -- git clone https://github.com/OWNER/REPO.git
```

The authenticated clone example is for repositories requiring App access, not public repositories outside the allowlist. Read-only `gh` operations may also need App authentication; the requirement to use App tokens for mutations does not prohibit using them for authorized private reads.

Create repositories only when the operator asks. `pi-gh create OWNER/NEW-REPO` defaults to private; public visibility requires explicit operator intent and `--public`. It validates the local allow/deny policy and installation owner, uses only Repository creation permission, and creates an empty repository. GitHub documents automatic app access, but it did not occur in a live personal-account test with the creation-only token. Creation checks access and warns if not confirmed; ask the operator to add the existing repository to the installation selection before using `exec`. A successful create is not a reason to create the repository again. It does not initialize Git or upload files. Never retry an ambiguous creation failure without checking whether the repository already exists. Never delete a repository as automatic cleanup.

`pi-gh repos` lists repositories accessible to the configured installation and marks local allow/deny decisions. Patterns select installed repositories for execution and permitted proposed names for creation; they do not install the app on additional existing repositories.

`exec` sets `GH_TOKEN`, `GH_HOST`, and `GH_REPO` only for the child command. It also supplies a command-local Git credential helper, without changing Git config files. Keep commands bounded: the installation token expires after about an hour and does not refresh within one child process. Invoke a new `pi-gh exec` for subsequent operations; do not wrap a whole Pi session or long-lived shell.

## Configuration and errors

Configuration: `~/.config/pi-gh/config.toml`, then `/etc/pi-gh/config.toml`; `XDG_CONFIG_HOME` changes the user configuration directory. Use `pi-gh --config PATH ...` for an explicit configuration. Files are not merged.

Private key: configured `app.key_file`, otherwise the user configuration directory's `private-key.pem`, then `/etc/pi-gh/private-key.pem`. An explicit key path never falls back. Keys must have no group/other permissions.

On missing configuration, denied repository, missing dependency, or GitHub authorization failure, report the error for App-authenticated operations. Never fall back to a personal token, SSH write identity, `gh auth login`, or unrelated credentials for mutations. Public anonymous reads remain permitted as described above; they do not override denial of App-authenticated access. Never change the app installation, permission grants, or local allowlist automatically.

Never print or read private-key contents into the session, expose tokens using `env`/`printenv`, enable authentication tracing, or persist credentials in Git URLs/configuration.

These are trusted sessions with sudo. The skill and local allowlist are workflow controls, not a security sandbox.
