# Test the browser that ships in Mia

Mia's Browser button opens the actual Electron browser on a private Linux
display, including the desktop tab strip, bot groups, address bar and menus.
Mia keeps the pane toggles in the address toolbar and Close in the tab strip.
Collapse both panes for full mode. Either toggle restores its own pane.
The lab uses Mia's normal frontend,
backend, WebSocket session checks and Electron input handlers. There is no
standalone viewer server.

## Runtime

Use only a dedicated, single-owner Mia container. An RFB client controls
everything on that display. Never attach it to an existing desktop. The
launcher creates a new Xvfb display with an owner-only authority file, disables
X11 TCP and places the RFB and precise-wheel Unix sockets in a private directory.
The platform SDK installs TigerVNC in the image and runs
`backend/browser-display.sh` before the personal desktop. Team service
containers do not start the display. Deploy the SDK image change together
with the Mia change. Use the normal authenticated app origin over HTTPS.
Keep the unauthenticated development profile on loopback only.

The client uses lossless Tight compression level 1, framebuffer updates and
a desynchronized canvas. The display server polls every 2 ms with a 240 fps
ceiling. These are limits. Unmodified trackpad deltas go directly to the
Electron view under the pointer. Other gestures and keyboard input use RFB.
Hiding or closing the panel disconnects both channels.

## Rebuild and test

Use Node 22, Google Chrome, Python 3, libX11, Xvfb, xauth, OpenSSL and
TigerVNC with X0tigervnc Unix socket support. In this directory run

```sh
npm ci
node build.cjs
npm test
```

Commit the generated `frontend/browser-display.js` with its source.
The build test compares the shipped file byte for byte. Start a disposable,
loopback-only Mia development profile with its usual dependencies installed.
Pass an absolute path to its launcher. It must preserve DISPLAY and XAUTHORITY.
Use a new profile without other viewers, accounts or workloads.

```sh
MIA_DISPLAY_NUMBER=187 ./start.sh "$MIA_EXECUTABLE"
```

Run `npm run fixture` in a separate shell. Open the profile's normal app
URL in Chrome, choose Browser, navigate the remote address bar to
`http://127.0.0.1:18911/` and disconnect the viewer. Export MIA_LAB_ISOLATED=1. Set MIA_VIEWER_URL
to the loopback app root for that profile, including its port. Run
`npm run verify` to check 18 page and nested-list wheel distances.

For frame comparisons open `http://127.0.0.1:18911/frames` in the same
remote address bar at default zoom. Disconnect the viewer. Use the private
directory from the display launcher's RFB socket log for DISPLAY_DIR.

```sh
export MIA_SOURCE_DISPLAY=:187 MIA_SOURCE_AUTH="$DISPLAY_DIR/auth"
npm run frames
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

Save each trace separately to compare multiple runs. Run
`node frames/report.cjs first.json second.json third.json` to rebuild the
offline report with counts and per-frame charts for every trial. Keep traces
and reports out of version control.

### Sidebar latency

Open http://127.0.0.1:18911/panes on the isolated display. Export MIA_LAB_ISOLATED=1. Set MIA_VIEWER_URL
as above. Run `npm run --silent panes > after.json` with the shipped viewer,
and compare it with a separate checkout to test
that revision against the same shell. Use both bundles with the same routing
settings for comparisons. Alternate the order across at least three pairs.
Run `node frames/pane-report.cjs b1.json a1.json b2.json a2.json b3.json a3.json > panes.html`.
Each trial discards one warm-up cycle and measures twelve toolbar clicks.
The first stable sample must match the final panel width, canvas width
(with one pixel allowed for fractional pane widths), and both colored page
markers through the end of the 450 ms observation window. A missing final
state fails the run. This samples the canvas at animation frames before
compositing. It excludes physical display time and WAN transit.
