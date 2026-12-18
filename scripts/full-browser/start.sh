#!/bin/bash
# Launch only on a new display. Never attach to an existing desktop.
set -euo pipefail
umask 077
: "${MIA_VIEWER_PEER:?Set MIA_VIEWER_PEER to the owner Tailscale IPv4 address}"
(( $# )) || { echo "Pass the Mia executable and its arguments" >&2; exit 2; }
here=$(cd "$(dirname "$0")" && pwd)
export DISPLAY=":${MIA_DISPLAY_NUMBER:-183}"
[[ "$DISPLAY" =~ ^:[1-9][0-9]+$ && ! -e /tmp/.X11-unix/X${DISPLAY#:} ]] || exit 1
export MIA_FULL_BROWSER_DIR
MIA_FULL_BROWSER_DIR=$(mktemp -d "${XDG_RUNTIME_DIR:-/tmp}/mia-view.XXXXXXXX")
dir=$MIA_FULL_BROWSER_DIR
export XAUTHORITY="$dir/auth"
children=()
cleanup(){
  for ((i=${#children[@]}-1;i>=0;i--));do
    kill "${children[i]}" 2>/dev/null || true
    wait "${children[i]}" 2>/dev/null || true
  done
  node -e 'require("node:fs").rmSync(process.argv[1],{recursive:true,force:true})' "$dir"
}
trap cleanup EXIT
trap 'exit 130' INT TERM
(cd "$here" && node build.cjs)
touch "$XAUTHORITY"
xauth add "$DISPLAY" . "$(openssl rand -hex 16)"
Xvfb "$DISPLAY" -auth "$XAUTHORITY" -screen 0 1440x900x24 -nolisten tcp -noreset &
children+=("$!")
for i in {1..100};do [[ -S /tmp/.X11-unix/X${DISPLAY#:} ]] && break; sleep .05; done
kill -0 "$!"
X0tigervnc -display "$DISPLAY" -rfbport=-1 -rfbunixpath "$dir/rfb.sock" -SecurityTypes None -AlwaysShared -CompareFB=1 -FrameRate=240 -PollingCycle=2 -MaxProcessorUsage=95 &
children+=("$!")
node "$here/gate.cjs" &
children+=("$!")
for i in {1..100};do [[ -S "$dir/wheel.sock" && -S "$dir/rfb.sock" ]] && break; sleep .05; done
[[ -S "$dir/wheel.sock" && -S "$dir/rfb.sock" ]]
"$@" &
children+=("$!")
wait -n "${children[@]}"
