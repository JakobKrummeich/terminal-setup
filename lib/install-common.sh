#!/bin/bash
# Shared installer helpers. Scripts set REPO before sourcing this file.
# Symlinks point INTO this repo. settings.json is copied, never symlinked.

link() { # link <repo-relative-src> <dest>
    local src="$REPO/$1" dest="$2" backup n=1
    mkdir -p "$(dirname "$dest")"
    if [ -e "$dest" ] && [ ! -L "$dest" ]; then
        # Next free name: mv onto an existing backup would overwrite an earlier
        # backup file (often the user's original config) or nest into a dir.
        backup="$dest.pre-terminal-setup"
        while [ -e "$backup" ] || [ -L "$backup" ]; do
            backup="$dest.pre-terminal-setup.$n"
            n=$((n + 1))
        done
        echo "BACKUP: $dest -> $backup"
        mv "$dest" "$backup"
    fi
    ln -sfn "$src" "$dest"
    echo "LINKED: $dest -> $src"
}

# WHY a child bash, not `( "$1" ) || …`: bash ignores set -e inside any function or
# subshell run in a `||`/`if` context, so the step would run on past its own failures.
# A fresh process honors -e; only its exit status crosses the boundary. "$BASH", not a
# PATH lookup: the step runs in the same bash as the installer, whatever PATH holds.
optional_step() { # optional_step <step-function>: failure → WARN, never aborts the installer
    local status=0
    # shellcheck disable=SC2016 # expanded by the child bash, not here
    REPO="$REPO" "$BASH" -euo pipefail -c '. "$REPO/lib/install-common.sh"; "$1"' _ "$1" || status=$?
    if [ "$status" -ne 0 ]; then
        echo "WARN: $1 failed (exit $status) — skipped; fix the error above and re-run"
    fi
}

install_shell_wsstate() {
    # Add a managed bash hook so shell panes report busy/idle to WezTerm.
    # Idempotent and repo-path-specific; re-running updates the sourced path.
    local rc="$HOME/.bashrc"
    local src="$REPO/shell/wsstate.sh"
    local begin="# >>> terminal-setup wsstate >>>"
    local end="# <<< terminal-setup wsstate <<<"
    local tmp rc_target rc_dir

    if [ ! -f "$src" ]; then
        echo "WARN: missing $src; shell wsstate hook not installed"
        return 0
    fi

    mkdir -p "$(dirname "$rc")"
    if [ -L "$rc" ]; then
        # readlink -f exits 1 (no output) when the target's dir is gone or the link
        # loops; empty → the WARN below, never a set -e abort. Not "$rc" as fallback:
        # mv would replace the user's link with a file; not -m: busybox lacks it.
        rc_target="$(readlink -f "$rc")" || rc_target=""
    else
        rc_target="$rc"
    fi
    rc_dir="$(dirname "$rc_target")"
    # Warn, never abort: this is the last step of both set -e installers, and a
    # read-only target (home-manager links .bashrc into /nix/store) is a valid setup.
    if [ -z "$rc_target" ] || ! touch "$rc_target" 2>/dev/null \
        || ! tmp="$(mktemp "$rc_dir/.bashrc.terminal-setup.XXXXXX" 2>/dev/null)"; then
        echo "WARN: cannot write $rc (${rc_target:-$(readlink "$rc")}); wsstate hook not installed — add '[ -f \"$src\" ] && . \"$src\"' by hand"
        return 0
    fi
    # Keep the user's mode (mktemp makes 0600). stat -c, not chmod --reference:
    # busybox chmod (Alpine containers) has no --reference and its exit 1 aborted
    # the set -e installer. If stat fails too, warn and go on: 0600 is safe.
    local mode
    mode="$(stat -c %a "$rc_target" 2>/dev/null)" && chmod "$mode" "$tmp" \
        || echo "WARN: could not copy the mode of $rc_target; it is now 0600"
    # Drop the old managed block. A begin marker with no end marker would drop
    # every user line after it, so awk exits 3 and .bashrc is left untouched.
    local status=0
    awk -v begin="$begin" -v end="$end" '
        $0 == begin { skip = 1; next }
        $0 == end { skip = 0; next }
        !skip { print }
        END { if (skip) exit 3 }
    ' "$rc_target" > "$tmp" || status=$?
    if [ "$status" -ne 0 ]; then
        rm -f "$tmp"
        if [ "$status" -eq 3 ]; then
            echo "WARN: $rc has '$begin' without '$end'; fix it by hand — wsstate hook not installed"
        else
            echo "WARN: could not rewrite $rc (awk exit $status); wsstate hook not installed"
        fi
        return 0
    fi
    cat >> "$tmp" <<EOF
$begin
[ -f "$src" ] && . "$src"
$end
EOF
    # rename(2) onto a bind-mounted .bashrc (docker -v ~/.bashrc:...) fails with
    # EBUSY although touch and mktemp succeeded: warn like above, never abort.
    if ! mv "$tmp" "$rc_target"; then
        rm -f "$tmp"
        echo "WARN: could not replace $rc; wsstate hook not installed — add '[ -f \"$src\" ] && . \"$src\"' by hand"
        return 0
    fi
    echo "UPDATED: $rc wsstate hook -> $src"
}

# Oldest pi the extensions support; README "Install pi runtime". 1.8.0: context-cap
# bills its handoff writer's LLM call through pi.appendUsage (new in 1.8.0); older
# pi has no such method, so the hard-cap backstop errors out after its writer call.
# Raise on new API use.
PI_MIN_VERSION="1.8.0"

version_lt() { # <a> <b>: true if dotted numeric version a < b; pure bash (no sort -V)
    local -a a b
    local i x y
    IFS=. read -r -a a <<< "$1"
    IFS=. read -r -a b <<< "$2"
    for ((i = 0; i < ${#a[@]} || i < ${#b[@]}; i++)); do
        x="${a[i]:-0}" y="${b[i]:-0}"
        [[ "$x" =~ ^[0-9]+$ && "$y" =~ ^[0-9]+$ ]] || return 1
        ((10#$x < 10#$y)) && return 0
        ((10#$x > 10#$y)) && return 1
    done
    return 1
}

warn_if_pi_too_old() {
    # Warning only — must never abort the installer (set -e callers).
    command -v pi >/dev/null || return 0
    local version
    version="$(pi --version 2>/dev/null)" || version=""
    version="${version%%$'\n'*}"
    if [[ ! "$version" =~ ^[0-9]+\.[0-9]+\.[0-9]+ ]]; then
        echo "WARNING: could not read pi version; extensions require pi >= $PI_MIN_VERSION."
        return 0
    fi
    if version_lt "${BASH_REMATCH[0]}" "$PI_MIN_VERSION"; then
        echo "WARNING: pi $version is older than the supported minimum $PI_MIN_VERSION; upgrade pi (extensions target >= $PI_MIN_VERSION)."
    fi
}

install_pi() {
    # ── pi ──────────────────────────────────────────────────────────
    link pi/extensions ~/.pi/agent/extensions
    link pi/themes ~/.pi/agent/themes

    # Skills linked one-by-one: ~/.pi/agent/skills also holds non-repo skills.
    if [ -d "$REPO/pi/skills" ]; then
        local skill
        for skill in "$REPO"/pi/skills/*/; do
            [ -d "$skill" ] || continue
            link "pi/skills/$(basename "$skill")" ~/.pi/agent/skills/"$(basename "$skill")"
        done
    fi

    if [ ! -f ~/.pi/agent/settings.json ]; then
        mkdir -p ~/.pi/agent
        cp "$REPO/pi/settings.json" ~/.pi/agent/settings.json
        echo "COPIED: pi settings.json (fresh)"
    else
        echo "SKIPPED: ~/.pi/agent/settings.json exists (merge manually if needed; repo copy is reference)"
    fi

}

install_pi_dash_service() {
    # ── pi-dash: machine-global dashboard daemon (systemd user unit) ─
    # Template-copied (not symlinked — `systemctl enable` on symlinked units is
    # flaky) with absolute node/repo paths baked in. Idempotent: re-runs
    # re-copy the unit and restart the daemon so code updates take effect.
    # Degrades to a warning wherever node or the systemd user bus is missing
    # (containers) or the unit file is unwritable: pi then notifies "daemon not
    # running" and everything else still works.
    local unit_dest="$HOME/.config/systemd/user/pi-dash.service"
    local node_bin
    if ! node_bin="$(command -v node)"; then
        echo "WARN: node not found; pi-dash dashboard daemon not installed"
        return 0
    fi
    node_bin="$(readlink -f "$node_bin")"
    # Bash substitution, not sed: the paths may contain sed metacharacters
    # (|, &, \). The quoted replacement keeps bash 5.2's patsub `&` literal.
    # The template quotes the ExecStart args, so spaces in paths survive
    # systemd's word splitting too.
    local unit_content
    unit_content="$(<"$REPO/pi/pi-dash.service")"
    unit_content="${unit_content//@NODE@/"$node_bin"}"
    unit_content="${unit_content//@REPO@/"$REPO"}"
    # Warn, never abort: rtk and the wsstate hook still follow in install-pi.sh.
    # E.g. a root-owned unit left by an earlier `sudo ./install-pi.sh` that kept HOME.
    if ! mkdir -p "$(dirname "$unit_dest")" || ! printf '%s\n' "$unit_content" > "$unit_dest"; then
        echo "WARN: cannot write $unit_dest; pi-dash dashboard daemon not installed — run manually: $node_bin $REPO/pi/dashboard-daemon.mjs"
        return 0
    fi
    echo "COPIED: $unit_dest (ExecStart: $node_bin $REPO/pi/dashboard-daemon.mjs)"
    if ! command -v systemctl >/dev/null || ! systemctl --user daemon-reload 2>/dev/null; then
        echo "WARN: systemd user bus unavailable; run manually: $node_bin $REPO/pi/dashboard-daemon.mjs"
        return 0
    fi
    # enable (no --now) + restart: restart also starts a stopped unit, and —
    # unlike `enable --now` — picks up new code when the daemon already runs.
    # Port squatters are the unit's problem: Restart=on-failure/RestartSec=30.
    if systemctl --user enable pi-dash.service >/dev/null 2>&1 && systemctl --user restart pi-dash.service 2>/dev/null; then
        echo "ENABLED: pi-dash.service (dashboard on port 7357; PI_AGENT_DASH_PORT overrides)"
    else
        echo "WARN: could not enable/start pi-dash.service; check: systemctl --user status pi-dash"
    fi
}

warn_if_run_with_sudo() {
    # Warning only: under sudo, per-user steps (links, systemd --user, ~/.bashrc) act as root.
    if [ "$(id -u)" -ne 0 ] || [ -z "${SUDO_USER-}" ]; then return 0; fi
    echo "WARNING: install-pi.sh is running as root via sudo (SUDO_USER=$SUDO_USER): per-user steps act as root on HOME=$HOME, not as $SUDO_USER. Run it without sudo." >&2
}

install_wezterm() {
    # ── wezterm ─────────────────────────────────────────────────────
    link wezterm/wezterm.lua ~/.config/wezterm/wezterm.lua
    link wezterm/workspace-status.lua ~/.config/wezterm/workspace-status.lua
    command -v wezterm >/dev/null || echo "TODO: install wezterm (see README)"
}

install_tmux() {
    # ── tmux ────────────────────────────────────────────────────────
    link tmux/tmux.conf ~/.tmux.conf
    link tmux/panecols.sh ~/.local/bin/tmux-panecols
    command -v tmux >/dev/null || echo "TODO: sudo apt install tmux"
}

# ── rtk: pinned release + SHA-256 per asset ─────────────────────────
# Bump: set RTK_VERSION, then replace every hash in rtk_asset_sha256 with the
# values from that release's checksums.txt (README "Bumping rtk"). A version
# without matching hashes fails closed — nothing is extracted or installed.
# Edition: rtk-oss (Apache-2.0 only). Since 1.0.0 the default rtk asset also
# bundles the BUSL-1.1 compression engine, which serves only rtk pipeline and
# PostToolUse compression; rtk.ts uses neither (rewrite + command filters are
# identical in both editions), so we install the smaller Apache-2.0 binary.
RTK_VERSION="1.0.1"

rtk_asset_name() { # <uname -s> <uname -m> → release asset name; empty if unsupported
    case "$1/$2" in
        Linux/x86_64) echo "rtk-oss-x86_64-unknown-linux-musl.tar.gz" ;;
        Linux/aarch64) echo "rtk-oss-aarch64-unknown-linux-gnu.tar.gz" ;;
        Darwin/x86_64) echo "rtk-oss-x86_64-apple-darwin.tar.gz" ;;
        Darwin/arm64) echo "rtk-oss-aarch64-apple-darwin.tar.gz" ;;
    esac
}

rtk_asset_sha256() { # <asset-name> → expected SHA-256 for RTK_VERSION
    case "$1" in
        rtk-oss-x86_64-unknown-linux-musl.tar.gz) echo "a44e8ffc43981100b4ddf1710399a1649a6c874591aa6d0c0727fe6cbd983c41" ;;
        rtk-oss-aarch64-unknown-linux-gnu.tar.gz) echo "ee24a43dac9162de55fea8460b5efcd56d401ec28b5117c921bffa8a57bc136e" ;;
        rtk-oss-x86_64-apple-darwin.tar.gz) echo "2cf4d6dd2cabccbc74aa6aba2a48e60aad85b1a31e3d740e6ca0b2fa0060b06a" ;;
        rtk-oss-aarch64-apple-darwin.tar.gz) echo "4a4d9d09656ff29423336aa506e680afc3f7b6dafe84f0194a1c9a523a3c80e1" ;;
    esac
}

rtk_release_url() { # <asset-name>
    printf 'https://github.com/rtk-ai/rtk/releases/download/v%s/%s' "$RTK_VERSION" "$1"
}

verify_sha256() { # <file> <expected-sha256>; sha256sum (Linux) or shasum (macOS)
    local file="$1" expected="$2" checkfile status
    [ -n "$expected" ] || return 1
    checkfile="$(mktemp)"
    printf '%s  %s\n' "$expected" "$file" > "$checkfile"
    if command -v sha256sum >/dev/null; then
        # Plain -c, output discarded: GNU's quiet flag is --status, busybox's (Alpine)
        # is -s, and each rejects the other's — read as a mismatch on every download.
        sha256sum -c "$checkfile" >/dev/null 2>&1
    elif command -v shasum >/dev/null; then
        shasum -a 256 -c -s "$checkfile"
    else
        echo "WARN: neither sha256sum nor shasum found; cannot verify rtk download"
        false
    fi
    status=$?
    rm -f "$checkfile"
    return "$status"
}

install_rtk_from_url() { # <download-url> <expected-sha256>
    local url="$1" sha256="$2" download extract_dir extracted_rtk
    if [ -z "$sha256" ]; then
        echo "ERROR: no pinned SHA-256 for $url; rtk not downloaded"
        return 1
    fi
    mkdir -p "$HOME/.local/bin"
    download="$(mktemp)"
    if ! curl -fsSL "$url" -o "$download"; then
        echo "WARN: could not download rtk release asset; install manually: https://github.com/rtk-ai/rtk"
        rm -f "$download"
        return 1
    fi
    if ! verify_sha256 "$download" "$sha256"; then
        echo "ERROR: rtk download failed SHA-256 verification (expected $sha256 for $url); not installed"
        rm -f "$download"
        return 1
    fi
    extract_dir="$(mktemp -d)"
    if ! tar -xzf "$download" -C "$extract_dir"; then
        echo "WARN: could not extract rtk release asset; install manually: https://github.com/rtk-ai/rtk"
        rm -rf "$extract_dir"
        rm -f "$download"
        return 1
    fi
    extracted_rtk="$(find "$extract_dir" -type f -name rtk -print -quit)"
    if [ -z "$extracted_rtk" ]; then
        echo "WARN: rtk release asset contains no rtk binary; install manually: https://github.com/rtk-ai/rtk"
        rm -rf "$extract_dir"
        rm -f "$download"
        return 1
    fi
    if [ -d "$HOME/.local/bin/rtk" ] || ! mv "$extracted_rtk" "$HOME/.local/bin/rtk"; then
        echo "WARN: could not place rtk binary; install manually: https://github.com/rtk-ai/rtk"
        rm -rf "$extract_dir"
        rm -f "$download"
        return 1
    fi
    rm -rf "$extract_dir"
    rm -f "$download"
    if ! chmod +x "$HOME/.local/bin/rtk"; then
        echo "WARN: could not mark rtk binary executable; install manually: https://github.com/rtk-ai/rtk"
        return 1
    fi
}

install_rtk() {
    # ── rtk (pinned release binary; used by pi extensions) ──────────
    local rtk_bin="" asset os arch found_version found="" link_dest="$HOME/.pi/agent/bin/rtk"
    found="$(command -v rtk)" || found=""
    # Never use our own dest symlink as the binary (self-link = ELOOP): follow it
    # to its target instead; a dangling/looping link or a non-link file there
    # counts as not installed. Same dir by identity (-ef), not by string: PATH may
    # spell it differently than $HOME (symlinked home), and a string miss re-pointed
    # the link at itself.
    if [ -n "$found" ] && [ "$(dirname "$found")" -ef "$(dirname "$link_dest")" ]; then
        found=""
        if [ -L "$link_dest" ]; then
            found="$(readlink -f "$link_dest")" || found=""
            { [ "$found" != "$link_dest" ] && [ -f "$found" ] && [ -x "$found" ]; } || found=""
        fi
    fi
    if [ -n "$found" ]; then
        # Already installed: never downloads, only (re)links. A different version
        # is kept but reported, so a stale binary is visible after a pin bump.
        rtk_bin="$found"
        found_version="$("$rtk_bin" --version 2>/dev/null || echo '?')"
        if [ "$found_version" != "rtk $RTK_VERSION" ]; then
            echo "NOTE: using existing $rtk_bin ($found_version); pinned is rtk $RTK_VERSION — remove it and re-run to install the pin"
        fi
    else
        echo "Installing rtk $RTK_VERSION ..."
        os="$(uname -s)"
        arch="$(uname -m)"
        asset="$(rtk_asset_name "$os" "$arch")"
        if [ -z "$asset" ]; then
            echo "WARN: no rtk release asset for $os/$arch; install manually: https://github.com/rtk-ai/rtk"
        elif install_rtk_from_url "$(rtk_release_url "$asset")" "$(rtk_asset_sha256 "$asset")"; then
            rtk_bin="$HOME/.local/bin/rtk"
            echo "INSTALLED: $("$rtk_bin" --version 2>/dev/null || echo 'rtk ?')"
        fi
    fi
    [ -n "$rtk_bin" ] || return 0
    # Warn, never abort: the wsstate hook still follows in install-pi.sh. E.g. a
    # root-owned ~/.pi/agent/bin left by an earlier `sudo ./install-pi.sh` that kept HOME.
    if mkdir -p "$(dirname "$link_dest")" && ln -sfn "$rtk_bin" "$link_dest"; then
        echo "LINKED: $link_dest -> $rtk_bin"
    else
        echo "WARN: cannot link $link_dest -> $rtk_bin; rtk not linked for pi — link it by hand"
    fi
}
