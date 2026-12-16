#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")"
export HYBRID=${1:-smoke}
case "$HYBRID" in
  smoke|frames|preview) ;;
  *) echo "Usage: $0 [smoke|frames|preview]" >&2; exit 2 ;;
esac
umask 077
export RUNTIME_DIRECTORY
RUNTIME_DIRECTORY=$(mktemp -d "${XDG_RUNTIME_DIR:-/tmp}/mia-viewer.XXXXXXXX")
t=$RUNTIME_DIRECTORY
pids=()
cleanup(){
  for ((i=${#pids[@]}-1;i>=0;i--));do kill "${pids[i]}" 2>/dev/null || true; wait "${pids[i]}" 2>/dev/null || true; done

  python3 -c 'import shutil,sys;shutil.rmtree(sys.argv[1])' "$t"
}
trap cleanup EXIT
trap 'exit 130' INT TERM
export DISPLAY=:198 XAUTHORITY="$t/auth"
export ELECTRON="${ELECTRON:-$PWD/../../macos/node_modules/.bin/electron}"
[[ -x "$ELECTRON" ]] || { echo "Set ELECTRON to the Electron executable" >&2;exit 1; }
mkdir -p "$t/macos"
cp -R ../../macos/src "$t/macos/"
ln -s "$PWD/../../frontend" "$t/frontend"
patch --batch --fuzz=0 "$t/macos/src/browser.cjs" < browser.patch
mkdir "$t/reads"
(cd reads && npm pack --offline --ignore-scripts --silent --pack-destination "$t" >/dev/null)
tar -xzf "$t"/mia-lab-browser-reads-*.tgz -C "$t/reads" --strip-components=1
node build.cjs
touch "$XAUTHORITY"
start_display(){
  local display=$1 size=$2
  [[ ! -e "/tmp/.X11-unix/X${display#:}" ]] || { echo "Display $display occupied" >&2;exit 1; }
  xauth add "$display" . "$(openssl rand -hex 16)"
  Xvfb "$display" -auth "$XAUTHORITY" -screen 0 "${size}x24" -nolisten tcp -noreset &
  pids+=("$!")
}
start_display "$DISPLAY" 1600x1000
if [[ "$HYBRID" == frames ]];then start_display :196 1800x1350;fi
sleep 1
for pid in "${pids[@]}";do kill -0 "$pid";done
X0tigervnc -display "$DISPLAY" -rfbport=-1 -rfbunixpath "$t/rfb.sock" -SecurityTypes None -AlwaysShared -CompareFB=1 -FrameRate=240 -PollingCycle=2 -MaxProcessorUsage=95 >"$t/vnc.log" 2>&1 &
pids+=("$!")
"$ELECTRON" --renderer-process-limit=2 --disable-gpu --disable-background-timer-throttling --disable-renderer-backgrounding "$PWD/host.cjs" &
pids+=("$!")
case "$HYBRID" in
  preview) wait "${pids[-1]}" ;;
  smoke) node hybrid/test.cjs ;;
  frames) node frames/test.cjs && node frames/compare.cjs ;;
esac
