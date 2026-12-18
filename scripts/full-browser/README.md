# Full Mia desktop on an isolated Linux display

The ordinary Mia web panel uses its authenticated active-tab connection. For the
complete desktop, launch Mia on a private Xvfb display. The viewer receives
native pixels including tabs, menus, chat and sidebars. It can control the whole
instance. Use a dedicated single-owner VM and profile. Never share this viewer
with a team or attach it to an existing desktop.

Install Node 22, Tailscale, Xvfb, xauth, OpenSSL and TigerVNC with X0tigervnc
Unix socket support. Use a separate device on the same Tailscale account.
From the repo root run

```sh
npm ci --prefix scripts/full-browser
npm test --prefix scripts/full-browser
MIA_VIEWER_PEER="$OWNER_DEVICE_IPV4" scripts/full-browser/start.sh "$MIA_EXECUTABLE"
```

Pass the same executable and arguments you normally use to launch Mia. The
launcher owns the display and Xauthority. Leave those variables untouched in
any wrapper. The launcher preserves normal app sign-in. Open the address it
prints from the selected device. Transport is HTTP and WebSocket inside the
encrypted tailnet. No VNC TCP port is opened. Stop the launcher to end the
session. Set MIA_DISPLAY_NUMBER or MIA_VIEWER_PORT to override defaults.

The display server compares frames at a 2 ms polling interval with a 240 fps
ceiling and a 95% CPU usage limit. These are limits, not measured performance.
The viewer requests lossless Tight at compression level 1. Wheel deltas go
directly to Electron through a private Unix socket. Modifier gestures and
keyboard input use RFB. Hiding the viewer disconnects both channels.

## Scroll regression check

On the isolated host run `npm run fixture` from this directory. In the Mia
browser open `http://127.0.0.1:18911/` with both sidebars visible at the
default window size and zoom. Leave the page and list at the top. On the
selected viewer device with Chrome and these dependencies installed, run
`MIA_VIEWER_URL="$PREVIEW_URL" npm run verify`. The test reads the displayed
marker from the remote framebuffer after each of 18 wheel events. It fails on
a missing marker or incorrect distance. Timings include the network and
client animation-frame sampling, and exclude physical display scanout.

## Compare actual frames with native Chrome

Use a disposable Linux test instance with no other viewer attached. Install
Google Chrome, Python 3, libX11 and xvfb-run. From this folder run
`npm run fixture`. In a second shell launch the isolated test app with
`MIA_VIEWER_PEER="$(tailscale ip -4)" MIA_DISPLAY_NUMBER=187 MIA_VIEWER_PORT=16897 ./start.sh "$MIA_EXECUTABLE"`.
This chooses the test machine itself as the viewer. Only use that configuration
on a single-user test machine. From Chrome there, use the printed link to open
Mia's Browser with both sidebars visible, load `http://127.0.0.1:18911/frames`
at default zoom and disconnect the viewer. Keep the app running.

Run in the same folder on the test machine, substituting the launcher's private
directory shown in TigerVNC's socket log for `$DISPLAY_DIR`.

```sh
MIA_SOURCE_DISPLAY=:187 MIA_SOURCE_AUTH="$DISPLAY_DIR/auth" \
MIA_VIEWER_URL="http://$(tailscale ip -4):16897/" npm run frames
```

The harness creates a separate Xvfb display for native Chrome and the real
viewer. It locates the fixture on both screens before dispatching input.
It examines visible regions every ~2 ms, independent of input acknowledgements.
60 keystrokes, 60 list steps, 60 page steps, a 60 Hz wheel burst and 180
animation markers produce a local `frames/report.html` and `frames/trace.json`.
Use `npm run report` to regenerate the HTML without rerunning the test.

The gate requires correct final states, no reversals, a valid input cadence,
and at least 99% exact sampled region delivery relative to Mia's displayed
states. For ordinary workloads it also requires 99% source coverage. Rapid
wheel events can coalesce, so the burst compares source coverage with native
Chrome. Inspect absolute counts and frame gaps even on a passing run.
Native and remote passes run sequentially. This test excludes WAN transit,
physical screen scanout and content outside the sampled regions. A timing
measurement is not evidence of whole-page visual fidelity.
