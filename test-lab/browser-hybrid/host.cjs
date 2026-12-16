const { app, BrowserWindow } = require('electron');
const http = require('node:http');
const path = require('node:path');
const t = process.env.RUNTIME_DIRECTORY;
app.enableSandbox();
app.setPath('userData', path.join(t, 'profile'));
app
  .whenReady()
  .then(async () => {
    const { createBrowser } = require(path.join(t, 'macos/src/browser.cjs'));
    const w = new BrowserWindow({
      x: 0,
      y: 0,
      width: 1600,
      height: 1000,
      frame: false,
      webPreferences: {
        preload: path.join(__dirname, 'layout.cjs'),
        sandbox: true,
        contextIsolation: true,
        nodeIntegration: false,
      },
    });
    const browser = createBrowser(
      w,
      () => 'null',
      () => {},
      {
        readChanges: require(path.join(t, 'reads'))(),
        // Only the local smoke fixture has test identities. No protocol listener.
        resolveActor:
          process.env.HYBRID === 'smoke'
            ? (id) => (['fixture-a', 'fixture-b'].includes(id) ? { kind: 'mia', workspace: 'solo' } : null)
            : undefined,
        mirrorScriptPath: path.resolve(__dirname, '../../frontend/vendor/rrweb/rrweb.umd.min.js'),
      },
    );
    await w.loadURL('data:text/html,<title>Mia browser lab</title>');
    const origin = 'http://127.0.0.1:16915';
    if (process.env.HYBRID === 'preview') {
      browser.openLink('https://en.wikipedia.org/wiki/Main_Page');
    } else {
      const fixture = require('./hybrid/fixture.cjs')(browser, origin);
      const server = http.createServer((req, res) => {
        if (
          req.headers.host !== '127.0.0.1:16915' ||
          req.method !== 'GET' ||
          req.headers.origin ||
          req.headers['sec-fetch-site'] === 'cross-site'
        )
          return res.writeHead(403).end();
        fixture(req, res).catch(() => res.writeHead(500).end());
      });
      await new Promise((resolve) => server.listen(16915, '127.0.0.1', resolve));
    }
    require('./pane.cjs')(w, browser);
  })
  .catch((e) => {
    console.error(e);
    app.exit(1);
  });
