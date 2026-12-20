# Mia Lab

A local dashboard and CLI for Multiplayer, the platform SDK, browser-use and
browser frame evidence. Node 22 or newer; no lab npm install is required.
From the Multiplayer checkout:

```sh
npm run lab
# Open the private file link printed in the terminal.
npm run lab:list
npm run lab -- run browser-contracts browser-use sdk-cli
npm run lab:check
npm run test:quick
npm test
```

The dashboard, CLI and CI use the same runner. Run `npm ci --prefix lab/suites/browser`
and install locked backend and macos dependencies before testing. Group related
files in `registry/groups.json`. Use `registry/adapters.cjs` for special runtimes.
The registry check scans tracked and unignored files, including optional SDK
checkouts when present. The CLI reports blocked suites separately. Add
`-- --strict` to an npm test script to fail on unavailable suites as well.
For Python integrations set `MIA_LAB_PYTHON` to the absolute virtual environment
interpreter with Playwright and the browser-use test dependencies including pytest.
Use `MIA_TEST_HERMES_SOURCE` only for a disposable pinned Hermes checkout.

The server binds only `127.0.0.1`. Each launch creates an owner-only temporary
HTML file. Open that file on the same machine to load the dashboard. Its URL
fragment is removed immediately and the access token stays in the browser
tab's session storage. Reopen the new link after a restart. Keep the file
private. API clients must send `Authorization: Bearer <token>` with the current
file's fragment value. Never put it in the query string.
 `MIA_LAB_PORT` changes the default port
4317. `MIA_LAB_SDK_ROOT` selects the local SDK checkout (default
`~/Documents/mia-sdk`). Its `mia_platform_sdk` and `mia-browser-use` folders
are discovered separately. Missing source or required packaging dependencies
appear as blocked suites. Existing product dependencies must already be
installed; the lab never installs packages automatically.

The registry in `registry/manifest.cjs` fixes every executable and argument.
Discovery in `inventory.cjs` also lists test files outside that registry,
without granting them execution rights. Browser, voice, multiplayer,
automation, SDK, machine and release areas include quick, integration,
experience, performance, release and inventory tiers. A contract test uses
local fixtures or boundary doubles; it does not establish a real microphone,
signed-in multiplayer session or live Chromium experience.

The Linux packaging contract suite stages only disposable fixtures. The
release action itself, VM lifecycle, private shared services and live voice
remain explicitly blocked. There is no shell command input, deployment,
SSH, remote provisioner, signing or publication endpoint.

## Isolated runs

Set `MIA_LAB_ELECTRON=1` with Linux, Xvfb, xauth and the installed Electron
binary to run the four desktop smoke checks. Each gets a private display.
For browser-use, install Chromium with the selected interpreter's Playwright.
The lab can reuse a browser cache specified by `PLAYWRIGHT_BROWSERS_PATH`.

Only the foreground CLI can verify a disposable local installation. On Linux,
create a private temporary home and install into that home with a clean environment.

```sh
export MIA_LAB_ISOLATED=1
MIA_LAB_INSTALL_HOME="$(npm run --silent lab -- create-home)"
export MIA_LAB_INSTALL_HOME
env -i HOME="$MIA_LAB_INSTALL_HOME" PATH="$PATH" bash scripts/install-local.sh
npm run lab -- manual installed-checks
```

The CLI checks the owner, permissions, directory identity, installation paths
and manifest. It rejects a real user home, copied identity markers and linked
installations. The separate `manual installed-cycle` suite changes settings and
can incur provider charges. Start the disposable server with an unused port.

```sh
env -i HOME="$MIA_LAB_INSTALL_HOME" PATH="$PATH" PORT=4884 \
  "$MIA_LAB_INSTALL_HOME/.local/bin/miaos-local" &
export MIA_LAB_SERVER_PID=$!
export MIAOS_BASE_URL=http://127.0.0.1:4884
```

Once the server is ready, pipe a provider key over stdin to
`npm run lab -- manual installed-cycle`. The Linux guard checks that this PID
owns the loopback listener and uses the selected backend and data directories.
Manual output stays in the terminal, outside history. Stop the disposable server
and remove the temporary installation when finished.

## Browser evidence

The Frames view reuses `lab/suites/browser/frames/compare.cjs` and its five
existing sampled-frame pass gates. The default trace is
`lab/suites/browser/frames/trace.json`. Set `MIA_LAB_FRAMES` to a different
local trace file for both the view and executable `browser-report` suite.
That suite evaluates a recording; it does not capture fresh browser frames.
Missing evidence returns 404, never a synthetic passing result.

Set `MIA_LAB_PANES` to a local JSON array of pane-measurement rows for the
Panes view. Evidence inputs are limited to 16 MiB. No arbitrary filesystem
route is exposed. Follow `lab/suites/browser/README.md` to capture fresh
frames, wheel and pane measurements on a disposable isolated display.

The `browser-experience` suite invokes the existing wheel verifier only
when the server process is explicitly configured:

```sh
MIA_LAB_ISOLATED=1 MIA_VIEWER_URL=http://127.0.0.1:4871/ npm run lab
```

Use a dedicated disposable Mia profile with no other viewer or account and
the fixture already open. The verifier sends wheel and pane input to that
profile. The profile is prepared outside this runner; setting an environment
flag does not create isolation. Machines opens the existing `lanes.html`
viewer surface; operator-started loopback noVNC endpoints may be embedded
there. This does not provision or start machines.

## API and history

- `GET /api/lab/state`: `{suites, runs, revision}` with source files,
  execution availability, blocked reasons and the latest 100 run summaries.
- `POST /api/lab/run`, JSON `{ "suiteIds": ["browser-contracts"] }`:
  HTTP 202 `{runs:[{id,suiteId,status,...}]}`. The complete selection is
  validated before any execution. Unknown, duplicate or blocked IDs return
  400; a running batch returns 409.
- `GET /api/lab/runs/<id>`: structured result, counters and bounded live
  output for that run. Recorded frame checks also include `results`.
- `GET /api/lab/frames`: the comparator's array of `{summary,rows}`.
- `GET /api/lab/panes`: the configured JSON row array, or 404.

Poll state and individual runs to see live updates. Tests run serially in
one batch, with a two-minute timeout per suite and process-group termination
on supported platforms. Child environments contain only local runtime
settings and fixed dependency search paths; production credentials and
`NODE_OPTIONS` are not inherited. The isolated browser verifier additionally
receives its validated loopback viewer URL.

Run JSON files persist under `~/.local/state/mia-lab/<checkout-hash>/` with
owner-only permissions. `MIA_LAB_STATE_DIR` overrides that directory. A lock
prevents overlapping server/CLI batches. On restart, work from an exited
runner is marked interrupted. Logs are bounded to 128 KiB per run. Old run
files remain on disk even though the API lists only the latest 100. Treat
local test output as developer data; use a dedicated state directory when
sharing evidence.

Each new run records its start/end timestamps, duration, exit status, test
counts, Multiplayer revision and the suite source revision (including a
`+dirty` marker for local changes). This metadata identifies a checkout and
its dirty state; it is not an immutable content digest of uncommitted files.
The CLI prints suite totals and exits nonzero when a suite fails. A failed
run is retained as evidence and never silently converted into a pass.

Requests enforce loopback Host, same Origin and JSON mutation bodies.
The CSP permits scripts only from this server and loopback frames/connections
for the Machines surface. Static files are a fixed public-asset allowlist;
server source, history files and checkout files have no download route.

## Dashboard checks

With Chrome and the existing `lab/suites/browser` dependencies installed,
run `MIA_LAB_UI_TEST=1 npm run lab -- run checks-machines-lab` from the checkout.
The dashboard check starts its own loopback server and temporary result store.
The Export menu saves a standalone HTML overview or JSON data. Browser JSON
also includes the loaded frame and sidebar measurements. Both omit raw logs.

### Phone retirement and Hub edge checks

For offline checks, set `MIA_LAB_HUB_ROOT` and `MIA_LAB_SITE_ROOT` to absolute
paths to trusted Hub and website source checkouts with dependencies installed.
Run `npm run lab -- run hub-phone-retirement site-phone-retirement hub-edge-health hub-edge-config`.
Each check requires the corresponding change in its checkout. These suites
use local fixtures and never run the edge migration or change hosted objects.
Verify Hub retirement before activating desktop or website changes.

### Personal image readiness

Run `npm run lab -- manual personal-install` on an isolated Linux Docker
worker. Use the isolation flag and an empty output home described above.
Set `MIA_LAB_SDK_ROOT` to the absolute parent of the matching
`mia_platform_sdk` checkout and `MIA_LAB_IMAGE` to the full local Docker
image ID. Optionally set `MIA_LAB_PREVIOUS_IMAGE` to a trusted legacy
image ID to seed a real volume, upgrade it and roll back. This also verifies
that the previous release can read an attachment written after the upgrade.

Three trials each measure a new home, a simulated older app directory and a
restart. The 180-second gate covers Docker launch through local relay health
and HTML sustained for ten seconds, with release, file retention and
sandbox helper checks. No ports are published. The suite removes its generated volumes and containers and
writes install.json and install.html in the output home. This measures
prepared images only. Time the build and the Hub rollout separately.

### Staging rollout evidence

Use `npm run lab -- manual rollout-report` with `MIA_LAB_ISOLATED=1` and
`MIA_LAB_INSTALL_HOME` pointing to a private evidence directory. This reads
`rollout.json` and writes an offline `rollout.html`. It never starts an update.

The input contains `preparationMs` and six `runs` in order (forward, back,
forward2, back2, forward3, back3). Each run contains a `report` and `rows`.
Report fields are direction, baseline and healthy counts, missing count,
expectedVersion (boolean), samples, and elapsed milliseconds from the start
of the baseline check (baselineMs, startedMs, installerMs, hubMs, finalMs).
Each row starts with elapsed milliseconds since polling began, followed by
eight binary results for the authenticated site boundary, an app endpoint,
and the health and root routes of three Mia containers. Store no hostnames,
account data, headers or response bodies. The gate requires all five Hub
checks, the requested version, continuous HTTP sampling with no gaps over
three seconds, a healthy final ten seconds, and total time within 180 seconds.
Build time stays visible separately.

### Personal Mia delegation

Point `MIA_LAB_SDK_ROOT` at the trusted parent of the matching
`mia_platform_sdk` checkout. On Linux run
`npm run lab -- run sdk-delegation-contract sdk-delegation-client sdk-delegation-broker checks-delegation-executor sdk-delegation-roundtrip`.
Each SDK unit suite appears when its test is installed. The round trip
requires the broker and uses a disposable Unix socket and SQLite journal,
synthetic identities and simulated Gmail responses. It does not verify a
deployed machine, provider access or the production socket permissions.

### Idle and maintenance

On Linux, set `MIA_LAB_SDK_ROOT` to the trusted parent of the matching
`mia_platform_sdk` checkout. Run
`npm run lab -- run checks-machines-idle sdk-maintenance sdk-maintenance-roundtrip`.
The SDK suite collects only the named checks present in that checkout.
The round trip uses an isolated Mia socket and the SDK collector with a
simulated supervisor directory. No actual machine is stopped or started.
