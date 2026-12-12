#!/usr/bin/env bash
# Every installer step is either REQUIRED (its failure aborts: it creates the links the
# installer exists for) or contained by optional_step (failure → WARN, install finishes).
# WHY: six "X aborts the set -e installer" fixes (d36b381 … ec3143a) were per-command
# guards; this pins the policy at the step boundary instead. See
# docs/architecture/reviews/2026-12-12-installer-step-failure-containment.md
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
fail() { echo "FAIL: $*" >&2; exit 1; }
tmp="$(mktemp -d)"; trap 'rm -rf "$tmp"' EXIT
export REAL_REPO="$ROOT" STEP_LOG="$tmp/steps.log" FAIL=""
export REQUIRED="install_pi install_wezterm install_tmux warn_if_run_with_sudo"

mkdir -p "$tmp/lib" "$tmp/home"
cp "$ROOT/install-pi.sh" "$ROOT/install-terminal.sh" "$tmp/"
cat > "$tmp/lib/install-common.sh" <<'EOF'
. "$REAL_REPO/lib/install-common.sh"
fns="$(declare -F | awk '$3 != "optional_step" { print $3 }')"
stub() { # FAIL=optional: every non-required step fails; FAIL=<name>: only that one fails
    echo "$1" >> "$STEP_LOG"
    case "$FAIL" in
        optional) [[ " $REQUIRED " == *" $1 "* ]] || return 1 ;;
        "$1") return 1 ;;
    esac
}
for fn in $fns; do eval "$fn() { stub $fn; }"; done
EOF
run() { FAIL="$2"; : > "$STEP_LOG"; HOME="$tmp/home" bash "$tmp/$1" > "$tmp/out" 2>&1 < /dev/null; }

: > "$tmp/all-called"
for entry in install-pi.sh install-terminal.sh; do
    run "$entry" optional || fail "$entry aborted when only optional steps failed: $(cat "$tmp/out")"
    mv "$tmp/out" "$tmp/contained"
    grep -q '^Done\.' "$tmp/contained" || fail "$entry did not finish with optional steps failing"
    sort -u "$STEP_LOG" > "$tmp/called"; cat "$tmp/called" >> "$tmp/all-called"
    while read -r fn; do
        if [[ " $REQUIRED " == *" $fn "* ]]; then
            ! run "$entry" "$fn" || fail "$entry kept going after required step $fn failed"
            ! grep -q '^Done\.' "$tmp/out" || fail "$entry printed Done. after $fn failed"
        else
            grep -q "^WARN: $fn failed" "$tmp/contained" || fail "$entry: step $fn failed without a WARN"
        fi
    done < "$tmp/called"
done

# completeness: every install_*/warn_if_* step the library defines is run by some installer
for fn in $(REPO="$ROOT" bash -c '. "$REPO/lib/install-common.sh"; declare -F' | awk '{ print $3 }'); do
    [[ "$fn" =~ ^(install|warn_if)_ && "$fn" != install_rtk_from_url ]] || continue
    grep -qx "$fn" "$tmp/all-called" || fail "step $fn is defined but never run by an installer"
done
echo "PASS: install step policy"
