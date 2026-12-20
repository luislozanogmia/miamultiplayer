'use strict';

// Small Node client for Hermes' headless JSON-RPC/WebSocket gateway.
//
// The native Mia dispatcher owns the durable conversation and stores the
// Hermes `stored_session_id` alongside it. This module owns only the live
// gateway connection and the short-lived in-memory session id returned by
// session.create/session.resume. Keeping those responsibilities separate lets
// a backend restart resume the same Hermes session without making Hermes the
// source of truth for native conversation membership or delivery.

const { platformAdmission } = require('./platform-admission');
const crypto = require('crypto');
const { execFile, spawn } = require('child_process');
const fs = require('fs');
const net = require('net');
const os = require('os');
const path = require('path');
const { PROCESS_SECRETS_MARKER, sendProcessSecrets } = require('./process-secrets');
const { COMPRESSION_THRESHOLD_TOKENS } = require('./hermes-bot-profile');

const DEFAULT_PORT = 9121;
const CONNECT_TIMEOUT_MS = 30000;
// The first start on a busy computer can take minutes: security software scans
// each Python file Hermes loads. Only a runtime this process started gets this
// long, and one that exits is noticed at once.
const GATEWAY_START_TIMEOUT_MS = 10 * 60 * 1000;
const REQUEST_TIMEOUT_MS = 600000;
const INTERRUPT_TIMEOUT_MS = 10000;
const MODEL_OPTIONS_TIMEOUT_MS = 30000;
const MODEL_OPTIONS_ATTEMPTS = 10;
const RETRY_DELAY_MS = 250;
const PORT_PROBE_TIMEOUT_MS = 300;
// Hermes' own compaction in the middle of a turn is off for chats
// (hermes-bot-profile.js); a kept chat is compacted here instead, while it
// is quiet: once it has used this share of the compaction size (300k, or
// Hermes' share of a smaller window) and nothing has happened in it for a
// moment.
const IDLE_COMPACT_SHARE = 0.7;
const IDLE_COMPACT_QUIET_MS = 8000;
// Hermes' own rule: half the model's window, three quarters for a small one.
const SMALL_CONTEXT_WINDOW_TOKENS = 512000;
// A turn that ends with nothing written. run() asks once more in the same
// session before the chat reports it (chat-model-selection.js words it).
const NO_REPLY_CODE = 'HERMES_NO_REPLY_TEXT';
const HERMES_NO_REPLY_NOTICE = /^⚠️ No reply: /;
const NO_REPLY_PROMPT = 'Your last turn ended without a reply, so the person saw nothing. '
  + 'Write your reply now: what you did, what you found, and anything still open. Do not call tools.';

function numericPort(value, fallback = DEFAULT_PORT) {
  const parsed = Number(value);
  return Number.isInteger(parsed) && parsed > 0 && parsed < 65536 ? parsed : fallback;
}

function withToken(url, token) {
  const parsed = new URL(url);
  if (token && !parsed.searchParams.has('token')) parsed.searchParams.set('token', token);
  return parsed.toString();
}

function loopbackGatewayUrl(value) {
  const parsed = new URL(value);
  const host = parsed.hostname.toLowerCase();
  if (!['127.0.0.1', '::1', 'localhost'].includes(host)) {
    throw new Error('Hermes gateway URL must use a loopback host');
  }
  if (!['ws:', 'wss:'].includes(parsed.protocol)) {
    throw new Error('Hermes gateway URL must use ws or wss');
  }
  if (parsed.username || parsed.password || parsed.searchParams.has('token')) {
    throw new Error('Hermes gateway URL must not embed credentials');
  }
  return parsed.toString();
}

function probePort(port, timeoutMs = PORT_PROBE_TIMEOUT_MS) {
  return new Promise((resolve) => {
    const socket = net.createConnection({ host: '127.0.0.1', port });
    let settled = false;
    let timer;
    const finish = (listening) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      socket.destroy();
      resolve(listening);
    };
    timer = setTimeout(() => finish(false), timeoutMs);
    socket.once('connect', () => finish(true));
    socket.once('error', () => finish(false));
    socket.once('close', () => finish(false));
  });
}

// Windows can reserve a port without opening a listener (WSAEACCES). A
// connect probe alone cannot detect that. Ask the OS to bind before starting
// our internal gateway; explicit endpoints and the desktop ports stay pinned.
function bindableGatewayPort(preferred, createServer = () => net.createServer()) {
  const bind = port => new Promise((resolve, reject) => {
    const server = createServer();
    server.once('error', reject);
    server.listen({ host: '127.0.0.1', port, exclusive: true }, () => {
      const selected = server.address().port;
      server.close(error => error ? reject(error) : resolve(selected));
    });
  });
  return bind(preferred).catch(error => {
    if (!['EACCES', 'EADDRINUSE'].includes(error.code)) throw error;
    // Port zero asks the OS for an available port outside reserved ranges.
    // Close the probe before Python binds; this is not a held reservation.
    return bind(0);
  });
}

function readTokenFile(file) {
  try {
    const token = fs.readFileSync(file, 'utf8').trim();
    return token || '';
  } catch (_) {
    return '';
  }
}

function writeTokenFile(file, token) {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  fs.writeFileSync(file, `${token}\n`, { encoding: 'utf8', mode: 0o600 });
  try { fs.chmodSync(file, 0o600); } catch (_) { /* best effort on Windows */ }
}

function responseError(frame, method) {
  if (!frame || !frame.error) return null;
  const error = new Error(`${method}: ${frame.error.message || 'Hermes gateway request failed'}`);
  error.code = frame.error.code;
  error.gatewayError = frame.error;
  return error;
}

function resultOf(frame, method) {
  const error = responseError(frame, method);
  if (error) throw error;
  if (!frame || !Object.prototype.hasOwnProperty.call(frame, 'result')) {
    throw new Error(`${method}: malformed Hermes gateway response`);
  }
  return frame.result;
}

function turnAbortError() {
  const error = new Error('Hermes gateway turn stopped by user');
  error.name = 'AbortError';
  error.code = 'ABORT_ERR';
  return error;
}

// Hermes' `gateway stop` reports success after waiting ten seconds even if
// the gateway it signalled is still draining. Hermes records a running
// gateway in gateway.pid, gateway.lock, or (for a launch-service gateway)
// only gateway_state.json. Resolves true once no live gateway is recorded in
// any of them, false while one still runs at timeout or when a record exists
// but cannot be read, since then nothing proves the gateway is gone.
const GATEWAY_RECORD_FILES = ['gateway.pid', 'gateway.lock', 'gateway_state.json'];
const INACTIVE_GATEWAY_STATES = new Set(['stopped', 'startup_failed']);

function recordedGatewayPids(home) {
  const pids = [];
  for (const name of GATEWAY_RECORD_FILES) {
    let text;
    try {
      text = fs.readFileSync(path.join(home, name), 'utf8').trim();
    } catch (error) {
      if (error.code === 'ENOENT') continue;
      return null;
    }
    if (!text && name === 'gateway.lock') continue;
    let record;
    try {
      record = /^\d+$/.test(text) ? { pid: text } : JSON.parse(text);
    } catch (_) {
      return null;
    }
    if (!record || typeof record !== 'object') return null;
    if (name === 'gateway_state.json'
      && (!record.gateway_state || INACTIVE_GATEWAY_STATES.has(record.gateway_state))) continue;
    const pid = Number.parseInt(record.pid, 10);
    if (!Number.isInteger(pid) || pid <= 0) return null;
    if (pid !== process.pid && !pids.includes(pid)) pids.push(pid);
  }
  return pids;
}

function processAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error.code === 'EPERM';
  }
}

async function waitForRecordedGatewayExit(env, { timeoutMs = 10000, pollMs = 250 } = {}) {
  const home = String((env && env.HERMES_HOME) || '').trim();
  if (!home) return true;
  const pids = recordedGatewayPids(home);
  if (pids === null) return false;
  const deadline = Date.now() + timeoutMs;
  while (pids.some(processAlive)) {
    if (Date.now() >= deadline) return false;
    await new Promise((resolve) => setTimeout(resolve, pollMs));
  }
  return true;
}

// Hermes lists every long-running process it starts for a data folder in
// spawn-ledger.json. A `hermes serve` there that this client is not managing
// (one an earlier backend left running) would sit beside a new one, each with
// part of the state: the Mac showed two, and the model list read from the
// wrong one. Before starting, stop any such server for this folder.
function ledgerServePids(home) {
  let entries;
  try { entries = JSON.parse(fs.readFileSync(path.join(home, 'spawn-ledger.json'), 'utf8')); } catch (_) { return []; }
  if (!Array.isArray(entries)) return [];
  return [...new Set(entries
    .filter((entry) => entry && entry.purpose === 'serve')
    .map((entry) => Number.parseInt(entry.pid, 10))
    .filter((pid) => Number.isInteger(pid) && pid > 0 && pid !== process.pid))];
}

// A recorded pid is only stopped while it still runs `hermes serve`; a pid
// the system has since given to something else is left alone. Windows has no
// portable way to read another process's command line here, so it is skipped.
function isHermesServe(pid) {
  if (process.platform === 'win32') return false;
  try {
    if (process.platform === 'linux') {
      const argv = fs.readFileSync(`/proc/${pid}/cmdline`, 'utf8').split('\0').join(' ');
      return /hermes/.test(argv) && /\sserve(\s|$)/.test(argv);
    }
    const argv = require('child_process').execFileSync('ps', ['-o', 'args=', '-p', String(pid)], { encoding: 'utf8', timeout: 2000 });
    return /hermes/.test(argv) && /\sserve(\s|$)/.test(argv);
  } catch (_) {
    return false;
  }
}

async function stopStaleHermesServers(env, { ownPid = null, timeoutMs = 10000, isServe = isHermesServe, kill = process.kill.bind(process), alive = processAlive } = {}) {
  const home = String((env && env.HERMES_HOME) || '').trim();
  if (!home) return [];
  const stale = ledgerServePids(home).filter((pid) => pid !== ownPid && alive(pid) && isServe(pid));
  for (const pid of stale) {
    try { kill(pid, 'SIGTERM'); } catch (_) { /* already gone */ }
  }
  const deadline = Date.now() + timeoutMs;
  while (stale.some(alive) && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 100));
  for (const pid of stale.filter(alive)) {
    try { kill(pid, 'SIGKILL'); } catch (_) { /* already gone */ }
  }
  if (stale.length) console.warn(`[hermes] stopped ${stale.length} Hermes server(s) left running for this data folder`);
  return stale;
}

function stopExternalHermesGateway(launch, env) {
  return new Promise((resolve, reject) => {
    execFile(launch.command, [...launch.prefixArgs, 'gateway', 'stop'], {
      env,
      timeout: 30000,
      maxBuffer: 1024 * 1024,
    }, (error, stdout, stderr) => {
      if (!error) return resolve(true);
      const detail = String(stderr || stdout || error.message || '').trim();
      if (/not running|not installed|already stopped|service stopped/i.test(detail)) return resolve(false);
      reject(new Error(`could not stop the duplicate Hermes gateway: ${detail.slice(0, 500)}`));
    });
  });
}

class HermesGatewayClient {
  constructor({
    binary,
    launch = null,
    env,
    toolsets,
    maxTurns,
    url = process.env.MIAOS_HERMES_GATEWAY_URL || '',
    token = process.env.MIAOS_HERMES_GATEWAY_TOKEN || '',
    port = process.env.MIAOS_HERMES_GATEWAY_PORT,
    WebSocketImpl = globalThis.WebSocket,
    spawnImpl = spawn,
    probePortImpl = probePort,
    selectPortImpl = bindableGatewayPort,
    platform = process.platform,
    fetchImpl = globalThis.fetch,
    tokenFile = process.env.MIAOS_HERMES_GATEWAY_TOKEN_FILE || '',
    now = () => Date.now(),
    onEvent = null,
    onSessionEvent = null,
    stopExternalGatewayImpl = stopExternalHermesGateway,
    beforeSpawn = null,
    waitForGatewayExitImpl = waitForRecordedGatewayExit,
    stopStaleServersImpl = stopStaleHermesServers,
    secretEnv = null,
    compactThresholdTokens = COMPRESSION_THRESHOLD_TOKENS,
    idleCompactQuietMs = IDLE_COMPACT_QUIET_MS,
  } = {}) {
    if (typeof WebSocketImpl !== 'function') throw new Error('WebSocket is not available in this Node runtime');
    this.binary = String(binary || '').trim();
    // Windows packaged builds launch Hermes as an argv vector (interpreter +
    // script) instead of a single binary. `launch` carries that vector; a
    // plain `binary` is normalized into the same shape.
    this.launch = launch && String(launch.command || '').trim()
      ? {
        command: String(launch.command).trim(),
        prefixArgs: Array.isArray(launch.prefixArgs) ? launch.prefixArgs.map(String) : [],
      }
      : (this.binary ? { command: this.binary, prefixArgs: [] } : null);
    this.env = { ...(env || process.env) };
    this.toolsets = Array.isArray(toolsets) ? toolsets.filter(Boolean) : [];
    this.maxTurns = Number.isInteger(maxTurns) && maxTurns > 0 ? maxTurns : 150;
    const requestedUrl = String(url || '').trim();
    this.configuredUrl = requestedUrl ? loopbackGatewayUrl(requestedUrl) : '';
    this.configuredToken = String(token || '').trim();
    this.port = numericPort(port);
    this.selectPortImpl = selectPortImpl;
    this.selectAutomaticPort = ['win32', 'darwin', 'linux'].includes(platform) && !requestedUrl && (port === undefined || port === null || String(port).trim() === '');
    this.WebSocketImpl = WebSocketImpl;
    this.spawnImpl = spawnImpl;
    this.probePortImpl = probePortImpl;
    this.fetchImpl = fetchImpl;
    this.tokenFile = tokenFile ? String(tokenFile) : '';
    this.now = now;
    this.onEvent = typeof onEvent === 'function' ? onEvent : null;
    this.onSessionEvent = typeof onSessionEvent === 'function' ? onSessionEvent : null;
    this.stopExternalGatewayImpl = stopExternalGatewayImpl;
    this.beforeSpawn = typeof beforeSpawn === 'function' ? beforeSpawn : null;
    this.waitForGatewayExitImpl = waitForGatewayExitImpl;
    this.stopStaleServersImpl = stopStaleServersImpl;
    this.secretEnv = secretEnv && typeof secretEnv === 'object' ? { ...secretEnv } : {};
    this.toolProgressMode = String(this.env.HERMES_TUI_TOOL_PROGRESS || '').trim().toLowerCase() === 'verbose'
      ? 'verbose'
      : 'all';
    this.socket = null;
    this.readyPromise = null;
    this.gatewayReadyPromise = null;
    this.gatewayToken = this.configuredToken || (this.tokenFile ? readTokenFile(this.tokenFile) : '');
    this.nextRequestId = 1;
    this.pending = new Map();
    this.turns = new Map();
    this.interruptObservers = new Map();
    this.operations = new Set();
    this.cancellations = new WeakMap();
    // sessionId -> reply text of a turn Hermes started on its own (a /goal
    // continuation). No run() is waiting for it, so it is reported through
    // onSessionEvent instead of being dropped.
    this.unsolicitedTurns = new Map();
    this.sessions = new Set();
    this.sessionInfo = new Map();
    this.sessionReadyWaiters = new Map();
    // storedSessionId -> serialized picker selection last applied to that
    // session. Pins persist in the stored Hermes row, so a matching cache
    // entry means the per-turn config.set re-pin can be skipped — which also
    // avoids the pinned gateway's lazy-resume bug where `config.set fast`
    // validates against the profile default model instead of the session's
    // pinned one and rejects a model that does support fast mode.
    this.appliedSelections = new Map();
    // live sessionId -> { used, max }: how full the chat was after its last turn.
    this.sessionContext = new Map();
    // storedSessionId -> { sessionId, timer, running }: a compaction waiting
    // for the chat to stay quiet, or running in the background.
    this.idleCompactions = new Map();
    this.compactThresholdTokens = compactThresholdTokens;
    this.idleCompactQuietMs = idleCompactQuietMs;
    this.child = null;
    this.externalGateway = false;
    this.shutdownRequested = false;
  }

  endpoint() {
    if (this.configuredUrl) return withToken(this.configuredUrl, this.configuredToken);
    const token = this.gatewayToken ? `?token=${encodeURIComponent(this.gatewayToken)}` : '';
    return `ws://127.0.0.1:${this.port}/api/ws${token}`;
  }

  async ensureGateway() {
    if (this.shutdownRequested) throw new Error('Hermes gateway client closed');
    if (this.configuredUrl) return;
    if (this.gatewayReadyPromise) return this.gatewayReadyPromise;
    this.gatewayReadyPromise = (async () => {
      const alreadyListening = await this.probePortImpl(this.port, PORT_PROBE_TIMEOUT_MS);
      if (this.shutdownRequested) throw new Error('Hermes gateway client closed');
      if (alreadyListening) {
        if (!this.gatewayToken) {
          throw new Error(
            `Hermes gateway is already listening on 127.0.0.1:${this.port}; ` +
            'set MIAOS_HERMES_GATEWAY_TOKEN to connect to it'
          );
        }
        this.externalGateway = !this.child || this.child.exitCode !== null || this.child.signalCode !== null;
        return;
      }

      // Our own Hermes may still be starting: a slow computer takes many
      // seconds before it listens. Wait for it rather than start a second.
      const own = this.child;
      if (own && own.exitCode === null && own.signalCode === null) {
        const deadline = this.now() + GATEWAY_START_TIMEOUT_MS;
        while (this.child === own && own.exitCode === null && own.signalCode === null && this.now() < deadline) {
          if (this.shutdownRequested) throw new Error('Hermes gateway client closed');
          if (await this.probePortImpl(this.port, PORT_PROBE_TIMEOUT_MS)) return;
          await new Promise((resolve) => setTimeout(resolve, RETRY_DELAY_MS));
        }
        if (this.child === own && own.exitCode === null && own.signalCode === null) throw new Error('Hermes gateway is still starting');
      }

      if (!this.gatewayToken) {
        this.gatewayToken = crypto.randomBytes(32).toString('hex');
        if (!this.tokenFile) {
          throw new Error('MIAOS_HERMES_GATEWAY_TOKEN_FILE is required to start a local Hermes gateway.');
        }
        writeTokenFile(this.tokenFile, this.gatewayToken);
      }

      if (!this.launch) throw new Error('HERMES_BIN is required to start a local Hermes gateway.');

      if (typeof this.stopExternalGatewayImpl === 'function') {
        await this.stopExternalGatewayImpl(this.launch, this.env);
      }
      if (typeof this.stopStaleServersImpl === 'function') {
        await this.stopStaleServersImpl(this.env, { ownPid: this.child && this.child.pid });
      }
      if (this.shutdownRequested) throw new Error('Hermes gateway client closed');
      // Stores are changed only once no Hermes is running for this home, so
      // no live process can write its cached copy back over them. A reused,
      // already-listening gateway never reaches this point, and an old one
      // still draining after the stop skips the cleanup for this launch.
      if (this.beforeSpawn) {
        const exited = await this.waitForGatewayExitImpl(this.env);
        if (this.shutdownRequested) throw new Error('Hermes gateway client closed');
        if (exited) {
          await this.beforeSpawn();
        } else {
          console.warn('[hermes-auth] previous Hermes gateway may still be running; skipped profile key cleanup');
        }
      }
      if (this.shutdownRequested) throw new Error('Hermes gateway client closed');

      if (this.selectAutomaticPort) {
        this.port = await this.selectPortImpl(this.port);
        if (this.shutdownRequested) throw new Error('Hermes gateway client closed');
      }
      const gatewayEnv = { ...this.env };
      gatewayEnv.HERMES_DASHBOARD_SESSION_TOKEN = this.gatewayToken;
      // Toolsets are resolved by the profile attached to each session. Mia uses
      // the launch profile; bounded bots use Mia' restricted bot profile.
      // A process-global HERMES_TUI_TOOLSETS value would flatten those two
      // security postures and is therefore intentionally not set here.
      gatewayEnv.HERMES_TUI_MAX_TURNS = String(this.maxTurns);
      // Each command: 2 minutes unless the model asks for more, at most 10 in
      // the foreground; longer ones run in the background and report back.
      if (!gatewayEnv.TERMINAL_TIMEOUT) gatewayEnv.TERMINAL_TIMEOUT = '120';
      if (!gatewayEnv.TERMINAL_MAX_FOREGROUND_TIMEOUT) gatewayEnv.TERMINAL_MAX_FOREGROUND_TIMEOUT = '600';
      gatewayEnv.MIAOS_EXTERNAL_CHAT = '1';
      if (Object.keys(this.secretEnv).length) gatewayEnv[PROCESS_SECRETS_MARKER] = '1';
      // The desktop server owns both native chat sessions and cron ticks.
      // Running the scheduler inside this process prevents a second launchd
      // Hermes gateway from drifting onto different credentials/configuration.
      gatewayEnv.HERMES_DESKTOP = '1';
      const child = this.spawnImpl(
        this.launch.command,
        [...this.launch.prefixArgs, 'serve', '--host', '127.0.0.1', '--port', String(this.port), '--skip-build'],
        {
          env: gatewayEnv,
          // Never inherit the backend's cwd: on macOS that is inside the
          // installed .app bundle, which reinstalls rm -rf and re-copy. A
          // gateway that outlives a reinstall then sits on a deleted inode and
          // every os.getcwd() inside Hermes raises ENOENT (seen as
          // "config.set: [Errno 2] No such file or directory" on lazy-resume
          // model switches). HERMES_HOME survives reinstalls.
          cwd: gatewayEnv.HERMES_HOME || os.homedir(),
          detached: false,
          stdio: Object.keys(this.secretEnv).length ? ['pipe', 'ignore', 'ignore'] : 'ignore',
        }
      );
      if (Object.keys(this.secretEnv).length) sendProcessSecrets(child, this.secretEnv);

      // Mia owns only the local runtime it starts. Keep the child attached
      // so backend shutdown can terminate it; an already-listening external
      // runtime never reaches this branch and is therefore never adopted.
      this.externalGateway = false;
      this.child = child || null;
      if (child && typeof child.once === 'function') {
        const release = () => {
          if (this.child === child) this.child = null;
        };
        child.once('error', release);
        child.once('exit', release);
      }
    })();
    try {
      await this.gatewayReadyPromise;
    } finally {
      this.gatewayReadyPromise = null;
    }
  }

  failConnection(error) {
    for (const observation of this.interruptObservers.values()) observation.finish();
    const socket = this.socket;
    this.socket = null;
    this.readyPromise = null;
    for (const pending of this.pending.values()) pending.reject(error);
    this.pending.clear();
    for (const waiter of this.sessionReadyWaiters.values()) waiter.reject(error);
    this.sessionReadyWaiters.clear();
    this.sessionInfo.clear();
    this.unsolicitedTurns.clear();
    for (const entry of this.idleCompactions.values()) clearTimeout(entry.timer);
    this.idleCompactions.clear();
    this.sessionContext.clear();
    if (socket) {
      try { socket.close(); } catch (_) { /* already closed */ }
    }
  }

  // One live socket per client. A connect attempt that fails before ready
  // drops only its own socket: the connect loop retrying it still owns
  // readyPromise, so the next request waits on that loop instead of opening a
  // second socket. Frames from any socket but the current one are ignored;
  // Hermes sends a session's events to every socket attached to it, so a
  // leftover socket would deliver each reply twice.
  attachSocket(socket, resolve, reject) {
    const previous = this.socket;
    this.socket = socket;
    if (previous && previous !== socket) {
      try { previous.close(); } catch (_) { /* already closed */ }
    }
    let opened = false;
    let ready = false;
    const current = () => this.socket === socket;
    const abandon = (error) => {
      clearTimeout(timer);
      if (current()) this.socket = null;
      try { socket.close(); } catch (_) { /* already closed */ }
      reject(error);
    };
    const timer = setTimeout(() => {
      if (!ready) abandon(new Error('Hermes gateway connection timed out'));
    }, CONNECT_TIMEOUT_MS);

    const complete = () => {
      if (ready) return;
      ready = true;
      clearTimeout(timer);
      resolve();
    };

    socket.onopen = () => {
      opened = true;
    };
    socket.onmessage = (event) => {
      if (!current()) return;
      const raw = typeof event.data === 'string' ? event.data : String(event.data || '');
      for (const line of raw.split(/\r?\n/).map((value) => value.trim()).filter(Boolean)) {
        let frame;
        try { frame = JSON.parse(line); } catch (_) { continue; }
        if (frame.id !== undefined && frame.id !== null) {
          const pending = this.pending.get(String(frame.id));
          if (pending) {
            this.pending.delete(String(frame.id));
            pending.resolve(frame);
          }
          continue;
        }
        const params = frame && frame.params;
        if (frame.method !== 'event' || !params || typeof params !== 'object') continue;
        if (params.type === 'gateway.ready') complete();
        if (this.onEvent) {
          try { this.onEvent(params.type, params.payload || {}); } catch (_) { /* diagnostics must not break chat */ }
        }
        const sessionId = String(params.session_id || '');
        if (sessionId && params.type === 'session.info' && params.payload?.model && !params.payload.lazy) {
          this.sessionInfo.set(sessionId, params.payload);
          this.sessionReadyWaiters.get(sessionId)?.resolve(params.payload);
        }
        if (sessionId && params.type === 'error') {
          this.sessionReadyWaiters.get(sessionId)?.reject(new Error(params.payload?.message || 'Hermes agent initialization failed'));
        }
        if (sessionId) this.noteContextUsage(sessionId, params.payload && params.payload.usage);
        if (sessionId) this.routeSessionEvent(sessionId, params.type, params.payload || {});
      }
    };
    socket.onerror = (event) => {
      const error = event instanceof Error ? event : new Error('Hermes gateway WebSocket error');
      if (!opened || !ready) abandon(error);
      else if (current()) this.failConnection(error);
    };
    socket.onclose = () => {
      if (!ready) abandon(new Error('Hermes gateway WebSocket closed before ready'));
      else if (current()) this.failConnection(new Error('Hermes gateway WebSocket closed'));
    };
  }

  async connect() {
    if (this.readyPromise) return this.readyPromise;
    this.readyPromise = (async () => {
      await this.ensureGateway();
      const startedHere = this.child;
      const deadline = this.now() + (startedHere ? GATEWAY_START_TIMEOUT_MS : CONNECT_TIMEOUT_MS);
      let lastError = null;
      while (!this.shutdownRequested && this.now() < deadline) {
        if (startedHere && this.child !== startedHere) throw new Error('Hermes gateway exited before it was ready');
        try {
          await new Promise((resolve, reject) => {
            let socket;
            try { socket = new this.WebSocketImpl(this.endpoint()); } catch (error) { reject(error); return; }
            this.attachSocket(socket, resolve, reject);
          });
          return;
        } catch (error) {
          lastError = error;
          if (this.now() >= deadline) break;
          await new Promise((resolve) => setTimeout(resolve, RETRY_DELAY_MS));
        }
      }
      throw lastError || new Error('Hermes gateway unavailable');
    })().catch((error) => {
      this.readyPromise = null;
      throw error;
    });
    return this.readyPromise;
  }

  async request(method, params = {}, timeoutMs = REQUEST_TIMEOUT_MS, signal = null) {
    const finished = platformAdmission.enter();
    let issued = false, acknowledged = false;
    try {
      await this.connect();
      if (signal && signal.aborted) throw turnAbortError();
      const socket = this.socket;
      if (!socket || socket.readyState !== 1) throw new Error('Hermes gateway is not connected');
      const id = String(this.nextRequestId++);
      const frame = { jsonrpc: '2.0', id, method, params };
      return await new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
          this.pending.delete(id);
          const error = new Error(`${method}: timed out after ${timeoutMs}ms`);
          if (method === 'session.interrupt') error.code = 'GATEWAY_REQUEST_TIMEOUT';
          reject(error);
        }, timeoutMs);
        this.pending.set(id, {
          resolve: (response) => {
            acknowledged = true;
            clearTimeout(timer);
            try { resolve(resultOf(response, method)); } catch (error) { reject(error); }
          },
          reject: (error) => { clearTimeout(timer); reject(error); },
        });
        try {
          issued = true;
          socket.send(`${JSON.stringify(frame)}\n`);
        } catch (error) {
          clearTimeout(timer);
          this.pending.delete(id);
          reject(error);
        }
      });
    } finally {
      // A transport failure/timeout is not proof the remote operation ended.
      // Keep an activity hold until explicit lifecycle reconciliation rather
      // than letting a compaction or other remote job become false idle.
      if (!issued || acknowledged) finished();
    }
  }

  // Every submitted turn starts in 'pending': its events are held until
  // prompt.submit answers, because Hermes can start a goal turn between our
  // send and its reply, and that turn's answer is not ours.
  routeSessionEvent(sessionId, type, payload) {
    let observation = this.interruptObservers.get(sessionId);
    if (observation && (type === 'message.start' || (type === 'message.complete' && payload?.status !== 'interrupted'))) { observation.finish(); observation = null; }
    if (observation && type === 'message.complete' && payload?.status === 'interrupted') {
      const current = this.turns.get(sessionId);
      if (observation.eligible && (!current || current === observation.turn)) {
        observation.emit({ type: 'terminal', status: 'interrupted' });
      }
      observation.finish();
    }
    const turn = this.turns.get(sessionId);
    if (turn && turn.mode === 'pending') {
      turn.held.push([type, payload]);
      return;
    }
    if (turn && turn.mode === 'after-unsolicited') {
      // One goal turn runs ahead of ours: its start (if not seen yet) and
      // everything up to its completion belong to it; a later start is ours.
      if (type === 'message.start' && turn.goalStarted) {
        turn.mode = 'own';
      } else {
        if (type === 'message.start') turn.goalStarted = true;
        this.handleUnsolicitedEvent(sessionId, type, payload);
        if (type === 'message.complete') turn.mode = 'own';
        return;
      }
    }
    if (turn && turn.onEvent) {
      try { turn.onEvent(type, payload); } catch (_) { /* chat diagnostics must not break the turn */ }
    }
    if (turn) this.handleTurnEvent(turn, type, payload);
    else this.handleUnsolicitedEvent(sessionId, type, payload);
  }

  // Settle a pending turn once prompt.submit answers. "redirected"/"steered":
  // the streaming turn now answers this prompt, so it takes over that text.
  // "queued", or a goal turn still open when Hermes answered: that turn
  // finishes as its own reply and this prompt's turn follows it. Anything
  // else: Hermes started a fresh turn.
  settlePendingTurn(sessionId, turn, status) {
    if (!turn || turn.mode !== 'pending') return;
    const held = turn.held;
    turn.held = [];
    if (status === 'redirected' || status === 'steered') {
      const pending = this.unsolicitedTurns.get(sessionId);
      this.unsolicitedTurns.delete(sessionId);
      turn.text = pending ? pending.text : '';
      turn.mode = 'own';
    } else if (status === 'queued' || this.unsolicitedTurns.has(sessionId)) {
      turn.goalStarted = this.unsolicitedTurns.has(sessionId);
      turn.mode = 'after-unsolicited';
    } else {
      this.unsolicitedTurns.delete(sessionId);
      turn.mode = 'own';
    }
    for (const [type, payload] of held) this.routeSessionEvent(sessionId, type, payload);
  }

  handleTurnEvent(turn, type, payload) {
    if (type === 'message.delta') {
      turn.text += String(payload.text || '');
      return;
    }
    if (type === 'message.complete') {
      const text = String(payload.text || turn.text || '').trim();
      const artifacts = Array.isArray(payload.artifacts) ? payload.artifacts : [];
      if (payload.status === 'error') {
        // text is Hermes' summary for the chat; error keeps the provider's own words.
        turn.reject(Object.assign(new Error(text || payload.error || 'Hermes gateway turn failed'), {
          providerError: String(payload.error || ''),
          failureReason: String(payload.failure_reason || ''),
        }));
      } else if (!text && artifacts.length === 0) {
        turn.reject(Object.assign(new Error('Hermes gateway returned no reply text'), { code: NO_REPLY_CODE }));
      } else if (HERMES_NO_REPLY_NOTICE.test(text) && artifacts.length === 0) {
        // Hermes already asked the model again and gave up: its notice names
        // commands Mia does not have, so Mia says it in her own words.
        turn.reject(Object.assign(new Error('Hermes gateway returned no reply text'), { code: NO_REPLY_CODE, alreadyRetried: true }));
      } else {
        turn.resolve({
          text,
          ...(artifacts.length ? { artifacts } : {}),
        });
      }
      this.turns.delete(turn.sessionId);
    }
  }

  noteContextUsage(sessionId, usage) {
    const used = Number(usage && usage.context_used);
    const max = Number(usage && usage.context_max);
    if (used > 0 && max > 0) this.sessionContext.set(sessionId, { used, max });
  }

  idleCompactionDue(sessionId) {
    const context = this.sessionContext.get(sessionId);
    if (!context) return false;
    const hermesTrigger = Math.min(
      this.compactThresholdTokens,
      context.max * (context.max < SMALL_CONTEXT_WINDOW_TOKENS ? 0.75 : 0.5),
    );
    return context.used >= IDLE_COMPACT_SHARE * hermesTrigger;
  }

  // After a turn in a kept chat: compact it in the background once it has
  // stayed quiet, so the next messages do not stop for it.
  scheduleIdleCompaction({ sessionId, storedSessionId }) {
    if (!storedSessionId || this.idleCompactions.has(storedSessionId) || !this.idleCompactionDue(sessionId)) return;
    const entry = { sessionId, timer: null, running: null };
    entry.timer = setTimeout(() => this.startIdleCompaction(storedSessionId, entry), this.idleCompactQuietMs);
    if (typeof entry.timer.unref === 'function') entry.timer.unref();
    this.idleCompactions.set(storedSessionId, entry);
  }

  startIdleCompaction(storedSessionId, entry) {
    const { sessionId } = entry;
    const forget = () => {
      if (this.idleCompactions.get(storedSessionId) === entry) this.idleCompactions.delete(storedSessionId);
    };
    const busy = this.turns.has(sessionId) || this.unsolicitedTurns.has(sessionId)
      || [...this.operations].some(operation => operation.sessionId === sessionId);
    if (busy || this.shutdownRequested) { forget(); return; }
    // What the chat holds now is only known after its next turn.
    this.sessionContext.delete(sessionId);
    // A failed or refused compaction is tried again after the chat's next
    // turn, which reports its size again.
    entry.running = this.request('session.compress', { session_id: sessionId })
      .catch(() => {})
      .then(forget);
  }

  // A message that arrives while its chat is being compacted waits for the
  // rest of it: Hermes drops a summary whose chat changed under it, so
  // sending at once would waste the summary and compact again mid-turn.
  // One that arrives before the compaction started calls it off.
  async holdForIdleCompaction(match, signal) {
    if (!match) return;
    for (const [storedSessionId, entry] of [...this.idleCompactions]) {
      if (storedSessionId !== match && entry.sessionId !== match) continue;
      clearTimeout(entry.timer);
      if (!entry.running) {
        this.idleCompactions.delete(storedSessionId);
      } else if (signal) {
        let stop;
        const stopped = new Promise((resolve) => { stop = resolve; });
        signal.addEventListener('abort', stop, { once: true });
        try { await Promise.race([entry.running, stopped]); }
        finally { signal.removeEventListener('abort', stop); }
      } else {
        await entry.running;
      }
    }
  }

  setSessionEventHandler(handler) {
    this.onSessionEvent = typeof handler === 'function' ? handler : null;
  }

  // Events for a session with no run() waiting: Hermes chains /goal
  // continuation turns after a turn completes, starts a /loop wakeup turn when
  // one is due, and reports goal verdicts, loop endings and control-state
  // changes, all without a client request.
  handleUnsolicitedEvent(sessionId, type, payload) {
    const emit = (kind, data) => {
      if (!this.onSessionEvent) return;
      try { this.onSessionEvent(sessionId, kind, data); } catch (_) { /* a listener must not break the socket */ }
    };
    if (type === 'message.start') {
      this.unsolicitedTurns.set(sessionId, { text: '' });
      emit('turn.start', {});
      return;
    }
    if (type === 'message.delta') {
      const pending = this.unsolicitedTurns.get(sessionId) || { text: '' };
      pending.text += String(payload.text || '');
      this.unsolicitedTurns.set(sessionId, pending);
      return;
    }
    if (type === 'message.complete') {
      const pending = this.unsolicitedTurns.get(sessionId);
      this.unsolicitedTurns.delete(sessionId);
      emit('turn.complete', {
        text: String(payload.text || (pending && pending.text) || '').trim(),
        status: payload.status || 'complete',
        ...(payload.status === 'error' ? { providerError: String(payload.error || ''), failureReason: String(payload.failure_reason || '') } : {}),
        ...(Array.isArray(payload.artifacts) ? { artifacts: payload.artifacts } : {}),
      });
      return;
    }
    if (type === 'status.update' && payload.kind === 'goal' && payload.text) {
      emit('goal.status', { text: String(payload.text) });
      return;
    }
    // A /loop wakeup starting, and the loop finishing or pausing itself.
    if (type === 'status.update' && payload.kind === 'loop' && payload.text) {
      emit('loop.status', { text: String(payload.text) });
      return;
    }
    // Background workers keep going after the turn that started them.
    if (type.startsWith('subagent.')) {
      emit('worker', { type, payload });
      return;
    }
    if (type === 'session.control.update' && payload.control) {
      emit('control', { control: payload.control });
    }
  }

  async setToolProgressMode(mode) {
    const next = String(mode || '').trim().toLowerCase() === 'verbose' ? 'verbose' : 'all';
    this.toolProgressMode = next;
    this.env.HERMES_TUI_TOOL_PROGRESS = next;
    // Hermes applies config.set to the live session and its supported
    // gateway config path. This is called only after the user explicitly
    // changes the localhost development control. New detached gateways also
    // inherit the env value above; no Mia process owns the gateway.
    const sessionIds = Array.from(this.sessions);
    if (!this.socket || this.socket.readyState !== 1) return;
    const targets = sessionIds.length ? sessionIds : [null];
    await Promise.allSettled(targets.map((sessionId) => this.request('config.set', {
      key: 'verbose',
      value: next,
      ...(sessionId ? { session_id: sessionId } : {}),
    })));
  }

  async waitForSessionReady(sessionId) {
    if (this.sessionInfo.has(sessionId)) return this.sessionInfo.get(sessionId);
    return new Promise((resolve, reject) => {
      const finish = (error, info) => {
        clearTimeout(timer);
        this.sessionReadyWaiters.delete(sessionId);
        if (error) reject(error); else resolve(info);
      };
      const timer = setTimeout(() => finish(new Error('Hermes agent initialization timed out')), CONNECT_TIMEOUT_MS);
      this.sessionReadyWaiters.set(sessionId, {
        resolve: (info) => finish(null, info),
        reject: (error) => finish(error),
      });
    });
  }

  async applySessionSelection(sessionId, base, info) {
    // session.create acknowledges the requested model before the agent exists.
    // Its constructor can normalize that model. Wait for the live agent before
    // switching so a deferred build cannot overwrite a successful selection.
    if (info?.lazy && base.model) info = await this.waitForSessionReady(sessionId);
    // A lazily resumed session reports the profile's global default model in
    // its info, not the override persisted on the stored row, so that info
    // cannot prove the session already matches the picker. Only skip the
    // switch when a live agent reports the same model and provider.
    const current = info && typeof info === 'object' && !info.lazy ? info : null;
    const sameModel = Boolean(current) && base.model && String(current.model || '') === String(base.model);
    const sameProvider = Boolean(current) && (!base.provider
      || String(current.provider || '').toLowerCase() === String(base.provider).toLowerCase());
    if (base.model && !(sameModel && sameProvider)) {
      // config.set model without --global/--session pins the pick to this session only.
      // Choosing the model in the picker is the confirmation: Mia has no second prompt,
      // so without the flag Hermes holds back the switch and every retry fails the same way.
      const selected = await this.request('config.set', {
        session_id: sessionId,
        key: 'model',
        value: base.provider ? `${base.model} --provider ${base.provider}` : base.model,
        confirm_expensive_model: true,
      });
      if (selected.confirm_required) throw new Error(selected.confirm_message || selected.warning || 'Model selection requires confirmation');
    }
    if (base.fast !== undefined) {
      try {
        await this.request('config.set', {
          session_id: sessionId,
          key: 'fast',
          value: base.fast ? 'fast' : 'normal',
        });
      } catch (error) {
        // Pinned-gateway bug: on a lazily resumed session `config.set fast`
        // validates against the profile default model, not the session's
        // just-pinned one, and rejects fast mode the model actually supports.
        // Passing `fast` at session.create works, so the caller recreates the
        // session instead of failing the user's turn.
        if (base.fast === true && /fast mode is not available/i.test(String(error && error.message || ''))) {
          error.fastModeLazyResume = true;
        }
        throw error;
      }
    }
    if (base.reasoning_effort) {
      await this.request('config.set', {
        session_id: sessionId,
        key: 'reasoning',
        value: base.reasoning_effort,
      });
    }
    const live = this.sessionInfo.get(sessionId);
    if (base.model && live && (live.model !== base.model
      || (base.provider && String(live.provider || '').toLowerCase() !== String(base.provider).toLowerCase()))) {
      throw new Error('Hermes did not apply the selected model');
    }
  }

  async createOrResumeSession({ storedSessionId, seedMessages, title, options }) {
    const profile = options && typeof options.profile === 'string'
      ? options.profile.trim()
      : '';
    const base = {
      source: 'miaos-native',
      title: title || 'Mia conversation',
      close_on_disconnect: false,
      ...(profile ? { profile } : {}),
      ...(options && options.provider ? { provider: options.provider } : {}),
      ...(options && options.model ? { model: options.model } : {}),
      ...(options && options.fast !== undefined ? { fast: options.fast === true } : {}),
      ...(options && options.reasoningEffort ? { reasoning_effort: options.reasoningEffort } : {}),
      // options.artifactWorkspace is deliberately not sent: session.create
      // has no such field, and Hermes rejects unknown params. Bot artifacts
      // are validated against the derived workspace on Mia's side.
      ...(options && typeof options.workspaceDir === 'string' && options.workspaceDir
        ? { cwd: options.workspaceDir }
        : {}),
    };
    const selectionKey = JSON.stringify([
      base.model || '',
      String(base.provider || '').toLowerCase(),
      base.fast === undefined ? null : base.fast === true,
      base.reasoning_effort || '',
    ]);
    if (storedSessionId) {
      try {
        const resumed = await this.request('session.resume', {
          session_id: storedSessionId,
          source: 'miaos-native',
          ...(profile ? { profile } : {}),
        });
        if (resumed && resumed.session_id) {
          this.sessions.add(String(resumed.session_id));
          // Existing Hermes rows retain their old cwd. Rebind Mia's resumed
          // session to the app-owned workspace before the next turn so its
          // AGENTS.md chain and shell guard apply immediately after upgrade.
          // Hermes refuses cwd.set while a turn runs (a /goal continuation,
          // say). The rebind only matters for a session reopened idle, so a
          // busy one skips it and the message goes on to prompt.submit, where
          // Hermes redirects or queues it.
          const liveId = String(resumed.session_id);
          if (base.cwd && !this.turns.has(liveId) && !this.unsolicitedTurns.has(liveId)) {
            try {
              await this.request('session.cwd.set', { session_id: liveId, cwd: base.cwd });
            } catch (error) {
              if (!(error && error.gatewayError && error.code === 4009)) throw error;
            }
          }
          // session.resume ignores provider/model/fast/reasoning params: the
          // resumed row keeps whatever override it was created with, so a
          // conversation started on OpenAI stayed on OpenAI after the user
          // switched the picker to DeepSeek (401 "Incorrect API key"). Re-apply
          // the current selection through session-scoped config.set (the same
          // path as /model, /fast, /reasoning) before the next turn.
          const storedKey = String(resumed.session_key || storedSessionId);
          // Pins persist in the stored row: skip the per-turn re-pin when this
          // exact selection was already applied to this stored session, so an
          // unchanged picker never re-enters the gateway's lazy-resume
          // `config.set fast` bug.
          if (this.appliedSelections.get(storedKey) !== selectionKey) {
            await this.applySessionSelection(String(resumed.session_id), base, resumed.info);
            this.appliedSelections.set(storedKey, selectionKey);
          }
          return { sessionId: String(resumed.session_id), storedSessionId: storedKey };
        }
      } catch (error) {
        // Hermes state can be cleared independently of the native DB. Start a
        // fresh session in that case; transport/auth/provider errors must still
        // surface instead of silently creating a second conversation. A
        // fast-mode rejection on a lazy resume also falls through: session.create
        // accepts `fast` up front, so recreating (seeded with history below)
        // honors the user's speed pick instead of failing the turn.
        if (error.code !== 4007 && error.fastModeLazyResume !== true) throw error;
      }
    }
    const created = await this.request('session.create', {
      ...base,
      messages: Array.isArray(seedMessages) ? seedMessages : [],
    });
    if (!created || !created.session_id || !created.stored_session_id) {
      throw new Error('Hermes gateway did not return a persistent session id');
    }
    const createdSessionId = String(created.session_id);
    this.sessions.add(createdSessionId);
    // Some profile-backed Hermes sessions initialize their live agent from
    // the profile default even when session.create carries an explicit model.
    // Re-pin the requested selection before the first prompt, exactly as we
    // do after resume, so one-shot helpers cannot silently use that default.
    await this.applySessionSelection(createdSessionId, base, created.info);
    this.appliedSelections.set(String(created.stored_session_id), selectionKey);
    return { sessionId: createdSessionId, storedSessionId: String(created.stored_session_id) };
  }

  async modelOptions({ refresh = false, profile = '' } = {}) {
    if (typeof this.fetchImpl !== 'function') throw new Error('fetch is not available');
    await this.ensureGateway();
    const endpoint = new URL(this.endpoint());
    const token = this.configuredToken || this.gatewayToken || endpoint.searchParams.get('token') || '';
    endpoint.protocol = endpoint.protocol === 'wss:' ? 'https:' : 'http:';
    endpoint.pathname = '/api/model/options';
    endpoint.search = '';
    endpoint.searchParams.set('include_unconfigured', 'false');
    if (profile) endpoint.searchParams.set('profile', profile);
    if (refresh) endpoint.searchParams.set('refresh', 'true');
    let lastError = null;
    // The gateway socket can accept connections a fraction before its HTTP
    // model route is ready during a packaged-app launch. Retry only transport
    // and server-startup failures; authentication/client failures must surface.
    for (let attempt = 1; attempt <= MODEL_OPTIONS_ATTEMPTS; attempt += 1) {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), MODEL_OPTIONS_TIMEOUT_MS);
      try {
        const response = await this.fetchImpl(endpoint.toString(), {
          headers: token ? { Authorization: `Bearer ${token}` } : {},
          signal: controller.signal,
        });
        const raw = await response.text();
        let payload = null;
        try { payload = raw ? JSON.parse(raw) : null; } catch (_) { /* handled below */ }
        if (!response.ok) {
          const error = new Error(`Hermes gateway model inventory failed (${response.status})`);
          error.status = response.status;
          throw error;
        }
        if (!payload || !Array.isArray(payload.providers)) {
          throw new Error('Hermes gateway returned an invalid model inventory');
        }
        return payload;
      } catch (error) {
        lastError = error;
        const status = Number(error && error.status);
        const retryable = !status || status >= 500;
        if (!retryable || attempt === MODEL_OPTIONS_ATTEMPTS) throw error;
        await new Promise((resolve) => setTimeout(
          resolve,
          Math.min(2000, RETRY_DELAY_MS * 2 * attempt)
        ));
      } finally {
        clearTimeout(timer);
      }
    }
    throw lastError || new Error('Hermes gateway model inventory unavailable');
  }

  // Disconnect and clean slate must drop the in-memory agents: a live gateway
  // session keeps the credential it was built with and keeps answering after
  // `hermes auth logout` removed the key from auth.json.
  async closeLiveSessions() {
    const ids = Array.from(this.sessions);
    if (!ids.length) return 0;
    await this.connect();
    let closed = 0;
    for (const sessionId of ids) {
      try {
        await this.request('session.close', { session_id: sessionId });
        closed += 1;
      } catch (_) { /* already gone */ }
      this.sessions.delete(sessionId);
      this.sessionInfo.delete(sessionId);
    }
    return closed;
  }

  // Stored rows pin the provider, model, and API key a conversation was
  // created with (`model_override`); a reset must delete them, not just the
  // Mia-side conversation that pointed at them.
  async deleteStoredSessions(storedSessionIds, { profile } = {}) {
    const ids = Array.from(new Set((storedSessionIds || []).map((id) => String(id || '').trim()).filter(Boolean)));
    if (!ids.length) return 0;
    await this.connect();
    let deleted = 0;
    for (const sessionId of ids) {
      try {
        await this.request('session.delete', { session_id: sessionId, ...(profile ? { profile } : {}) });
        deleted += 1;
      } catch (error) {
        // 4007 = not found (already gone), 4023 = still live (closed above; a
        // race here is not worth failing the whole reset).
        if (error && error.code !== 4007 && error.code !== 4023) throw error;
      }
    }
    return deleted;
  }

  interrupt(sessionId, { onEvidence, signal = null, timeoutMs = INTERRUPT_TIMEOUT_MS } = {}) {
    sessionId = String(sessionId || '');
    let observation = this.interruptObservers.get(sessionId);
    if (!observation) {
      const callbacks = new Set(), history = [];
      const turn = this.turns.get(sessionId);
      observation = { turn, eligible: turn?.mode === 'own', callbacks, history,
        emit: evidence => {
          history.push(evidence);
          for (const callback of callbacks) { try { callback({ ...evidence }); } catch (_) {} }
        },
        finish: () => { clearTimeout(observation.timer); if (this.interruptObservers.get(sessionId) === observation) this.interruptObservers.delete(sessionId); },
      };
      this.interruptObservers.set(sessionId, observation);
      // Bounded metadata-only observation; never retain a terminal message body.
      observation.timer = setTimeout(() => observation.finish(), 30000); observation.timer.unref?.();
    }
    // A failed Stop can be retried: send a fresh request, keep observing.
    if (!observation.promise || observation.requestFailed || observation.requestSignal?.aborted) {
      observation.requestFailed = false;
      observation.requestSignal = signal;
      observation.promise = this.request('session.interrupt', { session_id: sessionId }, timeoutMs, signal).then(result => {
        if (result?.status !== 'interrupted') observation.requestFailed = true;
        observation.emit({ type: 'receipt', status: result?.status === 'interrupted' ? 'acknowledged' : result?.status === 'not_interrupted' ? 'not_interrupted' : 'failed' });
        return result;
      }, error => {
        observation.requestFailed = true;
        observation.emit({ type: 'receipt', status: error?.code === 'GATEWAY_REQUEST_TIMEOUT' ? 'timed_out' : 'failed' });
        throw error;
      });
    }
    if (typeof onEvidence === 'function') {
      observation.callbacks.add(onEvidence);
      for (const evidence of observation.history) { try { onEvidence({ ...evidence }); } catch (_) {} }
    }
    return observation.promise;
  }

  async steer(sessionId, text) {
    return this.request('session.steer', {
      session_id: String(sessionId || ''),
      text: String(text || ''),
    });
  }

  // Reaches the model sooner than steer: a model request in progress is
  // retried with this text, and a tool in progress is asked to yield. Work
  // already done is kept.
  async redirect(sessionId, text) {
    return this.request('session.redirect', {
      session_id: String(sessionId || ''),
      text: String(text || ''),
    });
  }

  startOperation(signal) {
    if (signal && signal.aborted) throw turnAbortError();
    const operation = { signal, sessionId: null, submitted: false, cancelPending: null, cancelAccepted: false };
    this.operations.add(operation);
    return operation;
  }

  assertOperationActive(operation) {
    if (operation.cancelAccepted || operation.signal?.aborted) throw turnAbortError();
  }

  async operationResult(operation, promise) {
    // Do not publish a reply/failure or start the next phase while Stop is
    // waiting for runtime acknowledgement. Failed cancellation leaves the
    // original operation running (or allows its actual completion through).
    const outcome = await Promise.resolve(promise).then(value => ({ value }), error => ({ error }));
    if (operation.cancelPending) await operation.cancelPending.catch(() => {});
    this.assertOperationActive(operation);
    if (outcome.error) throw outcome.error;
    return outcome.value;
  }

  async cancelTurn(signal, { timeoutMs = INTERRUPT_TIMEOUT_MS } = {}) {
    if (!signal) throw new Error('Runtime cancellation requires a dispatch signal');
    const existing = this.cancellations.get(signal);
    if (existing) return existing;
    const operations = [...this.operations].filter(operation => operation.signal === signal);
    const sessions = [...new Set(operations.filter(operation => operation.submitted).map(operation => operation.sessionId).filter(Boolean))];
    let timer;
    // Separate from the dispatch signal: a failed Stop must leave the turn
    // running, but an unsent interrupt must not escape after its deadline.
    const interruptController = new AbortController();
    const attempt = Promise.resolve().then(async () => {
      try {
        await Promise.race([
          Promise.all(sessions.map(async sessionId => {
            const result = await this.interrupt(sessionId, { signal: interruptController.signal, timeoutMs });
            if (!result || result.status !== 'interrupted') throw new Error('Runtime interrupt was not acknowledged');
          })),
          new Promise((_, reject) => { timer = setTimeout(() => reject(new Error('Runtime interrupt timed out; try stopping again')), timeoutMs); }),
        ]);
        for (const operation of operations) operation.cancelAccepted = true;
        return { status: 'interrupted' };
      } finally {
        clearTimeout(timer);
        interruptController.abort();
      }
    });
    this.cancellations.set(signal, attempt);
    for (const operation of operations) operation.cancelPending = attempt;
    try { return await attempt; }
    catch (error) {
      // An active operation remains reachable for retry. Do not abort or
      // mark it stopped because an interrupt failed; an independent turn
      // completion/transport failure may still settle the original work.
      if (this.cancellations.get(signal) === attempt) this.cancellations.delete(signal);
      throw error;
    }
  }

  async run({
    storedSessionId,
    seedMessages,
    title,
    message,
    options,
    imagePaths = [],
    onEvent = null,
    onSession = null,
    signal = null,
  }) {
    const operation = this.startOperation(signal);
    try {
      await this.holdForIdleCompaction(storedSessionId, signal);
      this.assertOperationActive(operation);
      const session = await this.operationResult(operation, this.createOrResumeSession({ storedSessionId, seedMessages, title, options }));
      operation.sessionId = session.sessionId;
      await this.holdForIdleCompaction(session.sessionId, signal);
      if (typeof onSession === 'function') onSession(session);
      this.assertOperationActive(operation);
      for (const imagePath of Array.isArray(imagePaths) ? imagePaths : []) {
        await this.operationResult(operation, this.request('image.attach', {
          session_id: session.sessionId,
          path: String(imagePath || ''),
        }, REQUEST_TIMEOUT_MS, signal));
      }
      let steps = 0;
      const countSteps = (type, payload) => {
        if (type === 'tool.start') steps += 1;
        if (typeof onEvent === 'function') onEvent(type, payload);
      };
      let completed;
      try {
        completed = await this.submitTurn(session, message, { onEvent: countSteps, signal, operation });
      } catch (error) {
        if (error && error.code === NO_REPLY_CODE && error.alreadyRetried) error.steps = steps;
        if (!error || error.code !== NO_REPLY_CODE || error.alreadyRetried || (signal && signal.aborted)) throw error;
        try {
          completed = await this.submitTurn(session, NO_REPLY_PROMPT, { onEvent: countSteps, signal, operation });
        } catch (retryError) {
          if (retryError && retryError.code === NO_REPLY_CODE) retryError.steps = steps;
          throw retryError;
        }
      }
      if (options && options.compactWhenIdle === true) this.scheduleIdleCompaction(session);
      return {
        text: completed.text,
        storedSessionId: session.storedSessionId,
        ...(Array.isArray(completed.artifacts) ? { artifacts: completed.artifacts } : {}),
      };
    } finally {
      this.operations.delete(operation);
    }
  }

  // One prompt.submit on an open session, resolved by its message.complete.
  async submitTurn(session, message, { onEvent = null, signal = null, operation = null } = {}) {
    const existing = this.turns.get(session.sessionId);
    if (existing) throw new Error('Hermes gateway session already has a running turn');
    this.interruptObservers.get(session.sessionId)?.finish();
    const ownsOperation = !operation;
    operation = operation || this.startOperation(signal);
    this.assertOperationActive(operation);
    operation.sessionId = session.sessionId;
    let turn = null;
    const result = new Promise((resolve, reject) => {
      turn = {
        sessionId: session.sessionId,
        text: '',
        resolve,
        reject,
        onEvent: typeof onEvent === 'function' ? onEvent : null,
        mode: 'pending',
        held: [],
      };
      this.turns.set(session.sessionId, turn);
    });
    let rejectAbort = null;
    const aborted = new Promise((resolve, reject) => { rejectAbort = reject; });
    const onAbort = () => {
      if (!operation.cancelAccepted) this.interrupt(session.sessionId).catch(() => {});
      rejectAbort(turnAbortError());
    };
    if (signal) signal.addEventListener('abort', onAbort, { once: true });
    try {
      this.assertOperationActive(operation);
      operation.submitted = true;
      const submitted = this.request('prompt.submit', { session_id: session.sessionId, text: String(message || '') }, REQUEST_TIMEOUT_MS, signal);
      const accepted = await this.operationResult(operation, signal ? Promise.race([submitted, aborted]) : submitted);
      this.settlePendingTurn(session.sessionId, turn, accepted && accepted.status);
      return await this.operationResult(operation, signal ? Promise.race([result, aborted]) : result);
    } catch (error) {
      if (this.turns.get(session.sessionId) === turn) this.turns.delete(session.sessionId);
      // Events held for a turn that never started belong to the goal turn.
      const held = turn && turn.mode === 'pending' ? turn.held : [];
      if (turn) turn.held = [];
      for (const [type, payload] of held) this.handleUnsolicitedEvent(session.sessionId, type, payload);
      throw error;
    } finally {
      if (signal) signal.removeEventListener('abort', onAbort);
      if (ownsOperation) this.operations.delete(operation);
    }
  }

  // Run a Hermes slash command (/goal, /loop, /compress) on the
  // conversation's session. Commands go through command.dispatch; sent as
  // prompt text they would only reach the model. A command that starts work
  // (setting a goal) answers with a notice plus the first turn's prompt.
  async runCommand({
    storedSessionId,
    seedMessages,
    title,
    options,
    name,
    arg = '',
    onEvent = null,
    onSession = null,
    onNotice = null,
    signal = null,
  }) {
    const operation = this.startOperation(signal);
    try {
      await this.holdForIdleCompaction(storedSessionId, signal);
      this.assertOperationActive(operation);
      const session = await this.operationResult(operation, this.createOrResumeSession({ storedSessionId, seedMessages, title, options }));
      operation.sessionId = session.sessionId;
      await this.holdForIdleCompaction(session.sessionId, signal);
      if (typeof onSession === 'function') onSession(session);
      this.assertOperationActive(operation);
      let dispatched;
      try {
        operation.submitted = true;
        dispatched = await this.operationResult(operation, this.request('command.dispatch', {
          session_id: session.sessionId,
          name: String(name || ''),
          arg: String(arg || ''),
        }, REQUEST_TIMEOUT_MS, signal));
      } catch (error) {
        // Hermes' own refusal ("session busy", "no active goal", bad
        // arguments) is the answer to show; transport failures still throw.
        if (error && error.gatewayError) {
          const detail = String(error.gatewayError.message || error.message || '').trim();
          return { text: detail || `/${name} failed`, storedSessionId: session.storedSessionId, sessionId: session.sessionId, commandError: true };
        }
        throw error;
      }
      const result = dispatched && typeof dispatched === 'object' ? dispatched : {};
      if (result.type === 'send' && result.message) {
        if (result.notice && typeof onNotice === 'function') await this.operationResult(operation, onNotice(String(result.notice)));
        const completed = await this.submitTurn(session, result.message, { onEvent, signal, operation });
        return {
          text: completed.text,
          storedSessionId: session.storedSessionId,
          sessionId: session.sessionId,
          ...(Array.isArray(completed.artifacts) ? { artifacts: completed.artifacts } : {}),
        };
      }
      return {
        text: String(result.output || result.notice || '').trim() || `/${name} done.`,
        storedSessionId: session.storedSessionId,
        sessionId: session.sessionId,
      };
    } finally {
      this.operations.delete(operation);
    }
  }

  // Frontend-safe goal/loop state of a live session (null goal = none).
  async readSessionControl(sessionId) {
    const result = await this.request('session.control.read', { session_id: String(sessionId || '') });
    return result && result.control ? result.control : null;
  }

  // Stop the gateway this client started and wait for it to exit, so a fresh
  // client can start a new one instead of probing a port the dying process
  // still holds. Resolves false when no owned gateway was running (an external
  // gateway is never adopted, so it is never restarted either).
  async isListening() {
    return this.probePortImpl(this.port, PORT_PROBE_TIMEOUT_MS);
  }

  async waitForListenerExit(timeoutMs = 2000) {
    const deadline = Date.now() + timeoutMs;
    while (await this.isListening()) {
      if (Date.now() >= deadline) return false;
      await new Promise(resolve => setTimeout(resolve, 25));
    }
    return true;
  }

  async stopOwnedGateway(timeoutMs = 10000) {
    // Terminal even when startup has not reached process creation yet.
    this.shutdownRequested = true;
    const starting = this.gatewayReadyPromise;
    this.failConnection(new Error('Hermes gateway restarting'));
    // A pending external-stop or cleanup must finish before credentials can
    // change. Cancellation guards prevent that startup from spawning afterward.
    if (starting) await starting.catch(() => {});
    const child = this.child;
    this.sessions.clear();
    if (!child || child.exitCode !== null || child.signalCode !== null) {
      this.child = null;
      return false;
    }
    if (typeof child.kill !== 'function') throw new Error('Owned agent gateway could not be stopped');
    const exited = new Promise(resolve => child.once('exit', () => resolve(true)));
    try { child.kill('SIGTERM'); } catch (_) { throw new Error('Owned agent gateway could not be stopped'); }
    const wait = ms => new Promise(resolve => setTimeout(() => resolve(false), ms).unref());
    let clean = await Promise.race([exited, wait(timeoutMs)]);
    if (!clean) {
      try { child.kill('SIGKILL'); } catch (_) { throw new Error('Owned agent gateway could not be stopped'); }
      clean = await Promise.race([exited, wait(2000)]);
    }
    if (!clean) throw new Error('Owned agent gateway did not exit; connection changes were not applied');
    this.child = null;
    return true;
  }

  close() {
    for (const observation of this.interruptObservers.values()) observation.finish();
    this.shutdownRequested = true;
    this.failConnection(new Error('Hermes gateway client closed'));
    const child = this.child;
    this.child = null;
    if (child && child.exitCode === null && child.signalCode === null && typeof child.kill === 'function') {
      try { child.kill('SIGTERM'); } catch (_) { /* child already exited */ }
    }
  }
}

module.exports = {
  bindableGatewayPort,
  ledgerServePids,
  stopStaleHermesServers,
  waitForRecordedGatewayExit,
  HermesGatewayClient,
  DEFAULT_PORT,
};
