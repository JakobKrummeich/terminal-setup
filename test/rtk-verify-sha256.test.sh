#!/usr/bin/env bash
# verify_sha256: the integrity gate in front of every rtk extraction. Pins the
# tool fallback the Linux suite never reaches otherwise — shasum (macOS ships no
# sha256sum) and "neither tool" — as fail-closed, with the temp check file removed.
set -euo pipefail

REPO="$(cd "$(dirname "$0")/.." && pwd)"
# shellcheck source=lib/install-common.sh
. "$REPO/lib/install-common.sh"

fail() {
    echo "FAIL: $*" >&2
    exit 1
}

FIXTURE="$(mktemp -d)"
trap 'rm -rf "$FIXTURE"' EXIT
FILE="$FIXTURE/asset.tar.gz"
printf 'pinned rtk asset bytes\n' > "$FILE"
GOOD="$(sha256sum "$FILE" | cut -d' ' -f1)"
BAD="$(printf '0%.0s' {1..64})"

# A PATH holding only the named tools (plus what verify_sha256 itself needs), so
# `command -v` sees exactly the platform being simulated.
tool_path() { # <dir> <tool>... → prints dir
    local dir="$FIXTURE/$1" tool real
    shift
    mkdir -p "$dir"
    for tool in mktemp rm "$@"; do
        real="$(command -v "$tool")" || fail "$tool not installed; cannot simulate the $(basename "$dir") platform"
        ln -sf "$real" "$dir/$tool"
    done
    printf '%s' "$dir"
}

# Runs verify_sha256 under <path> with a private TMPDIR; prints "<status>|<output>".
# Fails the test if the check file was left behind in TMPDIR.
verify_under() { # <path> <expected-sha256>
    local tmp status=0 output
    tmp="$(mktemp -d "$FIXTURE/tmp.XXXXXX")"
    output="$(PATH="$1" TMPDIR="$tmp" verify_sha256 "$FILE" "$2" 2>&1)" || status=$?
    [ -z "$(ls -A "$tmp")" ] || fail "check file left behind under PATH=$1: $(ls -A "$tmp")"
    printf '%s|%s' "$status" "$output"
}

expect_pass() { # <label> <path> <sha>
    local result
    result="$(verify_under "$2" "$3")"
    [ "${result%%|*}" = 0 ] || fail "$1: expected a match, got status/output: $result"
}

expect_reject() { # <label> <path> <sha>
    local result
    result="$(verify_under "$2" "$3")"
    [ "${result%%|*}" != 0 ] || fail "$1: expected rejection, got status/output: $result"
}

# ── sha256sum (Linux) ──────────────────────────────────────────────
linux="$(tool_path linux sha256sum)"
expect_pass "sha256sum match" "$linux" "$GOOD"
expect_reject "sha256sum mismatch" "$linux" "$BAD"
expect_reject "empty expected hash" "$linux" ""

# ── busybox sha256sum (Alpine containers) ──────────────────────────
# busybox knows -c/-s/-w only and rejects every long option; GNU knows only
# --status. `-c --status` exited 1 there, so every rtk download on Alpine was
# reported as a SHA-256 mismatch. The shim mimics that option set.
real_sha256sum="$(command -v sha256sum)"
busybox="$(tool_path busybox)"
cat > "$busybox/sha256sum" <<EOF
#!/bin/sh
for arg in "\$@"; do
    case "\$arg" in --*) echo "sha256sum: unrecognized option '\$arg'" >&2; exit 1 ;; esac
done
exec $real_sha256sum "\$@"
EOF
chmod +x "$busybox/sha256sum"
expect_pass "busybox sha256sum match" "$busybox" "$GOOD"
expect_reject "busybox sha256sum mismatch" "$busybox" "$BAD"

# ── shasum only (macOS) ────────────────────────────────────────────
macos="$(tool_path macos shasum)"
expect_pass "shasum match" "$macos" "$GOOD"
expect_reject "shasum mismatch" "$macos" "$BAD"

# ── neither tool → fail closed, never "verified" ───────────────────
none="$(tool_path none)"
result="$(verify_under "$none" "$GOOD")"
[ "${result%%|*}" != 0 ] || fail "no hash tool must reject even a correct hash, got: $result"
[[ "$result" == *"WARN: neither sha256sum nor shasum found; cannot verify rtk download"* ]] \
    || fail "no hash tool must say why, got: $result"

printf 'PASS: verify_sha256 matches/rejects via sha256sum (GNU, busybox) and shasum, fails closed without either\n'
