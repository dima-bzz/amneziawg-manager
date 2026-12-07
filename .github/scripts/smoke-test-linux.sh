#!/usr/bin/env bash
set -euo pipefail

workdir=$(mktemp -d)
pid=
cleanup() {
  if [[ -n "$pid" ]]; then
    kill "$pid" 2>/dev/null || true
    wait "$pid" 2>/dev/null || true
  fi
  rm -rf -- "$workdir"
}
trap cleanup EXIT

HOME="$workdir" XDG_CONFIG_HOME="$workdir/config" XDG_DATA_HOME="$workdir/data" \
  "$@" >"$workdir/app.log" 2>&1 &
pid=$!

for ((attempt = 0; attempt < 30; attempt++)); do
  if ! kill -0 "$pid" 2>/dev/null; then
    break
  fi
  if xdotool search --onlyvisible --name '^AmneziaWG Manager$' >/dev/null 2>&1; then
    echo "AmneziaWG Manager window is visible"
    exit 0
  fi
  sleep 1
done

echo "AmneziaWG Manager did not open a window" >&2
cat "$workdir/app.log" >&2
exit 1
