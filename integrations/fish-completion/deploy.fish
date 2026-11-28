#!/usr/bin/env fish
# Install the local pi Fish completion into Fish's standard user completion path.
set -l repo_dir (cd -- (dirname -- (status filename)); and pwd -P)
or exit 1

set -l config_home "$HOME/.config"
if set -q XDG_CONFIG_HOME; and test -n "$XDG_CONFIG_HOME"
    set config_home "$XDG_CONFIG_HOME"
end
set -l target "$config_home/fish/completions/pi.fish"
set -l target_dir (dirname -- "$target")

if not mkdir -p -- "$target_dir"
    printf 'Could not create %s\n' "$target_dir" >&2
    exit 1
end
if not install -m 0644 -- "$repo_dir/pi.fish" "$target"
    printf 'Could not install Fish completion to %s\n' "$target" >&2
    exit 1
end
printf 'Installed %s\n' "$target"
