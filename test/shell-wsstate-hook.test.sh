#!/usr/bin/env bash
# install_shell_wsstate: the only installer step that rewrites a user-owned file
# (~/.bashrc), run by both install-pi.sh and install-terminal.sh. Pins that the
# managed block is idempotent, re-pointed on repo moves, and that user lines,
# file mode and a symlinked .bashrc all survive the rewrite.
set -euo pipefail

REPO="$(cd "$(dirname "$0")/.." && pwd)"
FIXTURE="$(mktemp -d)"
trap 'rm -rf "$FIXTURE"' EXIT

BEGIN="# >>> terminal-setup wsstate >>>"
END="# <<< terminal-setup wsstate <<<"
HOOK="[ -f \"$REPO/shell/wsstate.sh\" ] && . \"$REPO/shell/wsstate.sh\""

fail() { echo "FAIL: $*" >&2; exit 1; }

run_install() { # <home> [repo] → install_shell_wsstate stdout
    HOME="$1" REPO="${2:-$REPO}" bash -euo pipefail -c '
      . "$REPO/lib/install-common.sh"
      install_shell_wsstate
    '
}

expected_block() { printf '%s\n%s\n%s\n' "$BEGIN" "$HOOK" "$END"; }

assert_no_temp_files() { # <dir>
    local leftovers
    leftovers="$(find "$1" -maxdepth 1 -name '.bashrc.terminal-setup.*')"
    [ -z "$leftovers" ] || fail "temp file left behind: $leftovers"
}

# ── fresh home: .bashrc created with exactly the managed block ─────
home="$FIXTURE/fresh"
mkdir -p "$home"
out="$(run_install "$home")"
[[ "$out" == "UPDATED: $home/.bashrc wsstate hook -> $REPO/shell/wsstate.sh" ]] || fail "unexpected output: $out"
[ "$(cat "$home/.bashrc")" = "$(expected_block)" ] || fail "fresh .bashrc content: $(cat "$home/.bashrc")"
assert_no_temp_files "$home"

# ── user content kept; re-running is idempotent (one block, same bytes) ──
home="$FIXTURE/idempotent"
mkdir -p "$home"
printf 'export EDITOR=vim\nalias ll="ls -l"\n' > "$home/.bashrc"
run_install "$home" >/dev/null
first="$(cat "$home/.bashrc")"
run_install "$home" >/dev/null
[ "$(cat "$home/.bashrc")" = "$first" ] || fail "second run changed .bashrc: $(cat "$home/.bashrc")"
[ "$first" = "$(printf 'export EDITOR=vim\nalias ll="ls -l"\n'; expected_block)" ] \
    || fail "user lines not kept ahead of the block: $first"
[ "$(grep -cxF "$BEGIN" "$home/.bashrc")" = 1 ] || fail "managed block duplicated"

# ── stale block from an old repo path: replaced, lines after it kept ──
home="$FIXTURE/stale"
mkdir -p "$home"
printf 'before\n%s\n[ -f "/old/repo/shell/wsstate.sh" ] && . "/old/repo/shell/wsstate.sh"\n%s\nafter\n' \
    "$BEGIN" "$END" > "$home/.bashrc"
run_install "$home" >/dev/null
[ "$(cat "$home/.bashrc")" = "$(printf 'before\nafter\n'; expected_block)" ] \
    || fail "stale block not replaced cleanly: $(cat "$home/.bashrc")"
! grep -qF "/old/repo" "$home/.bashrc" || fail "old repo path survived"

# ── file mode survives the rewrite (mktemp alone would leave 0600) ─
home="$FIXTURE/mode"
mkdir -p "$home"
printf 'export A=1\n' > "$home/.bashrc"
chmod 640 "$home/.bashrc"
run_install "$home" >/dev/null
[ "$(stat -c %a "$home/.bashrc")" = 640 ] || fail "mode changed to $(stat -c %a "$home/.bashrc")"

# ── chmod without --reference (busybox in Alpine containers): mode still kept, no abort ──
# chmod --reference used to exit 1 there, ending the set -e installer without
# the hook and leaving the temp file behind.
home="$FIXTURE/busybox-chmod"
shim="$FIXTURE/busybox-chmod-bin"
mkdir -p "$home" "$shim"
cat > "$shim/chmod" <<EOF
#!/bin/sh
case "\$1" in --reference*) echo "chmod: unrecognized option '\$1'" >&2; exit 1 ;; esac
exec $(command -v chmod) "\$@"
EOF
chmod +x "$shim/chmod"
printf 'export A=1\n' > "$home/.bashrc"
chmod 640 "$home/.bashrc"
out="$(PATH="$shim:$PATH" run_install "$home" 2>/dev/null)" || fail "chmod without --reference must not fail the installer"
[[ "$out" == "UPDATED: $home/.bashrc wsstate hook -> $REPO/shell/wsstate.sh" ]] || fail "unexpected output: $out"
[ "$(cat "$home/.bashrc")" = "$(printf 'export A=1\n'; expected_block)" ] || fail "hook not installed: $(cat "$home/.bashrc")"
[ "$(stat -c %a "$home/.bashrc")" = 640 ] || fail "mode changed to $(stat -c %a "$home/.bashrc")"
assert_no_temp_files "$home"

# ── stat without -c (BSD stat on macOS, where install-pi.sh also runs): warn, hook still installed ──
# The mode copy is best-effort: a failing stat must neither abort the set -e step
# (no hook, temp file left behind) nor skip the hook — mktemp's 0600 is safe.
home="$FIXTURE/bsd-stat"
shim="$FIXTURE/bsd-stat-bin"
mkdir -p "$home" "$shim"
printf '#!/bin/sh\necho "stat: illegal option -- c" >&2\nexit 1\n' > "$shim/stat"
chmod +x "$shim/stat"
printf 'export A=1\n' > "$home/.bashrc"
chmod 640 "$home/.bashrc"
out="$(PATH="$shim:$PATH" run_install "$home" 2>/dev/null)" || fail "a failing stat must not fail the installer"
[ "$out" = "$(printf 'WARN: could not copy the mode of %s; it is now 0600\nUPDATED: %s wsstate hook -> %s' \
    "$home/.bashrc" "$home/.bashrc" "$REPO/shell/wsstate.sh")" ] || fail "expected mode warning then UPDATED, got: $out"
[ "$(cat "$home/.bashrc")" = "$(printf 'export A=1\n'; expected_block)" ] || fail "hook not installed: $(cat "$home/.bashrc")"
[ "$(stat -c %a "$home/.bashrc")" = 600 ] || fail "expected mktemp's 0600, got $(stat -c %a "$home/.bashrc")"
assert_no_temp_files "$home"

# ── final rename fails (bind-mounted .bashrc in a container: EBUSY): warn, never abort ──
# touch and mktemp succeed there, only mv onto the mount point fails; under set -e
# that ended the installer without the WARN and left the temp file behind.
home="$FIXTURE/mv-fails"
shim="$FIXTURE/mv-fails-bin"
mkdir -p "$home" "$shim"
printf '#!/bin/sh\necho "mv: cannot move: Device or resource busy" >&2\nexit 1\n' > "$shim/mv"
chmod +x "$shim/mv"
printf 'export A=1\n' > "$home/.bashrc"
out="$(PATH="$shim:$PATH" run_install "$home" 2>/dev/null)" || fail "a failing rename must not fail the installer"
[[ "$out" == "WARN: could not replace $home/.bashrc; wsstate hook not installed"* ]] || fail "expected rename warning, got: $out"
[ "$(cat "$home/.bashrc")" = "export A=1" ] || fail ".bashrc modified despite failed rename: $(cat "$home/.bashrc")"
assert_no_temp_files "$home"

# ── symlinked .bashrc (dotfiles repo): link kept, target updated ───
home="$FIXTURE/symlink"
mkdir -p "$home" "$FIXTURE/dotfiles"
printf 'from dotfiles\n' > "$FIXTURE/dotfiles/bashrc"
ln -s "$FIXTURE/dotfiles/bashrc" "$home/.bashrc"
run_install "$home" >/dev/null
[ -L "$home/.bashrc" ] || fail "symlinked .bashrc replaced by a regular file"
[ "$(readlink "$home/.bashrc")" = "$FIXTURE/dotfiles/bashrc" ] || fail "symlink re-pointed: $(readlink "$home/.bashrc")"
[ "$(cat "$FIXTURE/dotfiles/bashrc")" = "$(printf 'from dotfiles\n'; expected_block)" ] \
    || fail "symlink target not updated: $(cat "$FIXTURE/dotfiles/bashrc")"
assert_no_temp_files "$FIXTURE/dotfiles"
assert_no_temp_files "$home"

# ── hook script missing from the repo: warn, leave .bashrc untouched ──
home="$FIXTURE/missing-src"
fake_repo="$FIXTURE/fake-repo"
mkdir -p "$home" "$fake_repo/lib"
cp "$REPO/lib/install-common.sh" "$fake_repo/lib/"
printf 'untouched\n' > "$home/.bashrc"
out="$(run_install "$home" "$fake_repo")" || fail "missing hook script must not fail the installer"
[[ "$out" == "WARN: missing $fake_repo/shell/wsstate.sh; shell wsstate hook not installed" ]] || fail "expected missing-src warning, got: $out"
[ "$(cat "$home/.bashrc")" = untouched ] || fail ".bashrc modified without a hook script: $(cat "$home/.bashrc")"

# ── begin marker without end marker: refuse, leave .bashrc byte-identical ──
# The rewrite drops everything from begin to end; with no end marker that
# would silently delete every user line after the stray begin marker.
home="$FIXTURE/unterminated"
mkdir -p "$home"
printf 'before\n%s\nexport KEEP_ME=1\nalias gs="git status"\n' "$BEGIN" > "$home/.bashrc"
cp "$home/.bashrc" "$FIXTURE/unterminated.orig"
out="$(run_install "$home")" || fail "unterminated block must not fail the installer"
[[ "$out" == "WARN: $home/.bashrc has '$BEGIN' without '$END'; fix it by hand — wsstate hook not installed" ]] \
    || fail "expected unterminated-block warning, got: $out"
cmp -s "$home/.bashrc" "$FIXTURE/unterminated.orig" || fail ".bashrc rewritten despite unterminated block: $(cat "$home/.bashrc")"
assert_no_temp_files "$home"

# ── unreadable .bashrc: generic warning, not the marker one; file untouched ──
# (root reads mode-000 files, so the case only holds for a regular user.)
if [ "$(id -u)" -ne 0 ]; then
    home="$FIXTURE/unreadable"
    mkdir -p "$home"
    printf 'secret\n' > "$home/.bashrc"
    chmod 000 "$home/.bashrc"
    out="$(run_install "$home" 2>/dev/null)" || fail "unreadable .bashrc must not fail the installer"
    chmod 600 "$home/.bashrc"
    [[ "$out" == "WARN: could not rewrite $home/.bashrc (awk exit "*"); wsstate hook not installed" ]] \
        || fail "expected generic rewrite warning, got: $out"
    [ "$(cat "$home/.bashrc")" = secret ] || fail "unreadable .bashrc modified: $(cat "$home/.bashrc")"
    assert_no_temp_files "$home"
fi

# ── .bashrc linked into a read-only dir (home-manager's /nix/store): warn, never abort ──
# Last step of both set -e installers; a raw mktemp/touch failure used to exit 1
# without the WARN. Existing target (mktemp fails) and missing target (touch fails).
if [ "$(id -u)" -ne 0 ]; then
    for case in existing missing; do
        home="$FIXTURE/readonly-$case"
        store="$FIXTURE/readonly-store-$case"
        mkdir -p "$home" "$store"
        [ "$case" = missing ] || printf 'managed\n' > "$store/bashrc"
        ln -s "$store/bashrc" "$home/.bashrc"
        chmod 555 "$store"
        out="$(run_install "$home" 2>/dev/null)" || { chmod 755 "$store"; fail "read-only .bashrc ($case) must not fail the installer"; }
        chmod 755 "$store"
        [[ "$out" == "WARN: cannot write $home/.bashrc ($store/bashrc); wsstate hook not installed"* ]] \
            || fail "expected read-only warning ($case), got: $out"
        if [ "$case" = existing ]; then
            [ "$(cat "$store/bashrc")" = managed ] || fail "read-only .bashrc modified: $(cat "$store/bashrc")"
        else
            [ ! -e "$store/bashrc" ] || fail "missing read-only .bashrc was created"
        fi
        assert_no_temp_files "$store"
    done
fi

# ── .bashrc link that does not resolve (dotfiles dir gone, or a loop): warn, never abort ──
# readlink -f exits 1 on both; under set -e that ended the installer silently.
# Root-independent: no permissions involved.
for case in missing-dir loop; do
    home="$FIXTURE/unresolvable-$case"
    mkdir -p "$home"
    if [ "$case" = missing-dir ]; then
        target="$FIXTURE/gone-dotfiles/bashrc"
    else
        target="$home/.bashrc.loop"
        ln -s "$home/.bashrc" "$target"
    fi
    ln -s "$target" "$home/.bashrc"
    out="$(run_install "$home" 2>/dev/null)" || fail "unresolvable .bashrc link ($case) must not fail the installer"
    [[ "$out" == "WARN: cannot write $home/.bashrc ($target); wsstate hook not installed"* ]] \
        || fail "expected cannot-write warning ($case), got: $out"
    [ "$(readlink "$home/.bashrc")" = "$target" ] || fail "unresolvable .bashrc link ($case) replaced or re-pointed"
    [ ! -e "$FIXTURE/gone-dotfiles" ] || fail "missing dotfiles dir was created"
    assert_no_temp_files "$home"
done

printf 'PASS: shell wsstate hook is idempotent and preserves the user .bashrc\n'
