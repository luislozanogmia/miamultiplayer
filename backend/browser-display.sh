#!/bin/bash
# Launch only on a new display. Never attach to an existing desktop.
set -euo pipefail
umask 077

(( $# )) || { echo "Pass the Mia executable and its arguments" >&2; exit 2; }

# Containers can retain stale X sockets after an abrupt stop.
number=${MIA_DISPLAY_NUMBER:-183}
[[ "$number" =~ ^[1-9][0-9]{0,4}$ ]] || exit 1
if [[ -z ${MIA_DISPLAY_NUMBER:-} ]]; then
  while [[ -e /tmp/.X11-unix/X$number || -e /tmp/.X$number-lock ]]; do
    (( ++number < 4096 )) || exit 1
  done
fi
export DISPLAY=":$number"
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

touch "$XAUTHORITY"
xauth add "$DISPLAY" . "$(openssl rand -hex 16)"
Xvfb "$DISPLAY" -auth "$XAUTHORITY" -screen 0 1920x1200x24 -nolisten tcp -noreset &
children+=("$!")
for i in {1..100};do [[ -S /tmp/.X11-unix/X${DISPLAY#:} ]] && break; sleep .05; done
kill -0 "$!"
[[ -S /tmp/.X11-unix/X$number ]]
printf "%s\n" "$DISPLAY" >"$dir/display"
X0tigervnc -display "$DISPLAY" -rfbport=-1 -rfbunixpath "$dir/rfb.sock" -SecurityTypes None -AlwaysShared -CompareFB=1 -FrameRate=240 -PollingCycle=2 -MaxProcessorUsage=95 &
children+=("$!")
for i in {1..100};do [[ -S "$dir/rfb.sock" ]] && break; sleep .05; done
[[ -S "$dir/rfb.sock" ]]
"$@" &
children+=("$!")
wait -n "${children[@]}"
