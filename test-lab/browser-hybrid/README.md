# Hybrid Chromium viewer lab

A disposable Linux harness for Multiplayer's Electron browser. The viewer uses local DOM replay for scrolling and typing on ordinary pages and switches to Chromium pixels for native surfaces such as canvas animation. The browser remains authoritative. The launcher copies macos/src to a temporary directory and applies browser.patch there for access to the test view and shorter click wake-up. No production entry point changes.

## Run one command at a time

Use a trusted single-user Linux machine with Node 22, sandboxed Electron (set ELECTRON to its executable or install the macos dependencies), Google Chrome, Xvfb, xauth, X0tigervnc with Unix socket support, OpenSSL, patch, Python 3 and libX11. Keep displays 198 and 196 and ports 16914 and 16915 free.

```sh
cd test-lab/browser-hybrid
npm ci
npm test
npm run frames
npm run preview
```

Open http://127.0.0.1:16914/ during preview. Append #vm to force the pixel viewer. Stop with Ctrl+C. The profile is disposable. The viewer is unauthenticated on loopback and the framebuffer uses a private Unix socket. Keep it local and use synthetic data. Do not forward the ports or enter credentials.

## Read the results

The smoke test exercises clicks, wheel reversal, typing and switching to and from an animated surface. LAB_SCREENSHOTS=1 refreshes the two fixture screenshots. One run lost a character on return to local typing. Two repeats passed.

The frame test sends fixed inputs and samples pixel markers on virtual X displays. The table gives median / p95 milliseconds. Compare native Chrome with display for input-to-visible timing. VM and callback measure intermediate stages. Local feedback can precede the remote update. Run node frames/compare.cjs to reread the ignored frames/trace.json.

| Case | Native Chrome (ms) | Viewer (ms) | Observed |
| --- | --- | --- | --- |
| Typing | 12.2 / 20.5 | 12.3 / 20.1 | 60/60 |
| Page scroll | 15.7 / 27.6 | 15.8 / 27.1 | 60/60 |
| List scroll | 13.7 / 21.8 | 13.6 / 22.2 | 60/60 |
| Animation from source frame | — | 17.1 / 23.3 | 176/180 |

One local run. Sampling can miss short-lived markers. Animation checks endpoints and reports observed frames. Its 97.8% delivery falls below the 99% target. These measurements exclude WAN latency and physical display scanout and do not establish image similarity.

## Incremental bot reads

The launcher packs the [private Electron adapter](reads/README.md) and loads the extracted archive into the disposable browser. The smoke test compares ordinary reads with incremental reads on a 100-record synthetic page. It checks separate test sessions, foreground and background reads, editing, removal, errors and recovery. The two fixture identities exist only during the smoke test. No external automation endpoint is exposed.
