"use strict";

const {
  app,
  BrowserWindow,
  dialog,
  ipcMain,
  Menu,
  Notification,
  session,
  shell,
  safeStorage,
  WebContentsView,
  autoUpdater: nativeAutoUpdater,
  protocol,
} = require("electron");
const http = require("node:http");
const net = require("node:net");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const crypto = require("node:crypto");
const { createRequire } = require("node:module");
const { spawn } = require("node:child_process");
const { pathToFileURL } = require("node:url");
const { BROWSER_PARTITION, createBrowser } = require("./browser.cjs");
const { findApp } = require("./app-address.cjs");
const { APP_PARTITION_PREFIX, APP_SCHEME_PRIVILEGES, appIdentity, createAppPanes, localAppRoot, teamAppIdentity, teamAppPreviewIdentity, teamAppRoot } = require("./app-sandbox.cjs");
const { createActorDiagnostics } = require("./browser-actor-diagnostics.cjs");
const { mainWindowLinkAction } = require("./main-navigation.cjs");
const { createExternalLinkQueue, isWebLink, webLinksFromArgv } = require("./external-links.cjs");
const { sanitizeUserAgent, installClientHints } = require("./browser-identity.cjs");
const { createGhostBridge } = require("./mia-ghost-bridge.cjs");
const { createBrowserWorkBroker } = require("./browser-work-broker.cjs");
const { loadBrowserWorkKey } = require("./browser-work-key.cjs");
const { createBrowserWorkDispatch } = require("./browser-work-dispatch.cjs");
const { resolveMiaFolder } = require("./mia-folder.cjs");
const { createClerkCredentialStore } = require("./clerk-credential-store.cjs");
const { createGoogleWorkspaceBroker } = require("./google-workspace-broker.cjs");
const { isAuthSender, createDesktopAuth, registerAuthProtocol } = require("./clerk-desktop-ipc.cjs");
const { createAccountProfiles, profileEnvironment, tokenSubject } = require("./account-profiles.cjs");
const ACCOUNTS_CHANNEL = "miaos-accounts";
const { openClerkBrowser } = require("./clerk-browser-open.cjs");
const { attachUpdateReadiness, scheduleUpdateChecks } = require("./update-readiness.cjs");
const { discoverClaudeCodeCommand, createClaudeCodeManager } = require("./claude-code.cjs");
const { createDesktopNotifications } = require("./desktop-notifications.cjs");
const { createQuitShutdown, installQuitSignalHandlers, stopProcessGroup } = require("./process-shutdown.cjs");

const googleAuthOpenSecret = crypto.randomBytes(32).toString("base64url");

// The packaged runtime layout is platform-specific: Windows venvs place
// executables in Scripts\ instead of bin/, python-build-standalone ships
// python.exe at the python runtime root (beside Lib\ and DLLs\) instead of
// bin/python3.11, and packaged launchers are .cmd batch files instead of
// extensionless shell scripts. These helpers are the single source of truth
// for those differences.
function venvBinDir(venvRoot) {
  return path.join(venvRoot, process.platform === "win32" ? "Scripts" : "bin");
}

function venvPythonPath(venvRoot) {
  return path.join(venvBinDir(venvRoot), process.platform === "win32" ? "python.exe" : "python");
}

function bundledPythonPath(pythonRoot) {
  return process.platform === "win32"
    ? path.join(pythonRoot, "python.exe")
    : path.join(pythonRoot, "bin", "python3.11");
}

function runtimeLauncherPath(binDir, name) {
  return path.join(binDir, process.platform === "win32" ? `${name}.cmd` : name);
}

// gws is a native binary on every platform (no python wrapper), so on
// Windows it ships as bin\gws.exe rather than a .cmd launcher.
function nativeRuntimeBinaryPath(binDir, name) {
  return path.join(binDir, process.platform === "win32" ? `${name}.exe` : name);
}

// A source checkout launched with MIA_DEV_DATA_ROOT keeps every desktop
// artifact — renderer state, cookies, logs, and the browser bridge — under
// its own data root instead of Electron's default userData. A dev run and
// the installed bundle can then coexist without sharing sign-in profiles or
// fighting over one bridge socket. Packaged builds keep the default.
const DEV_DATA_ROOT = app.isPackaged ? "" : String(process.env.MIA_DEV_DATA_ROOT || "").trim();
if (DEV_DATA_ROOT) app.setPath("userData", path.join(path.resolve(DEV_DATA_ROOT), "desktop"));

const PACKAGED_RUNTIME_ROOT = app.isPackaged ? path.join(process.resourcesPath, "runtime") : "";
const PACKAGED_HERMES_BIN = PACKAGED_RUNTIME_ROOT
  ? runtimeLauncherPath(path.join(PACKAGED_RUNTIME_ROOT, "bin"), "hermes")
  : "";
// A dev launch keeps its own data root, so the Hermes it talks to must be
// named explicitly. Without that, the defaults below would point Hermes at
// an empty data folder and whatever python3 is first on PATH, and Mia would
// silently lose its model keys. -> problem message, or "" when it is fine.
function devModeRuntimeProblem(env = process.env, devDataRoot = DEV_DATA_ROOT) {
  if (!devDataRoot) return "";
  const missing = ["HERMES_HOME", "HERMES_PYTHON"].filter(name => !String(env[name] || "").trim());
  if (!missing.length) return "";
  return `Dev mode is missing ${missing.join(" and ")}. Start it with scripts/dev_mode.sh.`;
}

function developmentHermesBinary(env = process.env, exists = fs.existsSync, platform = process.platform) {
  const explicit = env.MIAOS_HERMES_BIN || env.HERMES_BIN;
  if (explicit) return String(explicit).trim();
  // A bare dev launch must use the installed Mia runtime, not an unrelated
  // personal Hermes checkout. Its wrapper selects the bundled Python too.
  const bundled = "/Applications/Mia.app/Contents/Resources/runtime/bin/hermes";
  if (platform === "darwin" && exists(bundled)) return bundled;
  const personal = path.join(os.homedir(), ".local", "bin", "hermes");
  return exists(personal) ? personal : "";
}
const HERMES_BIN = String(app.isPackaged
  ? PACKAGED_HERMES_BIN
  : developmentHermesBinary()).trim();

function isEngineeringRoot(candidate) {
  return Boolean(candidate)
    && fs.existsSync(path.join(candidate, "backend", "server.js"))
    && fs.existsSync(path.join(candidate, "frontend"));
}

function findEngineeringRoot() {
  const candidates = [];
  if (process.env.MIAOS_ENGINEERING_ROOT) {
    candidates.push(process.env.MIAOS_ENGINEERING_ROOT);
  }
  // Packaged builds carry the tracked backend and frontend beside app.asar in
  // Contents/Resources. Development builds continue to discover the checkout.
  if (process.resourcesPath) candidates.push(process.resourcesPath);

  let current = path.resolve(__dirname);
  for (let depth = 0; depth < 12; depth += 1) {
    candidates.push(current, path.join(current, "engineering"));
    const parent = path.dirname(current);
    if (parent === current) break;
    current = parent;
  }

  for (const candidate of candidates) {
    const resolved = path.resolve(candidate);
    if (isEngineeringRoot(resolved)) return resolved;
  }

  throw new Error(
    "Mia engineering root could not be resolved; set MIAOS_ENGINEERING_ROOT to a valid installation root."
  );
}

const ENGINEERING_ROOT = findEngineeringRoot();
const BACKEND_ROOT = path.join(ENGINEERING_ROOT, "backend");
const BACKEND_ENTRYPOINT = path.join(BACKEND_ROOT, "server.js");
const BACKEND_START_TIMEOUT_MS = 180000;
const RENDERER_START_TIMEOUT_MS = 120000;
const PORT_RELEASE_WAIT_MS = 15000;
const { PROCESS_SECRETS_MARKER, sendProcessSecrets } = require(path.join(BACKEND_ROOT, "process-secrets.js"));
const { CLERK_INSTANCES, PREVIOUS_PRODUCTION_ISSUER, resolveClerkConfig } = require(path.join(BACKEND_ROOT, "clerk-config.js"));
const requireBackendDependency = createRequire(BACKEND_ENTRYPOINT);
const dotenv = requireBackendDependency("dotenv");
const RENDERER_ENTRYPOINT = path.join(__dirname, "renderer", "index.html");
const ARTIFACT_TOOLBAR_ENTRYPOINT = path.join(__dirname, "renderer", "artifact-toolbar.html");
const ARTIFACT_START_ENTRYPOINT = path.join(__dirname, "renderer", "artifact-start.html");
const { requiredConfiguredExecutable } = require(path.join(BACKEND_ROOT, "runtime-paths.js"));
const MIA_ICON_PATH = path.join(__dirname, "..", "assets", "mia-512.png");
const MIA_LINUX_ICON_PATH = path.join(__dirname, "..", "assets", "mia-512-linux.png");
const MIA_MAC_ICON_PATH = app.isPackaged
  ? path.join(process.resourcesPath, "electron.icns")
  : path.join(__dirname, "..", "assets", "mia.icns");
const PREFERRED_PORT = Number(process.env.MIAOS_PORT) || 4870;
// Only before the app is ready, so at load: apps run under their own scheme.
protocol.registerSchemesAsPrivileged([APP_SCHEME_PRIVILEGES]);
// No persist: prefix is intentional: artifact previews must not retain cookies
// or other browsing state between app launches.
const ARTIFACT_PARTITION = "miaos-artifacts";
const ARTIFACT_TOOLBAR_HEIGHT = 52;
const RENDERER_STATE_FILENAME = "miaos-renderer-state.json";
const BACKEND_LEASE_FILENAME = "miaos-backend-owner.json";
const AUTH_HOSTS = new Set([
  "auth.openai.com",
  "chatgpt.com",
  "accounts.x.ai",
  "x.ai",
  "accounts.google.com",
  "drive.google.com",
  "docs.google.com",
  "sheets.google.com",
]);
// The backend reads install-specific settings from .env.local. Read the same
// public Clerk tuple here so Electron's navigation allowlist cannot drift from
// the verifier when a packaged install is configured without shell exports.
function desktopClerkEnvironment() {
  const envFile = process.env.MIAOS_ENV_FILE
    || (app.isPackaged ? path.join(app.getPath("userData"), ".env.local") : path.join(BACKEND_ROOT, ".env.local"));
  let fileEnvironment = {};
  try { fileEnvironment = dotenv.parse(fs.readFileSync(envFile, "utf8")); } catch (_) { /* optional file */ }
  return {
    ...fileEnvironment,
    ...process.env,
    // A signed installation always requires Clerk, even if an old local
    // development setting remains in its user-data environment file.
    ...(app.isPackaged ? { MIAOS_NO_AUTH: "0", MIAOS_CLERK_AUTH: "1" } : {}),
  };
}

function desktopAuthEnvironment(packaged, environment = process.env) {
  if (packaged) return {
    MIAOS_DESKTOP_PACKAGED: "1",
    MIAOS_NO_AUTH: "0",
    MIAOS_CLERK_AUTH: "1",
  };
  return {
    MIAOS_DESKTOP_PACKAGED: "0",
    MIAOS_NO_AUTH: environment.MIAOS_DESKTOP_NO_AUTH
      || (/^(0|false)$/i.test(environment.MIAOS_CLERK_AUTH || "") ? "1" : "0"),
    ...(environment.MIAOS_CLERK_AUTH ? { MIAOS_CLERK_AUTH: environment.MIAOS_CLERK_AUTH } : {}),
  };
}

// Set this before Electron creates its native application menu so development
// runs are branded as Mia too. This must also precede app.getPath("userData"):
// that path selects the packaged .env.local read by desktopClerkEnvironment.
// A diagnostic dev copy must not ask for the installed app's Keychain item.
app.setName(!app.isPackaged && process.env.MIA_DEV_CHROME_HANDOFF_TEST === "1"
  ? "Mia Chrome Handoff Test" : "Mia");
const CLERK_CONFIG = resolveClerkConfig(desktopClerkEnvironment());
const CLERK_ISSUER_ORIGIN = CLERK_CONFIG.issuerOrigin;
const CLERK_OAUTH_CALLBACK_ORIGIN = CLERK_CONFIG.oauthCallbackOrigin;

// A cloud machine has no graphics device. Chrome's software fallback there
// crashes under page captures and, after three crashes, takes Mia down with it.
if (process.platform === "linux" && !fs.existsSync("/dev/dri")) app.disableHardwareAcceleration();
// Virtual displays can expose a display controller without a rendering device.
// Avoid sending multiple interpolated frames for each remote wheel event.
if (process.platform === "linux" && (process.env.MIA_FULL_BROWSER_DIR || !fs.existsSync("/dev/dri/renderD128"))) {
  app.commandLine.appendSwitch("disable-smooth-scrolling");
}

// Development and packaged launches deliberately share Mia's user-data
// directory. Use Electron's process-wide lock so they cannot create competing
// renderer/GPU trees against that same profile.
const hasSingleInstanceLock = app.requestSingleInstanceLock();
if (!hasSingleInstanceLock) app.quit();

// The lock above stays on the shared data folder, so only one account runs at a
// time. Everything from here on uses the folder of the account that is open.
const accountProfiles = createAccountProfiles({
  rootDir: app.getPath("userData"),
  issuer: CLERK_ISSUER_ORIGIN,
  legacyIssuer: CLERK_ISSUER_ORIGIN === CLERK_INSTANCES.production.issuer ? PREVIOUS_PRODUCTION_ISSUER : "",
});
if (hasSingleInstanceLock) {
  accountProfiles.prune({ documentsDir: app.getPath("documents") });
  const openAccount = accountProfiles.active();
  if (!openAccount.isDefault) {
    fs.mkdirSync(openAccount.dir, { recursive: true, mode: 0o700 });
    app.setPath("userData", openAccount.dir);
    Object.assign(process.env, profileEnvironment(openAccount, { documentsDir: app.getPath("documents") }));
  }
}

let mainWindow = null;
let startupWindow = null;
let startupHandoff = false;
let startupComplete = false;
let nativeBrowser = null;
let browserWorkBroker = null;
let browserWorkKey = null;
let backendProcess = null;
let backendProcessUrl = null;
let backendUrl = null;
let isQuitting = false;
let ghostBridge = null;
let googleWorkspaceBroker = null;
let appPanes = null;
let artifactToolbarView = null;
let artifactView = null;
let artifactPanelVisible = false;
let artifactDisplayUrl = "";
let artifactLastError = "";
let artifactSessionConfigured = false;
let developmentRefreshPending = false;
let packagedRuntimePrepared = null;
let autoUpdateConfigured = false;
let autoUpdateCheckInFlight = null;
let autoUpdateCheckInteractive = false;
let autoUpdateCheckTimer = null;
let miaAutoUpdater = null;
let nativeAuthProtocolReady = false;
const desktopAuth = createDesktopAuth({
  ipcMain,
  log: desktopLog,
  getWindow: () => mainWindow,
  getBackendUrl: () => backendUrl,
  getClient: () => {
    if (!CLERK_CONFIG.enabled) throw new Error("Clerk is not enabled");
    const { createNativeClerkClient } = require("./clerk-native-auth.cjs");
    return createNativeClerkClient({
      issuer: CLERK_ISSUER_ORIGIN,
      storage: createClerkCredentialStore({ directory: app.getPath("userData"), issuer: CLERK_ISSUER_ORIGIN, safeStorage }),
    });
  },
  openExternal: url => openClerkBrowser(url, { openExternal: value => shell.openExternal(value) }),
  browserFallback: process.platform === "linux",
  canOpenGoogle: () => nativeAuthProtocolReady,
});

function receiveAuthCallback(value) {
  // An unsolicited/cold-launch URL never creates a sign-in attempt. The
  // in-memory pending flow owns its nonce and state; URLs are never logged.
  return desktopAuth.acceptCallback(value).then(accepted => {
    if (accepted) activateMainWindow();
    return accepted;
  }).catch(() => {
    desktopLog("Native sign-in callback could not be completed");
    return false;
  });
}
const externalLinks = createExternalLinkQueue({ open: url => void openLinkInMiaBrowser(url) });
// Windows and Linux pass the link on the command line of a cold start. macOS
// sends it through open-url instead, and can do so before the app is ready.
for (const url of webLinksFromArgv(process.argv.slice(1))) externalLinks.receive(url);
app.on("open-url", (event, value) => {
  event.preventDefault();
  if (!isWebLink(value)) return receiveAuthCallback(value);
  externalLinks.receive(value);
  if (startupComplete) activateMainWindow();
});

const UPDATE_GITHUB_OWNER = "luislozanogmia";
const UPDATE_GITHUB_REPO = "miamultiplayer";

function configuredUpdateFeedUrl() {
  const value = String(process.env.MIAOS_UPDATE_FEED_URL || "").trim();
  if (!value) return "";
  try {
    const url = new URL(value);
    if (url.protocol !== "https:") throw new Error("the update feed must use HTTPS");
    return url.toString();
  } catch (error) {
    desktopLog(`update feed rejected: ${error.message}`);
    return "";
  }
}

function resolveAutoUpdater() {
  if (miaAutoUpdater) return miaAutoUpdater;
  try {
    miaAutoUpdater = require("electron-updater").autoUpdater;
  } catch (error) {
    desktopLog(`electron-updater unavailable: ${error.message}`);
    return null;
  }
  return miaAutoUpdater;
}

function updateMessage(options) {
  if (!dialog || typeof dialog.showMessageBox !== "function") return Promise.resolve({ response: 1 });
  const window = mainWindow && !mainWindow.isDestroyed() ? mainWindow : undefined;
  return dialog.showMessageBox(window, options);
}

// Where an update stands, for the page to show while it downloads.
let updateState = { phase: "idle" };
let offerUpdateInstall = null;
let forceUpdateInstall = null;
function showUpdateState(state) {
  updateState = state;
  if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.send("miaos-update-state", state);
}

function configureAutoUpdates() {
  if (autoUpdateConfigured) return true;
  // electron-updater covers both desktop targets: signed zip/dmg feeds on
  // macOS and the per-user NSIS installer on Windows.
  if (!app.isPackaged || !["darwin", "win32"].includes(process.platform)) return false;
  const autoUpdater = resolveAutoUpdater();
  if (!autoUpdater || typeof autoUpdater.setFeedURL !== "function") return false;
  const feedUrl = configuredUpdateFeedUrl();
  if (feedUrl) autoUpdater.setFeedURL({ provider: "generic", url: feedUrl });
  else autoUpdater.setFeedURL({ provider: "github", owner: UPDATE_GITHUB_OWNER, repo: UPDATE_GITHUB_REPO });
  autoUpdater.autoDownload = false;
  autoUpdater.autoInstallOnAppQuit = true;
  autoUpdater.logger = { info: desktopLog, warn: desktopLog, error: desktopLog, debug: () => {} };
  const updateReadiness = attachUpdateReadiness({
    updater: autoUpdater, nativeUpdater: nativeAutoUpdater, platform: process.platform,
    directories: [app.getPath("userData"), app.getPath("temp"), path.dirname(app.getPath("exe"))],
    notify: updateMessage, log: desktopLog, onState: showUpdateState,
  });
  offerUpdateInstall = updateReadiness.offerInstall;
  forceUpdateInstall = updateReadiness.forceInstall;
  autoUpdater.on("update-not-available", () => {
    if (!autoUpdateCheckInteractive) return;
    updateMessage({
      type: "info",
      title: "Mia is up to date",
      message: `Mia ${app.getVersion()} is the latest available version.`,
      buttons: ["OK"],
    });
  });
  autoUpdater.on("error", (error) => {
    if (updateReadiness.handledError(error)) return;
    desktopLog(`auto update failed: ${error && error.message || "unknown error"}`);
    if (!autoUpdateCheckInteractive) return;
    updateMessage({
      type: "error",
      title: "Mia could not check for updates",
      message: "The update service could not be reached.",
      detail: "You can try again from Help → Check for Updates.",
      buttons: ["OK"],
    });
  });
  autoUpdateConfigured = true;
  return true;
}

function checkForMiaUpdate({ interactive = false } = {}) {
  if (!configureAutoUpdates()) {
    if (interactive) {
      return updateMessage({
        type: "info",
        title: "Mia updates",
        message: "Automatic updates are not available in this build.",
        detail: "Updates run in packaged macOS and Windows builds and install from the project's GitHub releases.",
        buttons: ["OK"],
      });
    }
    return Promise.resolve({ status: "unconfigured" });
  }
  if (autoUpdateCheckInFlight) return autoUpdateCheckInFlight;
  autoUpdateCheckInteractive = interactive;
  autoUpdateCheckInFlight = Promise.resolve()
    .then(() => miaAutoUpdater.checkForUpdates())
    .catch(error => {
      desktopLog(`auto update check failed: ${error.message}`);
      if (interactive) throw error;
      return null;
    })
    .finally(() => {
      autoUpdateCheckInFlight = null;
      autoUpdateCheckInteractive = false;
    });
  return autoUpdateCheckInFlight;
}

// Help → Force Update: fetches the newest release and restarts into it without the
// "ready to install" question, for when the app itself is too broken to answer it.
// These are system dialogs, so nothing drawn in the window can cover them.
async function forceMiaUpdate() {
  if (!configureAutoUpdates()) return checkForMiaUpdate({ interactive: true });
  const answer = await updateMessage({
    type: "warning",
    title: "Force update",
    message: "Download the latest Mia and restart?",
    detail: "Mia will restart by itself as soon as the update is ready. If you already have the latest version, nothing changes.",
    buttons: ["Force Update", "Cancel"], defaultId: 0, cancelId: 1,
  });
  if (answer?.response !== 0) return { status: "cancelled" };
  desktopLog("force update requested");
  const status = forceUpdateInstall();
  if (status === "checking") await checkForMiaUpdate({ interactive: true }).catch(() => {});
  return { status };
}

function redactLogValue(value) {
  return String(value ?? "")
    .split(os.homedir()).join("$HOME")
    .replace(/\b[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}\b/gi, "[REDACTED_EMAIL]")
    // Addresses may carry reset codes in paths, nested queries or fragments.
    // Logs do not need a page address, so omit the whole address.
    .replace(/\bhttps?:\/\/[^\s<>"']+/gi, "[REDACTED_URL]")
    .replace(/\bhttps?%3a%2f%2f[^\s<>"']+/gi, "[REDACTED_URL]")
    .replace(/([?&](?:code|state|sid|sig|nonce|ticket|auth|token|key|secret|password|credential)=)[^&\s]+/gi, "$1[REDACTED]")
    .replace(/\b(Bearer\s+)[A-Za-z0-9._~+\/-]+=*/gi, "$1[REDACTED]")
    .replace(/\b((?:api[_-]?key|token|secret|password)\s*[:=]\s*)[^\s,;]+/gi, "$1[REDACTED]");
}

function appendOwnerOnly(filePath, value) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true, mode: 0o700 });
  fs.appendFileSync(filePath, value, { encoding: "utf8", mode: 0o600 });
  try { fs.chmodSync(filePath, 0o600); } catch (_) { /* best effort on non-POSIX filesystems */ }
}

function desktopLog(message) {
  try {
    const logPath = path.join(app.getPath("userData"), "miaos-desktop.log");
    appendOwnerOnly(logPath, `${new Date().toISOString()} ${redactLogValue(message)}\n`);
  } catch (_) { /* diagnostics must never block the app */ }
}

function runtimeLogPath(name) {
  return path.join(app.getPath("userData"), name);
}

function isAllowedRendererStateKey(key) {
  const normalized = String(key || "");
  return normalized === "miaBrowserOpen" || normalized === "miaIntroVersion" || normalized === "miaTabsMixed" || normalized === "miaClosedPageTabs" || /^(miaChatActive|miaAgentChats):[^\r\n]{1,500}$/.test(normalized);
}

function readRendererState() {
  try {
    const parsed = JSON.parse(fs.readFileSync(runtimeLogPath(RENDERER_STATE_FILENAME), "utf8"));
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : {};
  } catch (_) {
    return {};
  }
}

function writeRendererState(state) {
  const filePath = runtimeLogPath(RENDERER_STATE_FILENAME);
  const tempPath = `${filePath}.tmp`;
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(tempPath, JSON.stringify(state), { mode: 0o600 });
  fs.renameSync(tempPath, filePath);
  try { fs.chmodSync(filePath, 0o600); } catch (_) { /* best effort on non-POSIX filesystems */ }
}

function appendRuntimeLog(filePath, source, chunk) {
  try {
    appendOwnerOnly(filePath, `${new Date().toISOString()} [${source}] ${redactLogValue(chunk)}`);
  } catch (error) {
    desktopLog(`runtime log error ${error.message}`);
  }
}

function shellQuote(value) {
  return `'${String(value).replace(/'/g, `'\\''`)}'`;
}

// Node refuses to spawn .cmd/.bat files directly (CVE-2024-27980), so packaged
// Windows launchers must go through cmd.exe. Callers pass fixed literal
// argument lists, so stripping embedded quotes cannot alter a legitimate
// argument and closes the only cmd.exe quoting escape.
function spawnRuntimeCommand(command, args, options) {
  if (process.platform === "win32" && /\.(cmd|bat)$/i.test(command)) {
    const quoted = [command, ...args]
      .map(value => `"${String(value).replace(/"/g, "")}"`)
      .join(" ");
    return spawn("cmd.exe", ["/d", "/s", "/c", `"${quoted}"`], {
      ...options,
      windowsVerbatimArguments: true,
      windowsHide: true,
    });
  }
  return spawn(command, args, options);
}

function configuredHermesBinary() {
  return requiredConfiguredExecutable("HERMES_BIN", HERMES_BIN);
}

function hermesHomePath() {
  return path.resolve(
    String(process.env.HERMES_HOME || path.join(app.getPath("userData"), "hermes")).trim()
  );
}

let resolvedMiaFolder = "";
// The user-facing Mia folder (Documents/mia, or mia2, mia3, ... when that name
// is taken by something else). Resolved once per launch and persisted. It must
// first be resolved before the backend creates its database, which is how an
// upgrade is told apart from a fresh install.
function miaosWorkspacePath() {
  const override = String(process.env.MIAOS_WORKSPACE_DIR || "").trim();
  if (override) return path.resolve(override);
  if (!resolvedMiaFolder) {
    resolvedMiaFolder = resolveMiaFolder({
      documentsDir: app.getPath("documents"),
      dataDir: app.getPath("userData"),
      hasExistingInstall: fs.existsSync(backendDatabasePath()),
      env: process.env,
    });
  }
  return resolvedMiaFolder;
}

function openTerminalCommand(command) {
  if (process.platform !== "darwin") {
    desktopLog(`terminal action unavailable on ${process.platform}`);
    return false;
  }
  try {
    const osascriptPath = String(process.env.MIAOS_OSASCRIPT_PATH || "").trim();
    if (!osascriptPath) throw new Error("MIAOS_OSASCRIPT_PATH is required to open a macOS terminal.");
    const child = spawn(osascriptPath, [
      "-e",
      `tell application "Terminal" to do script ${JSON.stringify(String(command))}`,
    ], { detached: true, stdio: "ignore" });
    child.unref();
    return true;
  } catch (error) {
    desktopLog(`terminal action failed ${error.message}`);
    return false;
  }
}

function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

// A runtime copy belongs to the exact app build that shipped it, not just to
// its source commit: builds of the same commit can be signed differently (an
// ad-hoc dev build vs. a Developer ID release), and a hardened-runtime Python
// refuses native modules signed by another team. The build stamp is the
// packaged marker's modification time, which every new build rewrites.
function packagedBuildStamp(source, marker) {
  const markerPath = path.join(source, marker);
  const commit = fs.readFileSync(markerPath, "utf8").trim();
  return `${commit} ${Math.trunc(fs.statSync(markerPath).mtimeMs)}`;
}

async function syncPackagedDirectory(source, destination) {
  const marker = ".miaos-source-commit";
  const stampFile = ".miaos-packaged-build";
  const expected = fs.readFileSync(path.join(source, marker), "utf8").trim();
  const stamp = packagedBuildStamp(source, marker);
  let current = "";
  try { current = fs.readFileSync(path.join(destination, stampFile), "utf8").trim(); } catch (_) { /* first launch or older copy */ }
  if (current === stamp) return false;
  const next = `${destination}.next`;
  await fs.promises.rm(next, { recursive: true, force: true });
  await fs.promises.mkdir(path.dirname(destination), { recursive: true });
  await fs.promises.cp(source, next, { recursive: true, dereference: false, verbatimSymlinks: true });
  if (fs.readFileSync(path.join(next, marker), "utf8").trim() !== expected) {
    throw new Error(`Packaged runtime verification failed: ${destination}`);
  }
  fs.writeFileSync(path.join(next, stampFile), `${stamp}\n`);
  await fs.promises.rm(destination, { recursive: true, force: true });
  await fs.promises.rename(next, destination);
  return true;
}

function writePackagedPythonLauncher(filePath, pythonExecutable) {
  const content = `#!/bin/bash
set -euo pipefail
venv_root="$(cd -- "$(dirname -- "$0")/.." && pwd)"
pycache_root="\${PYTHONPYCACHEPREFIX:-\${TMPDIR:-/tmp}/miaos-python-cache}"
mkdir -p "$pycache_root"
export PYTHONDONTWRITEBYTECODE=1
export PYTHONPYCACHEPREFIX="$pycache_root"
export VIRTUAL_ENV="$venv_root"
export PYTHONPATH="$venv_root/lib/python3.11/site-packages\${PYTHONPATH:+:$PYTHONPATH}"
exec ${JSON.stringify(pythonExecutable)} "$@"
`;
  fs.writeFileSync(filePath, content, { mode: 0o755 });
  fs.chmodSync(filePath, 0o755);
}

// The browser bridge's socket and token live under this instance's own
// userData, in every mode. The bridge server, the backend, and the ghost-cli
// adapter Hermes runs all read these same two paths, so agents always find
// the bridge that this instance actually serves. Environment overrides
// remain for tests and custom layouts.
function ghostBridgePaths() {
  const bridgeRoot = path.join(app.getPath("userData"), "ghost-bridge");
  return {
    socketPath: process.env.GHOST_MIA_SOCKET || path.join(bridgeRoot, "bridge.sock"),
    tokenPath: process.env.GHOST_MIA_TOKEN_FILE || path.join(bridgeRoot, "bridge.token"),
  };
}

// Where the Ghost CLI adapter (in_app_browser_transport.py and friends) is
// installed. Packaged builds set process.env.GHOST_CLI_HOME themselves in
// preparePackagedRuntime; dev runs normally inherit it from
// start-local-mac.sh — but a bare `npm run dev` has no such export, and
// without it every ghost_* call from a bot dies with "Pinned Ghost in-app
// browser connector is missing". So resolve it here from the same install
// locations the launcher script accepts.
function resolveGhostCliHome() {
  const explicit = String(process.env.GHOST_CLI_HOME || "").trim();
  if (explicit || app.isPackaged) return explicit;
  const roots = [];
  if (DEV_DATA_ROOT) roots.push(path.resolve(DEV_DATA_ROOT));
  roots.push(app.getPath("userData"));
  for (const root of roots) {
    for (const candidate of [path.join(root, "ghost-cli"), path.join(root, "runtime", "ghost-cli")]) {
      if (fs.statSync(path.join(candidate, "in_app_browser_transport.py"), { throwIfNoEntry: false })?.isFile()) {
        return candidate;
      }
    }
  }
  return "";
}

async function preparePackagedRuntime() {
  if (!app.isPackaged) return null;
  if (packagedRuntimePrepared) return packagedRuntimePrepared;
  const userData = app.getPath("userData");
  const hermesHome = path.join(userData, "hermes");
  const hermesInstall = path.join(hermesHome, "hermes-agent");
  const ghostInstall = path.join(userData, "runtime", "ghost-cli");
  const pythonExecutable = bundledPythonPath(path.join(PACKAGED_RUNTIME_ROOT, "python"));
  const runtimeBin = path.join(PACKAGED_RUNTIME_ROOT, "bin");
  const hermesLauncher = runtimeLauncherPath(runtimeBin, "hermes");
  const ghostLauncher = runtimeLauncherPath(runtimeBin, "ghost-cli");
  const gwsLauncher = nativeRuntimeBinaryPath(runtimeBin, "gws");

  for (const required of [pythonExecutable, hermesLauncher, ghostLauncher, gwsLauncher]) {
    if (!fs.statSync(required, { throwIfNoEntry: false })?.isFile()) {
      throw new Error(`Packaged runtime is incomplete: ${required}`);
    }
  }
  await syncPackagedDirectory(path.join(PACKAGED_RUNTIME_ROOT, "hermes"), hermesInstall);
  await syncPackagedDirectory(path.join(PACKAGED_RUNTIME_ROOT, "ghost-cli"), ghostInstall);

  const venvRoot = path.join(hermesInstall, "venv");
  const pyvenvPath = path.join(venvRoot, "pyvenv.cfg");
  const pythonHome = path.dirname(pythonExecutable);
  const pyvenv = fs.readFileSync(pyvenvPath, "utf8")
    .replace(/^home\s*=.*$/m, `home = ${pythonHome}`);
  fs.writeFileSync(pyvenvPath, pyvenv);
  // Windows venvs launch through the shipped Scripts\python.exe redirector,
  // which locates the interpreter via the pyvenv.cfg home rewritten above;
  // only Unix venvs need their shell launchers regenerated against the
  // packaged interpreter's install path.
  if (process.platform !== "win32") {
    for (const name of ["python", "python3", "python3.11"]) {
      const link = path.join(venvBinDir(venvRoot), name);
      fs.rmSync(link, { force: true });
      writePackagedPythonLauncher(link, pythonExecutable);
    }
  }

  const bridge = ghostBridgePaths();
  process.env.HERMES_HOME = hermesHome;
  process.env.HERMES_BIN = hermesLauncher;
  process.env.MIAOS_HERMES_BIN = hermesLauncher;
  process.env.HERMES_PYTHON = venvPythonPath(venvRoot);
  process.env.HERMES_GWS_BIN = gwsLauncher;
  process.env.MIA_WHISPER_BIN = nativeRuntimeBinaryPath(path.join(PACKAGED_RUNTIME_ROOT, "whisper"), "whisper-cli");
  process.env.GOOGLE_WORKSPACE_CLI_CONFIG_DIR = path.join(userData, "google-workspace");
  // Windows packaged builds cannot spawn the .cmd Hermes shim from Node
  // (CVE-2024-27980), so the backend receives the launcher as an argv
  // vector (venv interpreter + script). The venv processes dependency .pth
  // files, including the Windows DLL paths needed by the MCP transport.
  if (process.platform === "win32") {
    process.env.MIAOS_HERMES_ARGV_JSON = JSON.stringify([
      process.env.HERMES_PYTHON,
      path.join(hermesInstall, "hermes"),
    ]);
    process.env.PYTHONPATH = path.join(venvRoot, "Lib", "site-packages");
    process.env.PYTHONNOUSERSITE = "1";
  }
  process.env.GOOGLE_WORKSPACE_CLI_KEYRING_BACKEND = "file";
  process.env.PYTHONDONTWRITEBYTECODE = "1";
  process.env.PYTHONPYCACHEPREFIX = path.join(userData, "python-cache");
  process.env.GHOST_CLI_HOME = ghostInstall;
  process.env.GHOST_MIA_SOCKET = bridge.socketPath;
  process.env.GHOST_MIA_TOKEN_FILE = bridge.tokenPath;
  process.env.GHOST_IN_APP_BROWSER_SOCKET = process.env.GHOST_IN_APP_BROWSER_SOCKET || bridge.socketPath;
  process.env.GHOST_IN_APP_BROWSER_TOKEN_FILE = process.env.GHOST_IN_APP_BROWSER_TOKEN_FILE || bridge.tokenPath;
  process.env.PATH = `${runtimeBin}${path.delimiter}${String(process.env.PATH || "")}`;
  packagedRuntimePrepared = { hermesHome, hermesInstall, ghostInstall, pythonExecutable, runtimeBin };
  return packagedRuntimePrepared;
}

function backendDatabasePath() {
  const repositoryDatabase = path.join(BACKEND_ROOT, "mia-os.db");
  return path.resolve(process.env.MIAOS_DB_PATH
    || (fs.existsSync(repositoryDatabase) ? repositoryDatabase : path.join(app.getPath("userData"), "mia-os.db")));
}

function backendLeasePath() {
  return runtimeLogPath(BACKEND_LEASE_FILENAME);
}

function readBackendLease() {
  try {
    const lease = JSON.parse(fs.readFileSync(backendLeasePath(), "utf8"));
    const pid = Number(lease && lease.pid);
    const url = normalizeBaseUrl(lease && lease.url);
    const databasePath = path.resolve(String(lease && lease.databasePath || ""));
    if (!Number.isInteger(pid) || pid < 2 || backendTarget(url)?.hostname !== "loopback") return null;
    return { pid, url, databasePath };
  } catch (_) {
    return null;
  }
}

function writeBackendLease(pid, url, databasePath) {
  const filePath = backendLeasePath();
  const tempPath = `${filePath}.${process.pid}.tmp`;
  try {
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    fs.writeFileSync(tempPath, JSON.stringify({ pid, url, databasePath }), { mode: 0o600 });
    fs.renameSync(tempPath, filePath);
  } catch (error) {
    try { fs.rmSync(tempPath, { force: true }); } catch (_) { /* best effort cleanup */ }
    desktopLog(`backend lease save failed: ${error.message}`);
  }
}

function clearBackendLease(expectedPid = null) {
  const lease = readBackendLease();
  if (expectedPid !== null && lease && lease.pid !== Number(expectedPid)) return;
  try { fs.rmSync(backendLeasePath(), { force: true }); } catch (_) { /* best effort cleanup */ }
}

function processIsAlive(pid) {
  try { process.kill(pid, 0); return true; } catch (_) { return false; }
}

async function reclaimOrphanedBackend() {
  const lease = readBackendLease();
  if (!lease) return false;
  if (backendProcess && lease.pid === backendProcess.pid) return false;
  if (lease.databasePath !== backendDatabasePath()) {
    desktopLog(`ignoring backend lease for a different database pid=${lease.pid}`);
    clearBackendLease(lease.pid);
    return false;
  }
  if (!processIsAlive(lease.pid)) {
    clearBackendLease(lease.pid);
    return false;
  }

  desktopLog(`reclaiming orphaned backend pid=${lease.pid} url=${lease.url}`);
  try {
    // Windows has no process groups: killing the leased pid unconditionally
    // terminates that process only, and any grandchildren it spawned are left
    // to exit on their own. This reclaim is best-effort there.
    if (process.platform === "win32") process.kill(lease.pid, "SIGTERM");
    else process.kill(-lease.pid, "SIGTERM");
  } catch (error) {
    desktopLog(`orphaned backend stop failed pid=${lease.pid}: ${error.message}`);
    return false;
  }
  for (let attempt = 0; attempt < 50; attempt += 1) {
    if (!processIsAlive(lease.pid)) {
      clearBackendLease(lease.pid);
      return true;
    }
    await delay(100);
  }
  desktopLog(`orphaned backend did not stop pid=${lease.pid}`);
  return false;
}

async function withTimeout(promise, timeoutMs, message) {
  let timer;
  try {
    return await Promise.race([
      promise,
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error(message)), timeoutMs);
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

function normalizeBaseUrl(value) {
  const url = new URL(value);
  url.hash = "";
  url.pathname = url.pathname.replace(/\/$/, "");
  return url.toString().replace(/\/$/, "");
}

function requestStatus(url, timeoutMs = 1200) {
  return new Promise((resolve) => {
    const request = http.get(url, { headers: { accept: "application/json" } }, (response) => {
      response.resume();
      response.once("end", () => resolve(response.statusCode || 0));
    });
    request.setTimeout(timeoutMs, () => request.destroy());
    request.once("error", () => resolve(0));
  });
}

async function isMiaBackendReady(baseUrl) {
  return (await requestStatus(`${baseUrl}/api/instance`)) === 200;
}

function findFreePort(startPort, { allowFallback = true } = {}) {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.once("error", (error) => {
      if (error.code === "EADDRINUSE" && allowFallback) {
        return resolve(findFreePort(startPort + 1, { allowFallback }));
      }
      if (error.code === "EADDRINUSE") {
        const collision = new Error(`http://localhost:${startPort} is already in use.`);
        collision.code = "EADDRINUSE";
        return reject(collision);
      }
      reject(error);
    });
    server.listen(startPort, "127.0.0.1", () => {
      const { port } = server.address();
      server.close(() => resolve(port));
    });
  });
}

async function selectLocalBackendPort(exactPort = null, {
  production = CLERK_CONFIG.environment === "production",
  preferredPort = PREFERRED_PORT,
  findPort = findFreePort,
} = {}) {
  const requestedPort = exactPort === null ? Number(preferredPort) + 1 : Number(exactPort);
  if (!Number.isInteger(requestedPort) || requestedPort < 1 || requestedPort > 65535) {
    throw new Error("Mia requires a valid local backend port between 1 and 65535.");
  }
  // A caller-supplied port is the managed-backend restart contract and must
  // always remain exact. Production Clerk additionally binds the desktop to a
  // single allowed origin (localhost:4871 by default), so silently advancing
  // to another free port would make sign-in fail after the backend starts.
  try {
    return await findPort(requestedPort, { allowFallback: exactPort === null && !production });
  } catch (error) {
    if (error && error.code === "EADDRINUSE") {
      if (exactPort !== null) {
        throw Object.assign(new Error(
          `Mia cannot restart its managed backend because http://localhost:${requestedPort} is already in use.`
        ), { code: error.code });
      }
      if (production) {
        throw Object.assign(new Error(
          `The stable Mia desktop origin http://localhost:${requestedPort} is already in use. `
          + "Quit the other service and retry; production sign-in cannot switch to another port."
        ), { code: error.code });
      }
    }
    throw error;
  }
}

async function waitForLocalPortRelease(port, {
  timeoutMs = PORT_RELEASE_WAIT_MS,
  probe = findFreePort,
  pause = delay,
  now = Date.now,
} = {}) {
  const deadline = now() + timeoutMs;
  while (now() < deadline) {
    try {
      await probe(port, { allowFallback: false });
      return true;
    } catch (error) {
      if (!error || error.code !== "EADDRINUSE") throw error;
    }
    await pause(Math.min(250, Math.max(0, deadline - now())));
  }
  return false;
}

function stopBackend(processToStop = backendProcess) {
  if (!processToStop) return Promise.resolve(false);
  if (processToStop.exitCode !== null || processToStop.signalCode !== null) {
    return Promise.resolve(true);
  }

  const wasCurrentProcess = backendProcess === processToStop;
  const processUrl = wasCurrentProcess ? backendProcessUrl : null;
  if (wasCurrentProcess) {
    backendProcess = null;
    backendProcessUrl = null;
  }

  // Stops the backend's whole process group, which also holds the Hermes
  // gateway the backend started; anything still in it after the grace period
  // is killed so no port outlives this shell.
  return stopProcessGroup(processToStop).then(didExit => {
    if (!didExit && wasCurrentProcess && !backendProcess) {
      backendProcess = processToStop;
      backendProcessUrl = processUrl;
    }
    return didExit;
  });
}

// One backend stop shared by every quit path (window close, Cmd-Q, a signal
// from the terminal, an update restart), so will-quit can wait for it.
const backendQuitShutdown = createQuitShutdown({
  currentProcess: () => backendProcess,
  stopBackend: processToStop => stopBackend(processToStop || undefined),
  onError: error => desktopLog(`backend stop on quit failed: ${error.message}`),
});

function stopBackendForQuit() {
  return backendQuitShutdown.stop();
}

// A second quit signal means the person wants out now: kill the backend group
// this shell is stopping (backend + Hermes gateway) instead of waiting.
function forceStopBackendAndExit(signal) {
  desktopLog(`received ${signal} again; killing the backend and exiting`);
  backendQuitShutdown.forceStop();
  app.exit(1);
}

async function startLocalBackend(exactPort = null) {
  if (!fs.existsSync(BACKEND_ENTRYPOINT)) {
    throw new Error(`Mia backend entrypoint is missing: ${BACKEND_ENTRYPOINT}`);
  }

  const devProblem = devModeRuntimeProblem();
  if (devProblem) throw new Error(devProblem);

  const packagedRuntime = await preparePackagedRuntime();
  let port;
  try {
    port = await selectLocalBackendPort(exactPort);
  } catch (error) {
    if (!app.isPackaged || exactPort !== null || !error || error.code !== "EADDRINUSE") throw error;
    // An installer or older Mia copy may still be shutting down. Keep the
    // preparation window visible while its listener releases the stable
    // Clerk origin; never adopt that other process or silently change ports.
    desktopLog("local connection occupied; waiting for the previous app to close");
    const available = await waitForLocalPortRelease(PREFERRED_PORT + 1);
    if (!available) throw error;
    port = await selectLocalBackendPort(exactPort);
  }
  const dataDirectory = app.getPath("userData");
  fs.mkdirSync(dataDirectory, { recursive: true });
  if (!googleWorkspaceBroker) {
    const gwsBin = String(process.env.HERMES_GWS_BIN || "").trim();
    if (gwsBin && fs.statSync(gwsBin, { throwIfNoEntry: false })?.isFile()) {
      googleWorkspaceBroker = await createGoogleWorkspaceBroker({
        directory: path.join(dataDirectory, "google-workspace"), safeStorage, gwsBin,
      });
    }
  }
  if (!browserWorkBroker) {
    try {
      browserWorkKey = await loadBrowserWorkKey({ directory: dataDirectory, safeStorage });
      browserWorkBroker = await createBrowserWorkBroker({ dispatch: createBrowserWorkDispatch(() => nativeBrowser) });
    } catch (_) {
      desktopLog("Browser collaboration unavailable: secure desktop storage is required.");
    }
  }
  const databasePath = backendDatabasePath();
  const hermesHome = path.resolve(process.env.HERMES_HOME || path.join(dataDirectory, "hermes"));
  const workspaceDir = miaosWorkspacePath();
  const bridgePaths = ghostBridgePaths();
  const ghostCliHome = resolveGhostCliHome();
  const claudeCodeCommand = discoverClaudeCodeCommand({ home: app.getPath("home") });
  const childEnvironment = Object.assign({}, process.env, {
    PORT: String(port),
    ...(browserWorkBroker ? { MIA_BROWSER_WORK_URL: browserWorkBroker.url, MIA_BROWSER_WORK_TOKEN: browserWorkBroker.token, MIA_BROWSER_WORK_KEY: browserWorkKey.toString("base64") } : {}),
    // The desktop backend is private to this device. Never request LAN/public
    // firewall access just because Clerk authentication is enabled.
    MIAOS_BIND_HOST: "127.0.0.1",
    STATIC_DIR: "../frontend",
    // Bots asked about Mia itself read the code of the version this is.
    MIAOS_APP_VERSION: app.getVersion(),
    MIAOS_APP_RESOURCES: app.isPackaged ? process.resourcesPath : path.resolve(BACKEND_ROOT, ".."),
    DB_PATH: databasePath,
    // Install-specific identity and service credentials live beside the
    // user's database, outside the signed/read-only application bundle.
    MIAOS_ENV_FILE: process.env.MIAOS_ENV_FILE
      || (app.isPackaged ? path.join(dataDirectory, ".env.local") : path.join(BACKEND_ROOT, ".env.local")),
    MIAOS_ARTIFACT_DIR: process.env.MIAOS_ARTIFACT_DIR
      || (app.isPackaged ? path.join(dataDirectory, "workspace-artifacts") : path.join(BACKEND_ROOT, "workspace-artifacts")),
    MIAOS_ATTACHMENT_DIR: process.env.MIAOS_ATTACHMENT_DIR
      || (app.isPackaged ? path.join(dataDirectory, "conversation-attachments") : path.join(BACKEND_ROOT, "conversation-attachments")),
    [PROCESS_SECRETS_MARKER]: "1",
    HERMES_HOME: hermesHome,
    MIAOS_WORKSPACE_DIR: workspaceDir,
    MIAOS_TEAM_APPS_DIR: path.join(dataDirectory, "team-apps"),
    MIAOS_TEAM_APP_PREVIEWS_DIR: path.join(dataDirectory, "team-app-previews"),
    MIAOS_HERMES_GUARD_BIN: path.join(BACKEND_ROOT, "miaos-hermes-bin"),
    HERMES_BIN,
    MIAOS_HERMES_BIN: HERMES_BIN,
    HERMES_PYTHON: process.env.HERMES_PYTHON
      || venvPythonPath(path.join(hermesHome, "hermes-agent", "venv")),
    MIAOS_HERMES_GATEWAY_TOKEN_FILE: process.env.MIAOS_HERMES_GATEWAY_TOKEN_FILE
      || path.join(hermesHome, "gateway.token"),
    HERMES_STATE_DB: process.env.HERMES_STATE_DB
      || path.join(hermesHome, "state.db"),
    HERMES_CRON_JOBS_FILE: process.env.HERMES_CRON_JOBS_FILE
      || path.join(hermesHome, "cron", "jobs.json"),
    HERMES_CRON_EXECUTIONS_DB: process.env.HERMES_CRON_EXECUTIONS_DB
      || path.join(hermesHome, "cron", "executions.db"),
    // Bot files live in readable per-bot folders inside the Mia folder. The
    // old hidden folder is migrated into them on first use.
    MIAOS_AUTOMATION_ARTIFACT_DIR: process.env.MIAOS_AUTOMATION_ARTIFACT_DIR
      || path.join(workspaceDir, "bots"),
    MIAOS_LEGACY_AUTOMATION_ARTIFACT_DIR: path.join(dataDirectory, "bot-artifacts"),
    MIAOS_BOT_PACKAGE_DIR: process.env.MIAOS_BOT_PACKAGE_DIR
      || path.join(dataDirectory, "bots"),
    // Claude Code owns its credential store. Hermes' DirectSDK plugin receives
    // only resolved executable/config paths, never tokens or Anthropic API
    // overrides. This makes desktop launches see common npm installs without
    // broadening PATH for model-directed tools.
    // Even explicitly setting the default directory changes Claude's macOS
    // credential-store identity. Let the official CLI choose its native store.
    CLAUDE_SUBSCRIPTION_DIRECTSDK_CONFIG_DIR: process.env.CLAUDE_SUBSCRIPTION_DIRECTSDK_CONFIG_DIR || "",
    ...(claudeCodeCommand
      ? { CLAUDE_SUBSCRIPTION_DIRECTSDK_COMMAND: claudeCodeCommand }
      : {}),
    // Only a source checkout can opt into the local no-auth preview.
    ...desktopAuthEnvironment(app.isPackaged),
    MIAOS_LOCAL_PROFILE: process.env.MIAOS_LOCAL_PROFILE || "1",
    ...(process.env.CLERK_PUBLISHABLE_KEY ? { CLERK_PUBLISHABLE_KEY: process.env.CLERK_PUBLISHABLE_KEY } : {}),
    ...(process.env.CLERK_JWT_KEY ? { CLERK_JWT_KEY: process.env.CLERK_JWT_KEY } : {}),
    ...(process.env.CLERK_ISSUER ? { CLERK_ISSUER: process.env.CLERK_ISSUER } : {}),
    ...(process.env.CLERK_OAUTH_CALLBACK_ORIGIN ? { CLERK_OAUTH_CALLBACK_ORIGIN: process.env.CLERK_OAUTH_CALLBACK_ORIGIN } : {}),
    // Managed-router auto-provision on Clerk sign-in (authorized by the
    // user's Clerk session token; there is no separate provisioning secret).
    // Managed-router and Ghost vars: only forward when set in the parent
    // process so dotenv in server.js can fill them from .env.local in dev
    // builds. Empty-string defaults would shadow dotenv.
    ...(process.env.MIAOS_MANAGED_ROUTER_URL ? { MIAOS_MANAGED_ROUTER_URL: process.env.MIAOS_MANAGED_ROUTER_URL } : {}),
    ...(process.env.MIAOS_MANAGED_ROUTER_LABEL ? { MIAOS_MANAGED_ROUTER_LABEL: process.env.MIAOS_MANAGED_ROUTER_LABEL } : {}),
    ...(process.env.MIAOS_MANAGED_ROUTER_MODEL_ALLOWLIST ? { MIAOS_MANAGED_ROUTER_MODEL_ALLOWLIST: process.env.MIAOS_MANAGED_ROUTER_MODEL_ALLOWLIST } : {}),
    ...(ghostCliHome ? { GHOST_CLI_HOME: ghostCliHome } : {}),
    // Bridge coordinates are authoritative in every mode: agents must find
    // the bridge this same instance serves, never an installer default from
    // another install. ghostBridgePaths() still honors explicit env overrides.
    GHOST_MIA_SOCKET: bridgePaths.socketPath,
    GHOST_MIA_TOKEN_FILE: bridgePaths.tokenPath,
    GHOST_IN_APP_BROWSER_SOCKET: process.env.GHOST_IN_APP_BROWSER_SOCKET || bridgePaths.socketPath,
    GHOST_IN_APP_BROWSER_TOKEN_FILE: process.env.GHOST_IN_APP_BROWSER_TOKEN_FILE || bridgePaths.tokenPath,
    PATH: packagedRuntime
      ? `${packagedRuntime.runtimeBin}${path.delimiter}${String(process.env.PATH || "")}`
      : process.env.PATH,
  });
  // These values are delivered below through the anonymous stdin pipe. Drop
  // any inherited copies so they can never appear in the backend's launch
  // environment (including a developer shell that happened to define them).
  delete childEnvironment.MIA_GOOGLE_AUTH_OPEN_SECRET;
  delete childEnvironment.MIA_GOOGLE_BROKER_URL;
  delete childEnvironment.MIA_GOOGLE_BROKER_TOKEN;
  delete childEnvironment.MIA_GOOGLE_BROKER_RUN_TOKEN;
  delete childEnvironment.MIA_GOOGLE_BROKER_ADMIN_TOKEN;
  delete childEnvironment.MIA_BROWSER_VIEWER_TOKEN;

  // A normal client install cannot depend on Homebrew or a system Node. The
  // packaged Electron executable is also a Node runtime when this flag is set;
  // the installer rebuilds native backend dependencies for Electron's ABI.
  const nodeExecutable = String(process.env.MIAOS_NODE_PATH || "").trim() || process.execPath;
  if (nodeExecutable === process.execPath) childEnvironment.ELECTRON_RUN_AS_NODE = "1";
  // Clerk development sessions bootstrap their dev-browser token only on the
  // localhost origin. Keep the backend loopback-bound, but expose the renderer
  // through localhost so a genuinely fresh desktop profile can sign in.
  const url = `http://localhost:${port}`;
  desktopLog(`starting backend ${nodeExecutable} on ${port} db=${databasePath}`);
  const child = spawn(nodeExecutable, [BACKEND_ENTRYPOINT], {
    cwd: BACKEND_ROOT,
    env: childEnvironment,
    detached: process.platform !== "win32",
    windowsHide: true,
    // Packaged apps do not persist backend stdout/stderr, which may include
    // user content or provider diagnostics. Local development keeps the
    // owner-only, redacted live log used by the Development menu.
    stdio: [...(app.isPackaged ? ["pipe", "ignore", "ignore"] : ["pipe", "pipe", "pipe"]),
      ...(process.env.MIA_FULL_BROWSER_DIR ? ["ipc"] : [])],
  });
  sendProcessSecrets(child, {
    MIA_GOOGLE_AUTH_OPEN_SECRET: googleAuthOpenSecret,
    // Lets the backend show Mia's browser in a web page (bridge viewer.*).
    MIA_BROWSER_VIEWER_TOKEN: browserViewerToken,
    ...(googleWorkspaceBroker ? {
      MIA_GOOGLE_BROKER_URL: googleWorkspaceBroker.url,
      MIA_GOOGLE_BROKER_RUN_TOKEN: googleWorkspaceBroker.runToken,
      MIA_GOOGLE_BROKER_ADMIN_TOKEN: googleWorkspaceBroker.adminToken,
    } : {}),
  });
  backendProcess = child;
  backendProcessUrl = url;
  writeBackendLease(child.pid, url, databasePath);
  if (!app.isPackaged) {
    const serverLog = runtimeLogPath("miaos-server.log");
    appendRuntimeLog(serverLog, "desktop", `backend started on ${port}\n`);
    child.stdout.on("data", chunk => appendRuntimeLog(serverLog, "stdout", chunk));
    child.stderr.on("data", chunk => appendRuntimeLog(serverLog, "stderr", chunk));
  }
  child.once("error", (error) => {
    desktopLog(`backend error ${error.message}`);
    if (backendProcess === child) {
      backendProcess = null;
      backendProcessUrl = null;
    }
    clearBackendLease(child.pid);
  });
  child.once("exit", (code, signal) => {
    desktopLog(`backend exited code=${code} signal=${signal || "none"}`);
    if (backendProcess === child) {
      backendProcess = null;
      backendProcessUrl = null;
    }
    clearBackendLease(child.pid);
  });

  // A first launch on a busy computer is slow: security software scans every new
  // file and updates compete for the disk. A server that dies is noticed at once,
  // so waiting longer only helps one that is still starting.
  const startedAt = Date.now();
  while (Date.now() - startedAt < BACKEND_START_TIMEOUT_MS) {
    if (await isMiaBackendReady(url)) {
      desktopLog(`backend ready after ${Date.now() - startedAt}ms`);
      return url;
    }
    if (backendProcess !== child) return null;
    await delay(250);
  }
  desktopLog(`backend not ready after ${BACKEND_START_TIMEOUT_MS}ms, stopping it`);
  await stopBackend(child);
  return null;
}

async function developmentStartServer() {
  if (backendProcess) {
    if (backendUrl && await isMiaBackendReady(backendUrl)) return backendUrl;
    throw new Error("The managed Mia server process is still running but is not healthy.");
  }
  if (backendUrl && await isMiaBackendReady(backendUrl)) return backendUrl;

  const startedUrl = await resolveBackend();
  if (!startedUrl) throw new Error("Mia server could not be started.");
  if (mainWindow && !mainWindow.isDestroyed()) await loadMiaOS();
  return backendUrl;
}

async function developmentStopServer() {
  const ownsBackend = Boolean(backendProcess);
  const stopped = await stopBackend();
  if (ownsBackend && stopped) backendUrl = null;
  if (!ownsBackend) desktopLog("stop server skipped: backend is not owned by Mia");
  return ownsBackend && stopped;
}

function rendererBackendUrl(window = mainWindow) {
  if (!window || window.isDestroyed()) return null;
  try {
    const url = new URL(window.webContents.getURL());
    if (url.protocol !== "http:" && url.protocol !== "https:") return null;
    return normalizeBaseUrl(url.origin);
  } catch (_) {
    return null;
  }
}

function backendTarget(value) {
  try {
    const url = new URL(value);
    const hostname = ["localhost", "127.0.0.1", "::1"].includes(url.hostname)
      ? "loopback"
      : url.hostname;
    const port = Number(url.port || (url.protocol === "https:" ? 443 : 80));
    return { hostname, port, protocol: url.protocol };
  } catch (_) {
    return null;
  }
}

function sameBackendTarget(first, second) {
  const left = backendTarget(first);
  const right = backendTarget(second);
  return Boolean(left && right)
    && left.hostname === right.hostname
    && left.port === right.port
    && left.protocol === right.protocol;
}

async function restartManagedBackend({ managedProcess, managedUrl, rendererUrl, stop, start, reload }) {
  const targetUrl = rendererUrl || managedUrl;
  const target = backendTarget(targetUrl);
  if (!managedProcess || !managedUrl || !target) {
    throw new Error("The server shown in this Mia window is not managed by this app.");
  }
  if (!sameBackendTarget(managedUrl, targetUrl)) {
    throw new Error("Refusing to restart a server process that does not match this Mia window.");
  }
  if (!await stop(managedProcess)) {
    throw new Error("The current Mia server did not stop; no replacement was started.");
  }

  const replacementUrl = await start(target.port);
  if (!replacementUrl) throw new Error("The replacement Mia server did not become healthy.");
  if (!sameBackendTarget(replacementUrl, targetUrl)) {
    throw new Error("The replacement Mia server started on the wrong port.");
  }
  if (reload) await reload(replacementUrl);
  return replacementUrl;
}

function developmentRestartServer({ reload = true } = {}) {
  const managedProcess = backendProcess;
  const managedUrl = backendProcessUrl;
  const currentRendererUrl = rendererBackendUrl();
  return restartManagedBackend({
    managedProcess,
    managedUrl,
    rendererUrl: currentRendererUrl,
    stop: async processToStop => {
      const stopped = await stopBackend(processToStop);
      if (stopped) backendUrl = null;
      return stopped;
    },
    start: async port => {
      const startedUrl = await startLocalBackend(port);
      if (startedUrl) backendUrl = startedUrl;
      return startedUrl;
    },
    reload: async () => {
      if (reload && mainWindow && !mainWindow.isDestroyed()) await loadMiaOS();
    },
  });
}

function runHermesServiceCommand(action) {
  // This is only a short-lived launchd control command. Hermes itself remains
  // an independent service: Mia never stores, kills, or adopts its gateway PID.
  return new Promise((resolve, reject) => {
    let output = "";
    let errorOutput = "";
    let child;
    try {
      child = spawnRuntimeCommand(configuredHermesBinary(), ["gateway", action], {
        cwd: ENGINEERING_ROOT,
        env: process.env,
        detached: true,
        stdio: ["ignore", "pipe", "pipe"],
      });
    } catch (error) {
      reject(error);
      return;
    }
    child.stdout.on("data", chunk => { output += String(chunk); });
    child.stderr.on("data", chunk => { errorOutput += String(chunk); });
    child.unref();
    child.once("error", reject);
    child.once("close", code => {
      if (code === 0) {
        desktopLog(`Hermes gateway ${action}: ${(output || "ok").trim()}`);
        resolve({ output: output.trim() });
        return;
      }
      const message = (errorOutput || output || `Hermes gateway ${action} failed (${code}).`).trim();
      desktopLog(`Hermes gateway ${action} failed: ${message}`);
      reject(new Error(message));
    });
  });
}

function developmentOpenServerLog() {
  const logPath = runtimeLogPath("miaos-server.log");
  appendRuntimeLog(logPath, "desktop", "opened live server log\n");
  return openTerminalCommand(`echo Mia server log: ${shellQuote(logPath)}; tail -n 100 -f ${shellQuote(logPath)}`);
}

function developmentOpenHermesGateway() {
  const gatewayLog = path.join(hermesHomePath(), "logs", "gateway.log");
  const gatewayErrorLog = path.join(hermesHomePath(), "logs", "gateway.error.log");
  return openTerminalCommand(
    `${shellQuote(configuredHermesBinary())} gateway status; echo Hermes gateway logs: ${shellQuote(gatewayLog)}; tail -n 100 -f ${shellQuote(gatewayLog)} ${shellQuote(gatewayErrorLog)}`,
  );
}

async function developmentRefreshUi(window = mainWindow) {
  if (!window || window.isDestroyed()) return false;
  desktopLog("development UI refresh started");
  // Reuse the renderer's first-paint loading gate instead of placing a
  // temporary WebContentsView above it. Detaching that native view can leave
  // macOS showing a stale blank compositor frame until the window is resized.
  // The overlay is the first body element in index.html, so it also covers the
  // login shell during the document reload and disappears only after the
  // authoritative route hydration completes.
  try {
    await window.webContents.executeJavaScript(`(() => {
      const overlay = document.getElementById("appLoadingOverlay");
      if (!overlay) return false;
      overlay.classList.remove("hidden");
      overlay.setAttribute("aria-hidden", "false");
      return true;
    })()`);
  } catch (error) {
    desktopLog(`development UI loading gate failed: ${error.message}`);
  }
  developmentRefreshPending = true;
  window.webContents.reloadIgnoringCache();
  return true;
}

function repaintDevelopmentUi(window = mainWindow) {
  if (!developmentRefreshPending || !window || window.isDestroyed()) return false;
  developmentRefreshPending = false;
  // Electron on macOS can keep presenting the pre-navigation compositor frame
  // after reloadIgnoringCache() until the native window is resized. Toggle the
  // root view for one event-loop turn to force that repaint without changing
  // the user's window geometry or creating another renderer process.
  try {
    window.contentView.setVisible(false);
    setImmediate(() => {
      if (!window.isDestroyed()) window.contentView.setVisible(true);
    });
    return true;
  } catch (error) {
    desktopLog(`development UI repaint failed: ${error.message}`);
    return false;
  }
}

async function resolveBackend() {
  if (backendUrl && await isMiaBackendReady(backendUrl)) return backendUrl;

  const reclaimed = await reclaimOrphanedBackend();
  if (!reclaimed && readBackendLease()) {
    desktopLog("backend launch blocked because the profile-owned orphan could not be reclaimed");
    return null;
  }

  const explicitlyConfiguredUrl = String(process.env.MIAOS_URL || "").trim();
  // An explicit MIAOS_URL is an operator-authorized external backend. Retain
  // the development convenience probe on the preferred port, but never let a
  // production desktop adopt an unknown service there before starting its own
  // backend on the stable Clerk origin.
  const configuredUrl = explicitlyConfiguredUrl
    ? normalizeBaseUrl(explicitlyConfiguredUrl)
    : (CLERK_CONFIG.environment === "production" ? null : `http://localhost:${PREFERRED_PORT}`);
  if (configuredUrl) {
    const configuredReady = await isMiaBackendReady(configuredUrl);
    desktopLog(`probe ${configuredUrl} ready=${configuredReady}`);
    if (configuredReady) {
      backendUrl = configuredUrl;
      return backendUrl;
    }
  }

  if (process.env.MIAOS_NO_LOCAL_BACKEND === "1") return null;
  backendUrl = await startLocalBackend();
  return backendUrl;
}

// Settings → Send feedback composes a mail to this address in the user's own
// mail client; it is the only non-https URL the shell will hand to the OS.
const FEEDBACK_EMAIL = "hello@mia-labs.com";

function isAllowedExternalUrl(value) {
  try {
    const url = new URL(value);
    if (url.protocol === "mailto:") return url.pathname === FEEDBACK_EMAIL;
    return url.protocol === "https:" && AUTH_HOSTS.has(url.hostname);
  } catch (_) {
    return false;
  }
}

function isClerkGoogleOAuthUrl(value) {
  try {
    const url = new URL(value);
    if (url.origin !== "https://accounts.google.com" || url.username || url.password) return false;
    const redirect = new URL(url.searchParams.get("redirect_uri") || "");
    return redirect.origin === CLERK_OAUTH_CALLBACK_ORIGIN
      && !redirect.username && !redirect.password
      && redirect.pathname === "/v1/oauth_callback"
      && url.searchParams.get("response_type") === "code";
  } catch (_) {
    return false;
  }
}

// Every subscription sign-in runs in the default browser, where passkeys and
// saved logins work and a stuck page can't hang Mia. Claude then shows a
// one-time code that the user pastes back into Mia.
const SYSTEM_BROWSER_AUTH_PROVIDERS = new Set(["claude-subscription-directsdk-experimental", "openai-codex", "xai-oauth"]);

function miaIsDefaultBrowser() {
  try { return app.isDefaultProtocolClient("https") === true; } catch (_) { return false; }
}

function harnessAuthRedirectProvider(value, expectedBackendUrl = backendUrl) {
  try {
    const url = new URL(value);
    if (!expectedBackendUrl || !hasExactOrigin(url.toString(), expectedBackendUrl)) return "";
    if (url.pathname !== "/api/settings/harness/auth/redirect") return "";
    const provider = url.searchParams.get("provider") || "";
    return ["claude-subscription-directsdk-experimental", "openai-codex", "xai-oauth"].includes(provider)
      ? provider : "";
  } catch (_) { return ""; }
}

function claudeAuthStartContract(value) {
  try {
    const url = new URL(value);
    if (url.protocol !== "https:" || url.username || url.password || url.port) return null;
    if (!["claude.com", "claude.ai"].includes(url.hostname)) return null;
    if (!["/cai/oauth/authorize", "/oauth/authorize"].includes(url.pathname)) return null;
    const redirect = new URL(url.searchParams.get("redirect_uri") || "");
    const state = url.searchParams.get("state") || "";
    if (redirect.origin !== "https://platform.claude.com"
      || redirect.pathname !== "/oauth/code/callback"
      || redirect.search || redirect.hash
      || url.searchParams.get("code") !== "true"
      || !state || state.length > 4096) return null;
    return {
      state,
      redirectOrigin: redirect.origin,
      redirectPath: redirect.pathname,
    };
  } catch (_) { return null; }
}

function isHarnessAuthNavigation(value, provider, contract = null) {
  try {
    const url = new URL(value);
    if (!["claude-subscription-directsdk-experimental", "openai-codex", "xai-oauth"].includes(provider)) return false;
    if (provider === "claude-subscription-directsdk-experimental" && contract) {
      const stateMatches = url.searchParams.get("state") === contract.state;
      if (url.protocol === "https:" && !url.username && !url.password && !url.port
        && url.origin === contract.redirectOrigin && url.pathname === contract.redirectPath) {
        return stateMatches;
      }
    }
    if (url.protocol !== "https:" || url.username || url.password || url.port) return false;
    const hosts = provider === "claude-subscription-directsdk-experimental"
      ? new Set(["claude.com", "claude.ai", "accounts.google.com"])
      : (provider === "openai-codex"
        ? new Set(["auth.openai.com", "chatgpt.com", "accounts.google.com"])
        : new Set(["accounts.x.ai", "auth.x.ai", "x.ai", "accounts.google.com"]));
    return hosts.has(url.hostname);
  } catch (_) { return false; }
}

function hasExactOrigin(value, expected) {
  try {
    return new URL(value).origin === new URL(expected).origin;
  } catch (_) {
    return false;
  }
}

function parseNativeArtifactTarget(value, expectedBackendUrl = backendUrl) {
  const target = value instanceof URL ? value : new URL(String(value || "").trim());
  if (!expectedBackendUrl) throw new Error("Mia backend is unavailable.");
  const backend = new URL(expectedBackendUrl);
  if (target.origin !== backend.origin || target.username || target.password || target.hash) return null;
  if (!/^\/api\/conversations\/[^/]+\/attachments\/[^/]+$/.test(target.pathname)) return null;

  const entries = Array.from(target.searchParams.entries());
  const previewEntries = entries.filter(([key]) => key === "preview");
  const workspaceEntries = entries.filter(([key]) => key === "workspace");
  if (previewEntries.length !== 1 || previewEntries[0][1] !== "true") return null;
  if (workspaceEntries.length > 1) return null;
  if (workspaceEntries.length === 1 && !["solo", "multiplayer_test"].includes(workspaceEntries[0][1])) return null;
  if (entries.some(([key]) => key !== "preview" && key !== "workspace")) return null;
  return target;
}

function normalizeArtifactTarget(value, expectedBackendUrl = backendUrl) {
  const input = String(value || "").trim();
  if (!input) throw new Error("Mia attachment preview URL is required.");
  let target;
  try { target = parseNativeArtifactTarget(input, expectedBackendUrl); } catch (_) { target = null; }
  if (!target) {
    throw new Error("Only exact Mia conversation attachment preview URLs can be opened here.");
  }
  return target.toString();
}

function normalizeInAppArtifactTarget(value, senderUrl = "") {
  const input = String(value || "").trim();
  if (!input) throw new Error("Artifact URL is required.");
  if (/^[/?#]/.test(input)) {
    const base = backendUrl || senderUrl;
    if (!base) throw new Error("Mia backend is unavailable.");
    return normalizeArtifactTarget(new URL(input, base).toString());
  }
  return normalizeArtifactTarget(input);
}

function isNativeArtifactTarget(value, expectedBackendUrl = backendUrl) {
  try { return Boolean(parseNativeArtifactTarget(value, expectedBackendUrl)); } catch (_) { return false; }
}

function isArtifactBootstrapTarget(value) {
  return String(value || "") === pathToFileURL(ARTIFACT_START_ENTRYPOINT).toString();
}

function isExternalArtifactHttpUrl(value) {
  try {
    const target = new URL(value);
    if (!["http:", "https:"].includes(target.protocol)) return false;
    return !backendUrl || target.origin !== new URL(backendUrl).origin;
  } catch (_) {
    return false;
  }
}

// A web link in an artifact opens as a tab in Mia's own browser (its tabs
// and sign-ins), never in the artifact pane's sandboxed session or another
// browser. The pane closes so the tab is in front.
function openExternalArtifactLink(value) {
  if (!isExternalArtifactHttpUrl(value)) return false;
  setArtifactPanelVisible(false);
  void openLinkInMiaBrowser(String(value), "browser");
  return true;
}

function artifactNavigationAllowed(value) {
  return isArtifactBootstrapTarget(value) || isNativeArtifactTarget(value);
}

function blockArtifactNavigation(event, value) {
  event.preventDefault();
  if (openExternalArtifactLink(value)) {
    artifactLastError = "Web links open in Mia's browser.";
  } else {
    artifactLastError = "Only Mia attachment previews can be opened in this pane.";
  }
  sendArtifactState();
}

function getArtifactState() {
  const contents = artifactView && !artifactView.webContents.isDestroyed()
    ? artifactView.webContents
    : null;
  return {
    visible: artifactPanelVisible,
    url: artifactDisplayUrl,
    loading: contents ? contents.isLoading() : false,
    canGoBack: contents ? contents.navigationHistory.canGoBack() : false,
    canGoForward: contents ? contents.navigationHistory.canGoForward() : false,
    error: artifactLastError,
  };
}

function sendArtifactState() {
  if (!artifactToolbarView || artifactToolbarView.webContents.isDestroyed()) return;
  artifactToolbarView.webContents.send("miaos-artifact-state", getArtifactState());
}

async function syncArtifactSessionCookies(target, destinationSession = configureArtifactSession()) {
  const sourceSession = mainWindow && mainWindow.webContents && mainWindow.webContents.session;
  if (!sourceSession || !sourceSession.cookies || typeof sourceSession.cookies.get !== "function"
    || !destinationSession.cookies || typeof destinationSession.cookies.set !== "function") return;
  const targetUrl = new URL(target);
  const backend = new URL(backendUrl);
  if (targetUrl.origin !== backend.origin) throw new Error("Artifact preview origin is not the Mia backend.");
  // The pane is ephemeral, but it can be reused during one app process. Clear
  // only its exact Mia-origin cookies before copying the current UI session;
  // no cookie is ever written to an external or general-browser origin.
  if (typeof destinationSession.cookies.get === "function"
    && typeof destinationSession.cookies.remove === "function") {
    const existing = await destinationSession.cookies.get({ url: backend.origin });
    for (const cookie of existing) {
      await destinationSession.cookies.remove(`${backend.origin}${cookie.path || "/"}`, cookie.name);
    }
  }
  const cookies = await sourceSession.cookies.get({ url: backend.origin });
  for (const cookie of cookies) {
    const details = {
      url: `${targetUrl.protocol}//${targetUrl.host}${cookie.path || "/"}`,
      name: cookie.name,
      value: cookie.value,
      path: cookie.path || "/",
      secure: cookie.secure,
      httpOnly: cookie.httpOnly,
    };
    if (cookie.sameSite) details.sameSite = cookie.sameSite;
    if (cookie.expirationDate) details.expirationDate = cookie.expirationDate;
    await destinationSession.cookies.set(details);
  }
}

const ARTIFACT_OFFSCREEN_GAP = 10000;

function layoutArtifactPanel() {
  if (!mainWindow || !artifactToolbarView || !artifactView) return;
  const [windowWidth, windowHeight] = mainWindow.getContentSize();
  const panelWidth = Math.min(windowWidth, Math.max(520, Math.min(760, Math.floor(windowWidth * 0.55))));
  // A hidden view can still take the mouse on macOS, so the closed panel also
  // sits off the window, keeping its size. Clicks then only reach what is in
  // front. Same rule as browser tabs.
  const panelX = artifactPanelVisible ? windowWidth - panelWidth : -(panelWidth + ARTIFACT_OFFSCREEN_GAP);

  artifactToolbarView.setBounds({
    x: panelX,
    y: 0,
    width: panelWidth,
    height: ARTIFACT_TOOLBAR_HEIGHT,
  });
  artifactView.setBounds({
    x: panelX,
    y: ARTIFACT_TOOLBAR_HEIGHT,
    width: panelWidth,
    height: Math.max(0, windowHeight - ARTIFACT_TOOLBAR_HEIGHT),
  });
}

function setArtifactPanelVisible(visible) {
  artifactPanelVisible = Boolean(visible);
  if (!artifactToolbarView || !artifactView) return;
  artifactToolbarView.setVisible(artifactPanelVisible);
  artifactView.setVisible(artifactPanelVisible);
  layoutArtifactPanel();
  if (artifactPanelVisible) artifactToolbarView.webContents.focus();
  sendArtifactState();
}

async function navigateArtifact(value) {
  if (!artifactView || artifactView.webContents.isDestroyed()) {
    return { ok: false, error: "Artifact browser is unavailable." };
  }

  let target;
  try {
    target = normalizeArtifactTarget(value);
  } catch (error) {
    artifactLastError = error.message;
    sendArtifactState();
    return { ok: false, error: artifactLastError };
  }

  setArtifactPanelVisible(true);
  artifactDisplayUrl = target;
  artifactLastError = "";
  sendArtifactState();
  try {
    await artifactView.webContents.loadURL(target);
    return { ok: true, state: getArtifactState() };
  } catch (error) {
    if (error && error.code === "ERR_ABORTED") return { ok: true, state: getArtifactState() };
    artifactLastError = error && error.message ? error.message : "Unable to load the artifact.";
    sendArtifactState();
    return { ok: false, error: artifactLastError };
  }
}

// Opens a page as a normal tab in Mia's browser, the one with the person's
// tabs and sign-ins, and brings the Browser view forward. An attachment
// preview first gets its one-time grant (browser-attachment-auth.cjs).
async function openLinkInMiaBrowser(target, kind = "browser") {
  if (!nativeBrowser || typeof nativeBrowser.openLink !== "function" || !mainWindow || mainWindow.isDestroyed()) return false;
  try {
    if (kind === "attachment") await nativeBrowser.prepareAttachment(target, mainWindow.webContents.session);
    nativeBrowser.openLink(target);
    return true;
  } catch (error) {
    desktopLog(`open link in Mia browser failed: ${error.message}`);
    return false;
  }
}

function configureArtifactSession() {
  const artifactSession = session.fromPartition(ARTIFACT_PARTITION);
  if (artifactSessionConfigured) return artifactSession;
  artifactSessionConfigured = true;

  artifactSession.setPermissionCheckHandler(() => false);
  artifactSession.setPermissionRequestHandler((_webContents, _permission, callback) => callback(false));
  artifactSession.setDevicePermissionHandler(() => false);
  artifactSession.on("will-download", (event) => event.preventDefault());
  return artifactSession;
}

function configureArtifactContents(contents) {
  contents.setWindowOpenHandler(({ url }) => {
    if (artifactNavigationAllowed(url)) {
      setImmediate(() => navigateArtifact(url));
    } else {
      openExternalArtifactLink(url);
      artifactLastError = isExternalArtifactHttpUrl(url)
        ? "Web links open in Mia's browser."
        : "Only Mia attachment previews can be opened in this pane.";
      sendArtifactState();
    }
    return { action: "deny" };
  });
  contents.on("will-navigate", (event) => {
    if (!artifactNavigationAllowed(event.url)) blockArtifactNavigation(event, event.url);
  });
  contents.on("will-redirect", (event, url) => {
    if (!artifactNavigationAllowed(url)) blockArtifactNavigation(event, url);
  });
  contents.on("did-start-loading", sendArtifactState);
  contents.on("did-stop-loading", sendArtifactState);
  contents.on("did-navigate", (_event, url) => {
    if (!artifactNavigationAllowed(url)) {
      artifactLastError = "Only Mia attachment previews can be opened in this pane.";
      try { contents.stop(); } catch (_) { /* navigation is already complete */ }
      sendArtifactState();
      return;
    }
    artifactDisplayUrl = isArtifactBootstrapTarget(url) ? "" : url;
    artifactLastError = "";
    sendArtifactState();
  });
  contents.on("did-navigate-in-page", (_event, url) => {
    if (!isNativeArtifactTarget(url)) {
      artifactLastError = "In-page navigation is not available in artifact previews.";
      sendArtifactState();
      return;
    }
    artifactDisplayUrl = url;
    sendArtifactState();
  });
  contents.on("did-fail-load", (_event, errorCode, description, validatedURL, isMainFrame) => {
    if (!isMainFrame || errorCode === -3) return;
    if (artifactNavigationAllowed(validatedURL)) artifactDisplayUrl = validatedURL;
    artifactLastError = description || `Load failed (${errorCode}).`;
    sendArtifactState();
  });
}

function createArtifactPanel() {
  configureArtifactSession();

  artifactView = new WebContentsView({
    webPreferences: {
      partition: ARTIFACT_PARTITION,
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      webSecurity: true,
      allowRunningInsecureContent: false,
      devTools: false,
    },
  });
  artifactView.setBackgroundColor("#ffffff");
  configureArtifactContents(artifactView.webContents);

  artifactToolbarView = new WebContentsView({
    webPreferences: {
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      preload: path.join(__dirname, "artifact-preload.cjs"),
      devTools: false,
    },
  });
  artifactToolbarView.setBackgroundColor("#f7f7f5");
  artifactToolbarView.webContents.setWindowOpenHandler(() => ({ action: "deny" }));
  const toolbarUrl = pathToFileURL(ARTIFACT_TOOLBAR_ENTRYPOINT).toString();
  artifactToolbarView.webContents.on("will-navigate", (event) => {
    if (event.url !== toolbarUrl) event.preventDefault();
  });
  artifactToolbarView.webContents.on("did-finish-load", sendArtifactState);

  mainWindow.contentView.addChildView(artifactView);
  mainWindow.contentView.addChildView(artifactToolbarView);
  artifactView.setVisible(false);
  artifactToolbarView.setVisible(false);
  layoutArtifactPanel();
  artifactView.webContents.loadFile(ARTIFACT_START_ENTRYPOINT).catch((error) => {
    artifactLastError = error.message;
    sendArtifactState();
  });
  artifactToolbarView.webContents.loadFile(ARTIFACT_TOOLBAR_ENTRYPOINT).catch((error) => {
    desktopLog(`artifact toolbar error ${error.message}`);
  });
}

function disposeArtifactPanel(window, toolbarView, contentView) {
  for (const view of [toolbarView, contentView]) {
    if (!view) continue;
    try {
      if (window && !window.isDestroyed()) window.contentView.removeChildView(view);
    } catch (_) { /* the BrowserWindow may already be tearing down */ }
    try {
      if (view.webContents && !view.webContents.isDestroyed()) view.webContents.close();
    } catch (_) { /* closing twice is harmless during app shutdown */ }
  }
}


function harnessAuthPopupOptions(parent, show = true) {
  return {
    parent,
    modal: false,
    show,
    autoHideMenuBar: true,
    width: 560,
    height: 720,
    webPreferences: {
      session: parent.webContents.session,
      preload: path.join(__dirname, "google-oauth-preload.cjs"),
      contextIsolation: true,
      sandbox: true,
      nodeIntegration: false,
    },
  };
}

async function completeClaudeAuthCallback(window, value, contract, localBackend) {
  if (!contract || !localBackend) return false;
  try {
    const url = new URL(value);
    if (url.origin !== contract.redirectOrigin || url.pathname !== contract.redirectPath
      || !isHarnessAuthNavigation(value, "claude-subscription-directsdk-experimental", contract)) return false;
    const code = url.searchParams.get("code") || "";
    const state = url.searchParams.get("state") || "";
    if (!code || code.length > 4096 || /[\s\x00-\x1f\x7f#]/.test(code)) return false;
    // Use Mia's existing authenticated session. The official CLI remains the
    // credential owner; no token, callback URL, or code is logged or persisted.
    const response = await window.webContents.session.fetch(new URL("/api/settings/harness/auth/complete", localBackend).href, {
      method: "POST",
      credentials: "include",
      redirect: "error",
      headers: { "Content-Type": "application/json", Origin: new URL(localBackend).origin },
      body: JSON.stringify({ provider: "claude-subscription-directsdk-experimental", code: `${code}#${state}`, state }),
    });
    if (response.status !== 202) desktopLog(`Claude automatic completion rejected: HTTP ${response.status}`);
    return response.status === 202;
  } catch (_) {
    // Leave the official code page available for the manual fallback.
    desktopLog("Claude automatic completion unavailable; manual fallback retained");
    return false;
  }
}

function configureNavigation(window, expectedBackendUrl, _legacyClerkFlow = false, harnessAuthProvider = "", inheritedAuthContract = null, nestedAuthPopup = false) {
  const isLocal = url => (expectedBackendUrl || backendUrl) && hasExactOrigin(url, expectedBackendUrl || backendUrl);
  let harnessAuthContract = inheritedAuthContract;
  let mayLoadAuthBootstrap = !nestedAuthPopup;
  let completionInFlight = false;
  const isBoundHarnessAuthNavigation = value => {
    if (harnessAuthProvider === "claude-subscription-directsdk-experimental") {
      const start = claudeAuthStartContract(value);
      if (start && !harnessAuthContract) harnessAuthContract = start;
    }
    if (!isHarnessAuthNavigation(value, harnessAuthProvider, harnessAuthContract)) return false;
    mayLoadAuthBootstrap = false;
    return true;
  };
  window.webContents.setWindowOpenHandler(({ url }) => {
    if (harnessAuthProvider) {
      // OAuth providers use the returned Window and its opener to finish
      // sign-in. Replacing the parent after denying window.open destroys
      // that relationship, even though the Google page itself still loads.
      return isBoundHarnessAuthNavigation(url) ? {
        action: "allow",
        overrideBrowserWindowOptions: harnessAuthPopupOptions(window),
      } : { action: "deny" };
    }
    const provider = harnessAuthRedirectProvider(url, expectedBackendUrl);
    if (isLocal(url) && provider) return {
      action: "allow",
      // System-browser providers hand off before the page draws, so their
      // pop-up starts hidden instead of flashing on screen.
      overrideBrowserWindowOptions: harnessAuthPopupOptions(window, !SYSTEM_BROWSER_AUTH_PROVIDERS.has(provider)),
    };
    // Desktop login uses the native client and system browser; never revive
    // the cookie-backed embedded Google flow from an old renderer.
    if (isClerkGoogleOAuthUrl(url)) return { action: "deny" };
    if (isAllowedExternalUrl(url)) {
      shell.openExternal(url);
      return { action: "deny" };
    }
    // An artifact, attachment or web page never becomes a second app
    // window: it opens as a tab in Mia's browser, with its sign-ins.
    const link = mainWindowLinkAction(url, expectedBackendUrl || backendUrl);
    if (link.action === "allow") return { action: "allow" };
    if (link.action === "attachment" || link.action === "browser") void openLinkInMiaBrowser(link.url, link.action);
    return { action: "deny" };
  });
  window.webContents.on("did-create-window", (child, details) => {
    configureNavigation(
      child,
      expectedBackendUrl,
      false,
      harnessAuthProvider || harnessAuthRedirectProvider(details.url, expectedBackendUrl),
      harnessAuthContract,
      Boolean(harnessAuthProvider)
    );
  });
  window.webContents.on("did-navigate", (_event, url) => {
    if (harnessAuthProvider === "claude-subscription-directsdk-experimental" && !completionInFlight) {
      completionInFlight = true;
      void completeClaudeAuthCallback(window, url, harnessAuthContract, expectedBackendUrl || backendUrl).then(accepted => {
        completionInFlight = false;
        if (accepted) {
          try { window.close(); } catch (_) { /* already closed */ }
        }
      });
    }
  });
  const guardNavigation = (event, targetUrl) => {
    const url = targetUrl || event.url;
    if (harnessAuthProvider && mayLoadAuthBootstrap
      && harnessAuthRedirectProvider(url, expectedBackendUrl) === harnessAuthProvider) return;
    if (SYSTEM_BROWSER_AUTH_PROVIDERS.has(harnessAuthProvider) && isBoundHarnessAuthNavigation(url)) {
      // Hand the page to the user's own browser; Mia finishes from the code.
      // When Mia is the default browser that would land back in Mia, on top of
      // the code and without USB security keys, so the sign-in panel offers
      // the link and the code to copy instead.
      event.preventDefault();
      if (!miaIsDefaultBrowser()) shell.openExternal(url);
      try { window.close(); } catch (_) { /* already closed */ }
      return;
    }
    if (harnessAuthProvider && isBoundHarnessAuthNavigation(url)) return;
    if (harnessAuthProvider) {
      try {
        const blocked = new URL(url);
        desktopLog(`Provider auth navigation blocked: ${blocked.origin}${blocked.pathname}`);
      } catch (_) { /* never log unparsed URLs or query credentials */ }
      event.preventDefault();
      return;
    }
    if (isClerkGoogleOAuthUrl(url)) { event.preventDefault(); return; }
    if (isAllowedExternalUrl(url)) {
      event.preventDefault();
      shell.openExternal(url);
      return;
    }
    // Mia's window only ever shows Mia. A link to an artifact, attachment or
    // web page (from a chat message, an artifact card, a sign-in button)
    // opens a Mia browser tab instead of replacing the app; Mia's API is
    // never a page of its own.
    const link = mainWindowLinkAction(url, expectedBackendUrl || backendUrl);
    if (link.action === "allow") return;
    event.preventDefault();
    if (link.action === "attachment" || link.action === "browser") void openLinkInMiaBrowser(link.url, link.action);
  };
  window.webContents.on("will-navigate", guardNavigation);
  if (harnessAuthProvider) window.webContents.on("will-redirect", guardNavigation);
  if (SYSTEM_BROWSER_AUTH_PROVIDERS.has(harnessAuthProvider)) {
    // Reached only when no hand-off happened (e.g. an error page): show it.
    window.webContents.on("did-finish-load", () => {
      if (!window.isDestroyed() && !window.isVisible()) window.show();
    });
  }
}

function invokeDevelopmentAction(label, action) {
  try {
    const result = action();
    if (result && typeof result.catch === "function") {
      result.catch(error => desktopLog(`${label} failed: ${error.message}`));
    }
    return result;
  } catch (error) {
    desktopLog(`${label} failed: ${error.message}`);
    return undefined;
  }
}

function createDevelopmentMenu(actions = {}) {
  const handlers = {
    startServer: actions.startServer || developmentStartServer,
    stopServer: actions.stopServer || developmentStopServer,
    restartServer: actions.restartServer || developmentRestartServer,
    openServerLog: actions.openServerLog || developmentOpenServerLog,
    refreshUi: actions.refreshUi || developmentRefreshUi,
  };
  const serverActions = new Set(["startServer", "stopServer", "restartServer"]);
  let pendingServerAction = null;
  const item = (label, key) => ({
    label,
    click: () => {
      if (serverActions.has(key) && pendingServerAction) return pendingServerAction;
      const result = invokeDevelopmentAction(label, handlers[key]);
      if (serverActions.has(key) && result && typeof result.then === "function") {
        pendingServerAction = result;
        const clearPending = () => {
          if (pendingServerAction === result) pendingServerAction = null;
        };
        result.then(clearPending, clearPending);
      }
      return result;
    },
  });
  return {
    label: "Development",
    submenu: [
      item("Start server", "startServer"),
      item("Stop server", "stopServer"),
      item("Restart server", "restartServer"),
      item("Open CMD with server log", "openServerLog"),
      { type: "separator" },
      item("UI refresh", "refreshUi"),
    ],
  };
}

function createApplicationMenuTemplate() {
  const viewItems = [
    {
      label: "Reload Mia",
      accelerator: "CommandOrControl+R",
      click: () => developmentRefreshUi().catch(error => desktopLog(`UI refresh failed: ${error.message}`)),
    },
    { role: "togglefullscreen" },
  ];
  if (!app.isPackaged) viewItems.unshift({ role: "toggleDevTools" });
  // The application-name menu (role "appMenu") exists only on macOS and
  // throws when built elsewhere; Windows and Linux get their quit affordance
  // in the File menu instead.
  const settingsItem = {
    label: "Settings…",
    accelerator: "CommandOrControl+,",
    click: () => {
      if (!mainWindow || mainWindow.isDestroyed()) return;
      mainWindow.show();
      mainWindow.webContents.send("miaos-open-settings");
    },
  };
  const fileItems = [{ label: "Close Window", click: () => mainWindow?.close() }];
  if (process.platform !== "darwin") fileItems.unshift(settingsItem, { type: "separator" });
  if (process.platform !== "darwin") fileItems.push({ type: "separator" }, { role: "quit" });
  const template = [
    ...(process.platform === "darwin" ? [{
      role: "appMenu",
      submenu: [
        { role: "about" },
        { type: "separator" },
        settingsItem,
        { type: "separator" },
        { role: "services" },
        { type: "separator" },
        { role: "hide" },
        { role: "hideOthers" },
        { role: "unhide" },
        { type: "separator" },
        { role: "quit" },
      ],
    }] : []),
    { label: "File", submenu: fileItems },
    { role: "editMenu" },
    { label: "View", submenu: viewItems },
    { label: "Browser", submenu: [] },
    { role: "windowMenu" },
    {
      role: "help",
      submenu: [{
        label: "Check for Updates…",
        enabled: ["darwin", "win32"].includes(process.platform),
        click: () => checkForMiaUpdate({ interactive: true }),
      }, {
        label: "Force Update…",
        enabled: ["darwin", "win32"].includes(process.platform),
        click: () => { forceMiaUpdate().catch(error => desktopLog(`force update failed: ${error && error.message || "unknown error"}`)); },
      }],
    },
  ];
  if (!app.isPackaged) template.splice(5, 0, createDevelopmentMenu());
  return template;
}

function installBrowserMenu() {
  // Own browser accelerators exactly once. Default macOS role accelerators
  // can survive renderer focus changes after closing a native Save dialog.
  const definitions = [
    ["Focus Address", "CommandOrControl+L", "l"],
    ["New Tab", "CommandOrControl+T", "t"],
    ["Reopen Closed Tab", "CommandOrControl+Shift+T", "T"],
    ["Close Tab", "CommandOrControl+W", "w"],
    // Cmd+R belongs to Mia (View > Reload Mia); the page gets the hard reload.
    ["Hard Reload Page", "CommandOrControl+Shift+R", "r"],
    ["Find in Page", "CommandOrControl+F", "f"],
    ["Zoom In", "CommandOrControl+Plus", "+"],
    ["Zoom Out", "CommandOrControl+-", "-"],
    ["Actual Size", "CommandOrControl+0", "0"],
  ];
  const browserItems = definitions.map(([label, accelerator, key]) => ({
    label, accelerator, click: () => {
      if (nativeBrowser && nativeBrowser.shortcut(key)) return;
      if (!mainWindow || mainWindow.isDestroyed()) return;
      // Browser menu actions must never fall through to shell/window actions.
      // Focus Address and New Tab can also serve as browser entry points when
      // the browser surface is currently closed; Close Tab does nothing there.
      if (["l", "t", "w"].includes(key) && !mainWindow.webContents.isDestroyed()) {
        mainWindow.webContents.send("miaos-browser-open", key);
      }
    },
  }));
  browserItems.push(
    { type: "separator" },
    {
      label: "Clear Browser Data",
      click: () => nativeBrowser?.clearData().catch(error => desktopLog(`browser data cleanup failed: ${error.message}`)),
    },
  );
  const template = createApplicationMenuTemplate();
  template.find(item => item.label === "Browser").submenu = browserItems;
  Menu.setApplicationMenu(Menu.buildFromTemplate(template));
}

function applyAppBranding() {
  // Packaged macOS builds get their Dock icon from the signed bundle's
  // CFBundleIconFile. setIcon is only needed for the generic Electron binary
  // used in development, and attempting it in a packaged app needlessly asks
  // nativeImage to reopen the already-installed ICNS at runtime.
  if (process.platform === "darwin" && !app.isPackaged && app.dock && fs.existsSync(MIA_ICON_PATH)) {
    try {
      const result = app.dock.setIcon(
        fs.existsSync(MIA_MAC_ICON_PATH) ? MIA_MAC_ICON_PATH : MIA_ICON_PATH,
      );
      if (result && typeof result.catch === "function") {
        result.catch((error) => desktopLog(`dock icon error ${error.message}`));
      }
    } catch (error) {
      desktopLog(`dock icon error ${error.message}`);
    }
  }
}

function createWindow() {
  const windowIconPath = process.platform === "linux" && fs.existsSync(MIA_LINUX_ICON_PATH)
    ? MIA_LINUX_ICON_PATH
    : MIA_ICON_PATH;
  const window = new BrowserWindow({
    show: false,
    ...(process.env.MIA_FULL_BROWSER_DIR ? { frame: false, x: 0, y: 0 } : {}),
    width: process.env.MIA_FULL_BROWSER_DIR ? 1200 : 1440,
    height: process.env.MIA_FULL_BROWSER_DIR ? 760 : 900,
    minWidth: process.env.MIA_FULL_BROWSER_DIR ? 320 : 960,
    minHeight: process.env.MIA_FULL_BROWSER_DIR ? 240 : 640,
    backgroundColor: "#f5f6f8",
    icon: fs.existsSync(windowIconPath) ? windowIconPath : undefined,
    // On macOS, hide the title bar and keep the
    // window buttons inline with the top row of the app.
    ...(process.platform === "darwin" ? { titleBarStyle: "hidden", trafficLightPosition: { x: 11, y: 14 } } : {}),
    webPreferences: {
      additionalArguments: process.env.MIA_FULL_BROWSER_DIR ? ["--mia-browser-display"] : [],
      // Shared chat and owner bot dispatch must keep polling while Mia is covered or minimized.
      backgroundThrottling: false,
      contextIsolation: true,
      nodeIntegration: false,
      preload: path.join(__dirname, "preload.cjs"),
      sandbox: true,
    },
  });
  mainWindow = window;
  configureNavigation(window);
  nativeBrowser = createBrowser(
    window,
    () => backendUrl ? new URL(backendUrl).origin : "",
    desktopLog,
    {
      statePath: path.join(app.getPath("userData"), "miaos-browser-state.json"),
      safeStorage,
      workspaceRoot: miaosWorkspacePath(),
      // `app:name` in the address bar or from a bot: the person's own app folders, then the company apps installed here.
      resolveApp: name => findApp(name, { miaFolder: miaosWorkspacePath(), appsDir: path.join(app.getPath("userData"), "team-apps") }),
      // Development only: a shorter wait before background tabs sleep.
      tabSleepAfterMs: app.isPackaged ? undefined : Number(process.env.MIAOS_TAB_SLEEP_MS) || undefined,
      onActorEvent: createActorDiagnostics({
        enabled: !app.isPackaged && process.env.MIAOS_LOCAL_PROFILE === "1" && process.env.MIAOS_BROWSER_ACTOR_DIAGNOSTICS === "1",
        log: desktopLog,
      }),
      resolveActor: sessionId => resolveBrowserActor(window, sessionId),
      onDisplayEvent: process.env.MIA_FULL_BROWSER_DIR ? event => {
        if (backendProcess?.connected) backendProcess.send({ type: "display.event", event }, () => {});
      } : null,
      appRequest: (pathname, request) => desktopAppRequest(window, pathname, request),
      onClerkAuthCallback: receiveAuthCallback,
      // A notification Mia caught from a site the person allowed. For now it
      // is shown on the desktop under Mia's name; bots do not act on it yet.
      onSiteNotification: ({ origin, title, body }) => {
        if (!Notification.isSupported()) return;
        new Notification({ title: `${new URL(origin).hostname}: ${title || "Notification"}`.slice(0, 120), body: body.slice(0, 240) }).show();
      },
    },
  );
  const windowNativeBrowser = nativeBrowser;
  require("./display-wheel.cjs").attachDisplayWheel(window, process.env.MIA_FULL_BROWSER_DIR);
  // Apps in the page's pane (app-sandbox.cjs). A reload of Mia's own page
  // forgets its tabs, so the apps they showed close with it.
  const windowAppPanes = appPanes = createAppPanes({
    window,
    session,
    WebContentsView,
    openWebLink: url => { void openLinkInMiaBrowser(url); },
    onState: payload => { if (!window.isDestroyed()) window.webContents.send("miaos-app-state", payload); },
    onLinkBlocked: payload => { if (!window.isDestroyed()) window.webContents.send("miaos-app-state", { key: payload.key, blockedLink: payload }); },
  });
  window.webContents.on("did-start-loading", () => windowAppPanes.closeAll());
  createArtifactPanel();
  const windowArtifactToolbarView = artifactToolbarView;
  const windowArtifactView = artifactView;
  window.on("resize", layoutArtifactPanel);
  window.webContents.on("did-finish-load", () => {
    desktopLog("main window loaded");
  });
  window.webContents.on("did-fail-load", (_event, errorCode) => {
    desktopLog(`main window load failed ${errorCode}`);
  });
  // Opt-in diagnostics for disposable QA profiles. Do not persist ordinary
  // renderer console output because chat content and provider errors can carry
  // user data; this flag is supplied only while reproducing a local defect.
  if (process.env.MIAOS_RENDERER_DIAGNOSTICS === "1") {
    window.webContents.on("console-message", (event, legacyLevel, legacyMessage, legacyLineNumber) => {
      const level = String(event && event.level || legacyLevel || "info");
      const message = String(event && event.message || legacyMessage || "").slice(0, 2000);
      const lineNumber = Number(event && event.lineNumber || legacyLineNumber || 0);
      desktopLog(`renderer console level=${level} line=${lineNumber} message=${message}`);
    });
  }
  // A gone renderer leaves an empty (black in dark mode) window that never
  // recovers on its own. Load Mia again; a crash loop stops after a few
  // tries a minute so it cannot spin.
  let rendererRecoveries = [];
  window.webContents.on("render-process-gone", (_event, details) => {
    const reason = details && details.reason || "unknown";
    desktopLog(`renderer process gone reason=${reason}`);
    if (reason === "clean-exit" || window.isDestroyed()) return;
    const now = Date.now();
    rendererRecoveries = rendererRecoveries.filter(at => now - at < 60000);
    if (rendererRecoveries.length >= 3) return;
    rendererRecoveries.push(now);
    setTimeout(() => {
      if (window.isDestroyed() || !backendUrl) return;
      window.webContents.loadURL(backendUrl).catch(error => desktopLog(`renderer recovery failed: ${error.message}`));
    }, 300);
  });
  window.webContents.on("context-menu", (_event, params) => {
    const items = params.isEditable
      ? [{ role: "cut" }, { role: "copy" }, { role: "paste" }]
      : params.selectionText ? [{ role: "copy" }] : [];
    if (items.length) Menu.buildFromTemplate(items).popup({ window });
  });
  let closePrepared = false;
  let closePreparing = false;
  window.on("close", (event) => {
    if (closePrepared) return;
    event.preventDefault();
    if (closePreparing) return;
    closePreparing = true;
    Promise.race([
      windowNativeBrowser && typeof windowNativeBrowser.prepareToClose === "function"
        ? windowNativeBrowser.prepareToClose()
        : Promise.resolve(),
      new Promise(resolve => setTimeout(resolve, 1000)),
    ]).catch(error => desktopLog(`browser close preparation failed: ${error.message}`)).finally(() => {
      disposeArtifactPanel(window, windowArtifactToolbarView, windowArtifactView);
      closePrepared = true;
      if (!window.isDestroyed()) window.close();
      // The first app.quit() is interrupted by the asynchronous close
      // preparation above. On macOS, closing the last window does not quit the
      // application, so explicitly resume the quit after the prepared close;
      // otherwise the main/GPU/audio processes remain alive without a window.
      if (isQuitting) setImmediate(() => app.quit());
    });
  });
  window.on("closed", () => {
    if (mainWindow === window) mainWindow = null;
    if (!mainWindow) externalLinks.setReady(false);
    windowAppPanes.closeAll();
    if (appPanes === windowAppPanes) appPanes = null;
    if (artifactToolbarView === windowArtifactToolbarView) artifactToolbarView = null;
    if (artifactView === windowArtifactView) artifactView = null;
    if (!mainWindow) {
      nativeBrowser = null;
      artifactPanelVisible = false;
      artifactDisplayUrl = "";
      artifactLastError = "";
    }
  });
  return window;
}

function revealMainWindow(window = mainWindow) {
  if (!window || window.isDestroyed()) return false;
  if (!window.isVisible()) window.show();
  return true;
}

async function showPackagedStartupWindow() {
  if (!mainWindow || mainWindow.isDestroyed()) return;
  const splash = new BrowserWindow({
    ...mainWindow.getBounds(),
    show: false,
    backgroundColor: "#f5f6f8",
    icon: fs.existsSync(MIA_ICON_PATH) ? MIA_ICON_PATH : undefined,
    webPreferences: { contextIsolation: true, nodeIntegration: false, sandbox: true },
  });
  startupWindow = splash;
  startupHandoff = false;
  splash.on("closed", () => {
    if (startupWindow === splash) startupWindow = null;
    if (!startupHandoff && !isQuitting) app.quit();
  });
  try {
    await splash.loadFile(path.join(__dirname, "renderer", "startup.html"));
    if (!splash.isDestroyed()) splash.show();
  } catch (error) {
    desktopLog(`startup screen failed: ${error.message}`);
    startupHandoff = true;
    if (!splash.isDestroyed()) splash.destroy();
    if (mainWindow && !mainWindow.isDestroyed()) {
      await mainWindow.loadFile(RENDERER_ENTRYPOINT);
      revealMainWindow();
    }
  }
}

function finishPackagedStartupWindow() {
  if (!mainWindow || mainWindow.isDestroyed()) return;
  const splash = startupWindow;
  if (splash && !splash.isDestroyed()) mainWindow.setBounds(splash.getBounds());
  revealMainWindow();
  startupHandoff = true;
  if (splash && !splash.isDestroyed()) splash.close();
}

async function loadMiaOS() {
  if (!mainWindow) return false;
  try {
    const resolvedBackend = await resolveBackend();
    desktopLog(`load target ${resolvedBackend || "fallback"}`);
    if (resolvedBackend) {
      try {
        await nativeBrowser?.clearLegacyAttachmentCookie?.();
      } catch (error) {
        desktopLog(`legacy attachment cookie cleanup failed: ${error.message}`);
      }
      await withTimeout(
        mainWindow.loadURL(`${resolvedBackend}/#/chat`),
        RENDERER_START_TIMEOUT_MS,
        "Timed out loading Mia",
      );
      return true;
    }
    await withTimeout(
      mainWindow.loadFile(RENDERER_ENTRYPOINT),
      5000,
      "Timed out loading the desktop fallback",
    );
    return false;
  } catch (error) {
    desktopLog(error && error.code === "EADDRINUSE"
      ? "Mia startup failed: local connection occupied"
      : `Mia startup failed: ${error.message}`);
    // A failed or timed-out navigation must not leave the retry IPC call
    // pending forever. Keep the standalone fallback visible and allow the
    // user to try again after starting the server.
    try {
      await mainWindow.loadFile(RENDERER_ENTRYPOINT, {
        query: error && error.code === "EADDRINUSE" ? { reason: "port-busy" } : {},
      });
    } catch (_) { /* window is closing */ }
    return false;
  }
}

// Hermes session id -> { actor, at }. A bot's browser calls arrive in bursts
// from one session, so a short cache keeps each call off the backend.
// A call Mia's own Ghost session asked for, sent as the signed-in person. Only
// the host decides which paths those are; nothing here takes a path from Mia.
async function desktopAppRequest(window, pathname, { method = "GET", body, timeoutMs = 15000, teamWorkspace } = {}) {
  if (!backendUrl || !window || window.isDestroyed()) throw Object.assign(new Error("The Mia app connection is unavailable."), { code: "APP_UNAVAILABLE" });
  const endpoint = new URL(pathname, backendUrl);
  const headers = { Origin: endpoint.origin, ...(body ? { "Content-Type": "application/json" } : {}) };
  if (teamWorkspace) {
    if (pathname !== "/api/mia-app/call" || !["chat_threads", "chat_read"].includes(body?.tool)) {
      throw new Error("Company sign-in is only available for chat reads.");
    }
    const token = await desktopAuth.getSessionToken().catch(() => null);
    if (!token) throw new Error("Sign in to Mia to read company channels.");
    headers["x-hub-token"] = token;
    headers["x-mia-team-workspace"] = teamWorkspace;
  }
  const response = await window.webContents.session.fetch(endpoint.href, {
    method, credentials: "include", redirect: "error",
    headers,
    ...(body ? { body: JSON.stringify(body) } : {}),
    signal: AbortSignal.timeout(timeoutMs),
  });
  const data = await response.json().catch(() => ({}));
  if (!response.ok) throw Object.assign(new Error(data.error || "The Mia app could not do that."), { code: "APP_REQUEST_FAILED" });
  return data;
}

// Mia in a web page (no desktop shell) sees and drives this browser through
// the backend. Bots can read the bridge token, so these calls need a second
// secret that only the backend receives (over its stdin, never in env).
const browserViewerToken = crypto.randomBytes(32).toString("hex");
function viewerTokenMatches(value) {
  const given = Buffer.from(String(value || ""));
  const expected = Buffer.from(browserViewerToken);
  return given.length === expected.length && crypto.timingSafeEqual(given, expected);
}

let displayRequestId = 0;
function displayLookup(op, session) {
  const child = backendProcess;
  if (!child?.connected) return Promise.reject(new Error("Display backend unavailable"));
  const id = ++displayRequestId;
  return new Promise((resolve, reject) => {
    const finish = result => {
      clearTimeout(timer);
      child.off("message", answer);
      child.off("disconnect", failed);
      if (result && backendProcess === child) resolve(result);
      else reject(new Error("Display lookup refused"));
    };
    const failed = () => finish(null);
    const answer = msg => {
      if (msg?.type === "display.answer" && msg.id === id) finish(msg.result);
    };
    const timer = setTimeout(failed, 3000);
    child.on("message", answer);
    child.once("disconnect", failed);
    try { child.send({ type: "display.lookup", id, op, session }, error => { if (error) failed(); }); }
    catch (_) { failed(); }
  });
}

// Asks the backend which bot a Ghost request's Hermes session belongs to,
// through the signed-in app session. Each command verifies the live run, so a
// completed run cannot retain access through an old desktop cache entry.
async function resolveBrowserActor(window, sessionId) {
  // Each refusal leaves one line in the desktop log saying which check failed,
  // never the session itself, so a cloud machine's refusals can be explained.
  let reason = "";
  const unavailable = why => {
    if (why && !reason) reason = why;
    return new Error("Mia could not verify this browser session. Try again when the app connection is available.");
  };
  try {
    if (!backendUrl) throw unavailable("no backend");
    if (!window || window.isDestroyed()) throw unavailable("no app window");
    let body;
    if (typeof process !== "undefined" && process.env.MIA_FULL_BROWSER_DIR) {
      try {
        body = await displayLookup("actor", sessionId);
        if (body?.actor?.kind === "bot") desktopLog("Display verified live bot run");
      }
      catch (_) { throw unavailable("private display lookup failed"); }
    } else {
      let response;
      try {
        const url = new URL("/api/browser/actor", backendUrl);
        url.searchParams.set("session", sessionId);
        response = await window.webContents.session.fetch(url.href, {
          credentials: "include",
          redirect: "error",
          headers: { Origin: new URL(backendUrl).origin },
          signal: AbortSignal.timeout(3000),
        });
      } catch (error) {
        throw unavailable(error && error.name === "TimeoutError" ? "backend took over 3s" : `request failed (${(error && error.name) || "error"})`);
      }
      if (!response.ok) throw unavailable(`backend answered ${response.status}`);
      try { body = await response.json(); } catch (_) { throw unavailable("backend answer was not JSON"); }
    }
    const found = body && body.actor;
    if (!found) throw unavailable(`backend knows no live run for this session${body && body.reason ? ` (${String(body.reason).slice(0, 40)})` : ""}`);
    // The workspace the run belongs to; the browser acts only in that one.
    const workspace = typeof found.workspace === "string" && /^[a-z0-9_-]{1,80}$/.test(found.workspace) ? found.workspace : null;
    if (!workspace) throw unavailable("run has no valid workspace");
    if (found.kind === "mia" && found.botId == null) return { kind: "mia", workspace };
    if (found.kind === "bot" && typeof found.botId === "string"
        && /^[A-Za-z0-9_.:-]{1,120}$/.test(found.botId)) {
      // The folders this bot's run works in: the only ones it may show in
      // the file manager (folder-open.cjs).
      const folders = Array.isArray(found.folders)
        ? found.folders.filter(folder => typeof folder === "string" && folder.length <= 4096 && path.isAbsolute(folder)).slice(0, 4)
        : [];
      return { kind: "bot", botId: found.botId, name: typeof found.name === "string" ? found.name : "", workspace, folders };
    }
    throw unavailable("unknown identity kind");
  } catch (_) {
    desktopLog(`browser actor refused: ${reason || "unexpected error"}`);
    throw unavailable();
  }
}

async function startGhostBridge() {
  if (ghostBridge || !nativeBrowser) return;
  const bridge = ghostBridgePaths();
  ghostBridge = createGhostBridge({
    socketPath: bridge.socketPath,
    tokenPath: bridge.tokenPath,
    handler: (method, params) => {
      if (!nativeBrowser) return Promise.reject(Object.assign(new Error("Mia browser is unavailable."), { code: "BROWSER_ERROR" }));
      if (method.startsWith("viewer.")) {
        if (!viewerTokenMatches(params.viewer_token)) return Promise.reject(Object.assign(new Error("Not allowed."), { code: "AUTH_FAILED" }));
        return nativeBrowser.viewer(method.slice("viewer.".length), params);
      }
      return nativeBrowser.protocol(method, params);
    },
    log: message => desktopLog(message),
  });
  try {
    if (process.env.MIA_FULL_BROWSER_DIR && backendProcess?.connected) {
      try {
        const context = await displayLookup("restore");
        await nativeBrowser.viewer("context", context);
        desktopLog(`Display restored with ${context.bots.length} browser agents`);
      }
      catch (_) { desktopLog("Display awaiting signed-in workspace"); }
    }
    const address = await ghostBridge.start();
    desktopLog(`Ghost browser bridge listening socket=${address.socketPath || "none"} tcp=${address.tcpPort || "none"}`);
  } catch (error) {
    desktopLog(`Ghost browser bridge failed to start: ${error.message}`);
    ghostBridge = null;
  }
}

createDesktopNotifications({
  Notification,
  isTrustedSender: isMainWindowSender,
  // A click comes while Mia is in the background, so bring the app forward
  // and not only its window.
  activate: () => {
    if (process.platform === "darwin") app.focus({ steal: true });
    activateMainWindow();
  },
  openExternal: url => shell.openExternal(url),
  setBadgeCount: count => {
    if (app.dock) app.dock.setBadge(count ? String(count) : "");
    else app.setBadgeCount(count);
  },
  log: message => desktopLog(message),
}).register(ipcMain);

ipcMain.handle("miaos-update", (event, action) => {
  if (!isMainWindowSender(event)) return { phase: "idle" };
  if (action === "install" && updateState.phase === "ready" && offerUpdateInstall) void offerUpdateInstall();
  return updateState;
});

ipcMain.handle("miaos-retry-connection", async (event) => {
  if (!isMainWindowSender(event)) return false;
  // Preserve the loaded renderer (including drafts and native browser tabs)
  // when only its managed backend needs to be restarted. The renderer will
  // reconnect its socket as soon as this resolves.
  if (rendererBackendUrl(mainWindow)) return Boolean(await resolveBackend());
  // The standalone fallback has no live app to reconnect, so replace it with
  // the backend renderer once the service is available.
  return loadMiaOS();
});

let claudeCodeManager = null;
function desktopClaudeCodeManager() {
  if (!claudeCodeManager) claudeCodeManager = createClaudeCodeManager({ home: app.getPath("home") });
  return claudeCodeManager;
}

async function maintainDesktopClaudeCode({ installMissing = false } = {}) {
  const result = await desktopClaudeCodeManager().ensure({ installMissing });
  if (result.available) process.env.CLAUDE_SUBSCRIPTION_DIRECTSDK_COMMAND = result.command;
  else if (result.error) desktopLog(`Claude Code maintenance: ${result.error}`);
  return result;
}

function notifyClaudeMaintenanceFailure(status) {
  if (!status || status.available || !status.installed || !status.error
    || !mainWindow || mainWindow.isDestroyed?.()) return Promise.resolve();
  return dialog.showMessageBox(mainWindow, {
    type: "warning",
    title: "Claude update needs attention",
    message: "Mia couldn’t update Claude Code.",
    detail: "Open Models & Subscriptions from your account menu and choose Update Claude Code to retry. You can continue using other connections.",
    buttons: ["OK"],
    noLink: true,
  });
}

ipcMain.on("miaos-claude-code-status", (event) => {
  const { command, ...status } = isMainWindowSender(event)
    ? desktopClaudeCodeManager().status() : { available: false };
  event.returnValue = status;
});

let claudeCodeInstallPromise = null;
ipcMain.handle("miaos-claude-code-install", async (event) => {
  if (!isMainWindowSender(event)) return { ok: false, error: "This request did not come from Mia." };
  if (claudeCodeInstallPromise) return { ok: false, error: "Claude Code maintenance is already running." };
  claudeCodeInstallPromise = Promise.resolve().then(async () => {
    try {
      const status = desktopClaudeCodeManager().status();
      if (status.available) return { ok: true, alreadyInstalled: true, version: status.version };
      const updating = status.installed;
      const choice = await dialog.showMessageBox(mainWindow, {
        type: "question",
        buttons: ["Cancel", updating ? "Update Claude Code" : "Install Claude Code"],
        defaultId: 0,
        cancelId: 0,
        title: updating ? "Update Claude Code" : "Install Claude Code",
        message: updating ? "Update Claude Code for Mia?" : "Install Anthropic's Claude Code command?",
        detail: "Mia will download and run Anthropic's official installer from claude.ai and verify a compatible version. Mia does not change your Claude login. Claude Desktop is separate.",
        noLink: true,
      });
      if (choice.response !== 1) return { ok: false, cancelled: true };
      const result = await maintainDesktopClaudeCode({ installMissing: true });
      if (!result.available) return { ok: false, error: result.error || "Claude Code could not be updated. Try again in Mia." };
      await developmentRestartServer({ reload: false });
      return { ok: true, installed: true, version: result.version };
    } catch (_) {
      return { ok: false, error: "Claude Code could not be prepared. Try again in Mia." };
    }
  }).finally(() => { claudeCodeInstallPromise = null; });
  return claudeCodeInstallPromise;
});

// Clean slate, desktop half. The backend has already emptied its database
// and the Hermes home; what remains is everything Electron and the shell
// remember (localStorage, IndexedDB, cookies, caches, the renderer and
// browser state files) plus every in-memory cache in the backend process.
// Relaunching the app is the only way to reset the latter, so do both.
function openAccountAndRelaunch(id) {
  accountProfiles.setActive(id);
  desktopLog("account switch: relaunching");
  setImmediate(() => {
    app.relaunch();
    app.quit();
  });
  return { switching: true };
}
ipcMain.handle(ACCOUNTS_CHANNEL, async (event, action, value = {}) => {
  if (!isAuthSender(event, mainWindow, backendUrl)) throw new Error("Not authorized.");
  const current = accountProfiles.active().id;
  const subject = tokenSubject(value.token);
  if (action === "list") return accountProfiles.list();
  if (action === "notice") return accountProfiles.takeNotice();
  if (action === "add") return openAccountAndRelaunch(accountProfiles.addEmpty());
  if (action === "switch") return openAccountAndRelaunch(String(value.id || ""));
  if (action === "route") {
    const owner = subject ? accountProfiles.findBySubject(subject) : "";
    if (!owner || owner === current) return { switching: false };
    accountProfiles.moveCredential(current, owner);
    accountProfiles.setNotice(owner);
    return openAccountAndRelaunch(owner);
  }
  if (action === "confirmed") {
    if (subject) accountProfiles.setOwner(current, { subject, issuer: CLERK_ISSUER_ORIGIN, email: value.email, name: value.name });
    return { ok: true };
  }
  if (action === "other") {
    if (!subject) return { switching: false };
    const linked = value.linked || {};
    if (linked.subject) accountProfiles.setOwner(current, linked);
    const target = accountProfiles.profileFor({ subject, email: value.email, name: value.name });
    accountProfiles.moveCredential(current, target);
    accountProfiles.setNotice(target);
    return openAccountAndRelaunch(target);
  }
  throw new Error("Unknown account action.");
});

ipcMain.handle("miaos-reset-relaunch", async (event) => {
  if (!isMainWindowSender(event)) return false;
  await desktopAuth.clear().catch(() => {});
  desktopLog("clean slate: clearing desktop storage and relaunching");
  const userData = app.getPath("userData");
  for (const file of [RENDERER_STATE_FILENAME, "miaos-browser-state.json", "clerk-native-session.enc"]) {
    try { fs.rmSync(path.join(userData, file), { force: true }); } catch (error) {
      desktopLog(`clean slate: could not remove ${file}: ${error.message}`);
    }
  }
  const storages = [mainWindow && !mainWindow.isDestroyed() ? mainWindow.webContents.session : null];
  try { storages.push(session.fromPartition(ARTIFACT_PARTITION)); } catch (_) { /* no artifact partition yet */ }
  try { storages.push(session.fromPartition(BROWSER_PARTITION)); } catch (_) { /* no browser partition yet */ }
  // Every app's own storage: the partition folders are the only list of them.
  if (appPanes) appPanes.closeAll();
  try {
    const partitions = fs.readdirSync(path.join(userData, "Partitions"));
    const prefix = APP_PARTITION_PREFIX.slice("persist:".length);
    for (const name of partitions) if (name.startsWith(prefix)) storages.push(session.fromPartition(`persist:${name}`));
  } catch (_) { /* no app has run yet */ }
  for (const storage of storages) {
    if (!storage || typeof storage.clearStorageData !== "function") continue;
    try {
      await storage.clearStorageData();
      if (typeof storage.clearCache === "function") await storage.clearCache();
    } catch (error) {
      desktopLog(`clean slate: storage clear failed: ${error.message}`);
    }
  }
  setImmediate(() => {
    app.relaunch();
    app.quit();
  });
  return true;
});

// Settings > General > Default browser. macOS/Windows own the actual
// confirmation UI for this (a system prompt, or the user picking Mia in
// System Settings/Default Apps); Electron can only ask and report back
// what is currently registered. Report the real state honestly rather than
// assuming the ask succeeded — an unsigned dev build, for instance, can
// have this silently fail.
ipcMain.handle("miaos-default-browser-get", (event) => {
  if (!isMainWindowSender(event)) return { http: false, https: false };
  try {
    return { http: app.isDefaultProtocolClient("http"), https: app.isDefaultProtocolClient("https") };
  } catch (error) {
    desktopLog(`default browser status check failed: ${error.message}`);
    return { http: false, https: false };
  }
});

ipcMain.handle("miaos-default-browser-set", (event) => {
  if (!isMainWindowSender(event)) return { http: false, https: false };
  for (const scheme of ["http", "https"]) {
    try {
      app.setAsDefaultProtocolClient(scheme);
    } catch (error) {
      desktopLog(`setAsDefaultProtocolClient(${scheme}) failed: ${error.message}`);
    }
  }
  try {
    return { http: app.isDefaultProtocolClient("http"), https: app.isDefaultProtocolClient("https") };
  } catch (error) {
    desktopLog(`default browser status check failed: ${error.message}`);
    return { http: false, https: false };
  }
});

ipcMain.on("miaos-renderer-ready", (event) => {
  if (!isMainWindowSender(event)) return;
  revealMainWindow();
});

ipcMain.on("miaos-renderer-hydrated", (event) => {
  if (!isMainWindowSender(event)) return;
  desktopLog("renderer hydration received");
  externalLinks.setReady(true);
  repaintDevelopmentUi(mainWindow);
});

ipcMain.on("mia-version", (event) => {
  event.returnValue = isMainWindowSender(event) ? app.getVersion() : null;
});

ipcMain.on("miaos-state-get", (event, key) => {
  if (!isMainWindowSender(event) || !isAllowedRendererStateKey(key)) {
    event.returnValue = null;
    return;
  }
  const value = readRendererState()[String(key)];
  event.returnValue = typeof value === "string" ? value : null;
});

ipcMain.on("miaos-state-set", (event, key, value) => {
  if (!isMainWindowSender(event) || !isAllowedRendererStateKey(key)) return;
  if (value !== null && (typeof value !== "string" || value.length > 500)) return;
  const state = readRendererState();
  if (value === null) delete state[String(key)];
  else state[String(key)] = value;
  writeRendererState(state);
});

function isArtifactToolbarSender(event) {
  return artifactToolbarView
    && !artifactToolbarView.webContents.isDestroyed()
    && event.sender === artifactToolbarView.webContents
    && ipcSenderUrl(event) === pathToFileURL(ARTIFACT_TOOLBAR_ENTRYPOINT).toString();
}

function ipcSenderUrl(event) {
  if (event && event.senderFrame && typeof event.senderFrame.url === "string") return event.senderFrame.url;
  return event && event.sender && typeof event.sender.getURL === "function" ? event.sender.getURL() : "";
}

function isTrustedMainWindowUrl(value, expectedBackendUrl = backendUrl) {
  if (expectedBackendUrl && hasExactOrigin(value, expectedBackendUrl)) return true;
  const fallbackUrl = pathToFileURL(RENDERER_ENTRYPOINT).toString();
  return value === fallbackUrl || value === `${fallbackUrl}?reason=port-busy`;
}

function isMainWindowSenderFor(event, window, expectedBackendUrl = backendUrl) {
  return Boolean(window
    && !window.isDestroyed()
    && event.sender === window.webContents
    && isTrustedMainWindowUrl(ipcSenderUrl(event), expectedBackendUrl));
}

function isMainWindowSender(event) {
  return isMainWindowSenderFor(event, mainWindow);
}

// Which folder an app runs from is decided here from its id; the page never
// names a path.
ipcMain.handle("miaos-app-pane", (event, command = {}) => {
  if (!isMainWindowSender(event) || !appPanes) return { ok: false, error: "Not authorized." };
  try {
    if (command.action === "layout") { appPanes.layout(command.key, command.bounds); return { ok: true }; }
    if (command.action === "close") { appPanes.close(command.key); return { ok: true }; }
    if (command.action === "reload") return { ok: appPanes.reload(command.key) };
    if (command.action !== "open") return { ok: false, error: "Not authorized." };
    if (command.kind === "team") {
      const root = teamAppRoot(path.join(app.getPath("userData"), "team-apps"), command);
      return { ok: true, key: appPanes.open(teamAppIdentity(command.teamId, command.appId), root) };
    }
    if (command.kind === "preview") {
      const root = teamAppRoot(path.join(app.getPath("userData"), "team-app-previews"), command);
      return { ok: true, key: appPanes.open(teamAppPreviewIdentity(command.teamId, command.appId), root) };
    }
    if (command.kind === "local") {
      const { root, source } = localAppRoot(miaosWorkspacePath(), command.id);
      return { ok: true, key: appPanes.open(appIdentity(source), root) };
    }
    return { ok: false, error: "That app could not be found." };
  } catch (_) {
    return { ok: false, error: "That app could not be opened." };
  }
});

// The sign-in page of an MCP app in Connected apps, opened in the person's
// default browser. The backend made the proof with this launch's secret, so
// only an address it got from Hermes's own sign-in opens; any https vendor.
ipcMain.handle("miaos-mcp-app-auth-open", async (event, value) => {
  if (!isMainWindowSender(event)) return { ok: false };
  try {
    if (!value || typeof value !== "object" || Array.isArray(value)
        || Object.keys(value).length !== 2 || typeof value.url !== "string"
        || typeof value.proof !== "string" || value.url.length > 12000
        || !/^[A-Za-z0-9_-]{43}$/.test(value.proof)) return { ok: false };
    const expectedProof = crypto.createHmac("sha256", googleAuthOpenSecret).update(value.url).digest();
    const suppliedProof = Buffer.from(value.proof, "base64url");
    if (suppliedProof.length !== expectedProof.length || !crypto.timingSafeEqual(suppliedProof, expectedProof)) {
      return { ok: false };
    }
    const url = new URL(value.url);
    if (url.protocol !== "https:" || url.username || url.password) return { ok: false };
    await shell.openExternal(url.toString());
    return { ok: true };
  } catch (_) { return { ok: false }; }
});

ipcMain.handle("miaos-google-workspace-auth-open", async (event, value) => {
  if (!isMainWindowSender(event)) return { ok: false };
  try {
    if (!value || typeof value !== "object" || Array.isArray(value)
        || Object.keys(value).length !== 2 || typeof value.url !== "string"
        || typeof value.proof !== "string" || value.url.length > 12000
        || !/^[A-Za-z0-9_-]{43}$/.test(value.proof)) return { ok: false };
    const expectedProof = crypto.createHmac("sha256", googleAuthOpenSecret).update(value.url).digest();
    const suppliedProof = Buffer.from(value.proof, "base64url");
    if (suppliedProof.length !== expectedProof.length || !crypto.timingSafeEqual(suppliedProof, expectedProof)) {
      return { ok: false };
    }
    const url = new URL(value.url);
    const callback = new URL(url.searchParams.get('redirect_uri'));
    if (url.origin !== 'https://accounts.google.com' || url.pathname !== '/o/oauth2/v2/auth'
        || url.username || url.password || url.hash
        || callback.protocol !== 'http:' || callback.hostname !== '127.0.0.1'
        || !callback.port || callback.pathname !== '/callback' || callback.search || callback.hash
        || callback.username || callback.password
        || url.searchParams.get('response_type') !== 'code'
        || url.searchParams.get('code_challenge_method') !== 'S256'
        || !/^[A-Za-z0-9_-]{43}$/.test(url.searchParams.get('code_challenge') || '')
        || !/^[A-Za-z0-9_-]{43}$/.test(url.searchParams.get('state') || '')
        || [...new Set(url.searchParams.keys())].some(key => url.searchParams.getAll(key).length !== 1)) return { ok: false };
    await shell.openExternal(url.toString());
    return { ok: true };
  } catch (_) { return { ok: false }; }
});

ipcMain.handle("miaos-artifact-open", async (event, value) => {
  if (!isMainWindowSender(event)) return { ok: false, error: "Not authorized." };
  let target;
  try {
    const senderUrl = typeof event.sender.getURL === "function" ? event.sender.getURL() : "";
    target = normalizeInAppArtifactTarget(value, senderUrl);
  } catch (error) {
    return { ok: false, error: error.message };
  }
  if (!isNativeArtifactTarget(target)) {
    return { ok: false, error: "Only Mia conversation artifact previews can open here." };
  }
  try {
    await syncArtifactSessionCookies(target);
  } catch (error) {
    desktopLog(`artifact preview session sync failed: ${error.message}`);
    return { ok: false, error: "Artifact preview authentication is unavailable." };
  }
  return navigateArtifact(target);
});

// Chat attachments open in Mia's in-app browser, not a separate pane. The
// browser keeps its own profile. Authorize only this preview's top-level GET
// in memory; never copy the UI's login cookie into that bot-controllable jar.
ipcMain.handle("miaos-browser-attachment-prepare", async (event, value) => {
  if (!isMainWindowSender(event)) return { ok: false, error: "Not authorized." };
  let target;
  try {
    const senderUrl = typeof event.sender.getURL === "function" ? event.sender.getURL() : "";
    target = normalizeInAppArtifactTarget(value, senderUrl);
  } catch (error) {
    return { ok: false, error: error.message };
  }
  if (!isNativeArtifactTarget(target)) {
    return { ok: false, error: "Only Mia conversation attachments can open here." };
  }
  try {
    await nativeBrowser.prepareAttachment(target, mainWindow.webContents.session);
  } catch (error) {
    desktopLog(`attachment browser session sync failed: ${error.message}`);
    return { ok: false, error: "Attachment authentication is unavailable." };
  }
  return { ok: true, url: target };
});

ipcMain.handle("miaos-artifact-action", (event, action) => {
  if (!isArtifactToolbarSender(event) || !artifactView || artifactView.webContents.isDestroyed()) {
    return getArtifactState();
  }
  const history = artifactView.webContents.navigationHistory;
  if (action === "back" && history.canGoBack()) history.goBack();
  if (action === "forward" && history.canGoForward()) history.goForward();
  if (action === "reload") artifactView.webContents.reload();
  if (action === "close") setArtifactPanelVisible(false);
  return getArtifactState();
});

ipcMain.handle("miaos-artifact-state", (event) => {
  if (!isArtifactToolbarSender(event)) return null;
  return getArtifactState();
});

function activateMainWindow() {
  if (startupWindow && !startupWindow.isDestroyed()) {
    if (startupWindow.isMinimized()) startupWindow.restore();
    startupWindow.show();
    startupWindow.focus();
    return;
  }
  if (!mainWindow || mainWindow.isDestroyed()) {
    createWindow();
    loadMiaOS().then(() => startGhostBridge()).catch(error => {
      desktopLog(`window activation failed: ${error.message}`);
    });
    return;
  }
  if (mainWindow.isMinimized()) mainWindow.restore();
  mainWindow.show();
  mainWindow.focus();
}

app.on("second-instance", (_event, argv) => {
  for (const value of argv || []) if (typeof value === "string" && value.startsWith("miamultiplayer:")) receiveAuthCallback(value);
  for (const url of webLinksFromArgv(argv)) externalLinks.receive(url);
  activateMainWindow();
});

// Passkeys stored on this Mac: enable Electron's Touch ID / Secure Enclave
// platform authenticator so WebAuthn prompts surface natively instead of
// failing silently. Credentials live in the app's keychain access group,
// which only exists in signed builds — packaging writes the group into
// Resources/webauthn.json and seals it into the entitlements (see
// scripts/package-mac.cjs). Dev and unsigned builds have no group; passkeys
// there fall back to the phone (hybrid) flow and security keys.
function configurePasskeys() {
  if (process.platform !== "darwin" || typeof app.configureWebAuthn !== "function") return;
  let group = "";
  try {
    group = String(JSON.parse(fs.readFileSync(
      path.join(process.resourcesPath, "webauthn.json"), "utf8",
    )).keychainAccessGroup || "");
  } catch (_) { /* No passkey store in this build. */ }
  if (!group) return;
  try {
    app.configureWebAuthn({ touchID: { keychainAccessGroup: group } });
  } catch (error) {
    desktopLog(`Touch ID passkey setup failed: ${error.message}`);
    return;
  }
  // Electron emits this per session (the app window and each browser
  // partition), not on app; a session without a listener cancels the request.
  const attach = (ses) => ses.on("select-webauthn-account", (_event, details, callback) => {
    const accounts = Array.isArray(details.accounts) ? details.accounts : [];
    if (accounts.length === 1) return callback(accounts[0].credentialId);
    const labels = accounts.slice(0, 3).map((account, index) =>
      account.name || account.displayName || `Passkey ${index + 1}`);
    dialog.showMessageBox(mainWindow, {
      type: "question",
      title: "Choose a passkey",
      message: `Choose a passkey for ${details.relyingPartyId}`,
      buttons: [...labels, "Cancel"],
      cancelId: labels.length,
    }).then(result => {
      const choice = result && result.response;
      callback(choice >= 0 && choice < labels.length ? accounts[choice].credentialId : null);
    }).catch(() => callback(null));
  });
  attach(session.defaultSession);
  app.on("session-created", attach);
}

if (hasSingleInstanceLock) app.whenReady().then(async () => {
  // Ctrl-C on `npm run dev` or a SIGTERM would otherwise end Electron without
  // before-quit, orphaning the detached backend and its Hermes gateway.
  installQuitSignalHandlers({
    onQuit: (signal) => {
      desktopLog(`received ${signal}; quitting`);
      app.quit();
    },
    onForceQuit: forceStopBackendAndExit,
  });
  applyAppBranding();
  nativeAuthProtocolReady = registerAuthProtocol(app);
  configurePasskeys();
  // Google (and other identity providers) refuse OAuth from sessions that
  // look like an embedded framework — "Couldn't sign you in / this browser
  // or app may not be secure". Present the reduced Chrome user agent and
  // client-hint headers real Chrome sends (see browser-identity.cjs).
  app.userAgentFallback = sanitizeUserAgent(app.userAgentFallback, app.getName());
  installClientHints(session.defaultSession);
  createWindow();
  if (app.isPackaged) {
    await showPackagedStartupWindow();
  }
  let runtimeReady = false;
  try {
    await preparePackagedRuntime();
    runtimeReady = true;
  } catch (error) {
    desktopLog(`Packaged runtime preparation failed: ${error.message}`);
    if (mainWindow && !mainWindow.isDestroyed()) {
      await mainWindow.loadFile(RENDERER_ENTRYPOINT);
      if (app.isPackaged) finishPackagedStartupWindow();
    }
  }
  if (!mainWindow || mainWindow.isDestroyed()) return;
  configureAutoUpdates();
  installBrowserMenu();
  // Keep desktop services available if preparation fails. The fallback's
  // Retry action can prepare the runtime again without requiring a restart.
  if (runtimeReady) {
    // Run on each launch, including the first launch after a Mia OTA update.
    // Existing older CLIs are maintained before Hermes can cache their inventory.
    // Missing CLIs retain the explicit first-install consent in onboarding.
    const claudeDependency = await maintainDesktopClaudeCode();
    await loadMiaOS();
    if (app.isPackaged) finishPackagedStartupWindow();
    else revealMainWindow();
    notifyClaudeMaintenanceFailure(claudeDependency).catch(() => {});
  }
  await startGhostBridge();
  if (autoUpdateConfigured) {
    checkForMiaUpdate().catch(() => {});
    autoUpdateCheckTimer = scheduleUpdateChecks({ check: () => checkForMiaUpdate() });
  }
  if (runtimeReady && process.env.MIAOS_ARTIFACT_URL) await navigateArtifact(process.env.MIAOS_ARTIFACT_URL);

  startupComplete = true;
  app.on("activate", () => {
    if (BrowserWindow.getAllWindows().length === 0) activateMainWindow();
  });
});

app.on("before-quit", () => {
  if (isQuitting) return;
  isQuitting = true;
  if (autoUpdateCheckTimer) clearInterval(autoUpdateCheckTimer);
  nativeBrowser?.persist?.();
  browserWorkBroker?.stop().catch(() => {});
  ghostBridge?.stop().catch(error => desktopLog(`Ghost browser bridge stop failed: ${error.message}`));
  googleWorkspaceBroker?.close().catch(error => desktopLog(`Google credential broker stop failed: ${error.message}`));
  stopBackendForQuit();
});

app.on("will-quit", (event) => {
  // Hold the quit until the backend group (backend + Hermes gateway) is gone,
  // then resume it so relaunch and update installs keep their normal path.
  if (backendQuitShutdown.done) return;
  event.preventDefault();
  stopBackendForQuit().finally(() => app.quit());
});

app.on("window-all-closed", () => {
  // Mia owns a local backend and browser bridge, so a closed final window
  // means the desktop session is finished on every platform. Keeping the
  // customary macOS menu-bar process alive would also keep those resources
  // alive invisibly.
  app.quit();
});

module.exports = {
  desktopAuthEnvironment,
  redactLogValue,
  devModeRuntimeProblem,
  developmentHermesBinary,
  completeClaudeAuthCallback,
  createDevelopmentMenu,
  createApplicationMenuTemplate,
  developmentRefreshUi,
  restartManagedBackend,
  findFreePort,
  selectLocalBackendPort,
  waitForLocalPortRelease,
  disposeArtifactPanel,
  activateMainWindow,
  normalizeInAppArtifactTarget,
  normalizeArtifactTarget,
  isNativeArtifactTarget,
  hasExactOrigin,
  isClerkGoogleOAuthUrl,
  harnessAuthRedirectProvider,
  claudeAuthStartContract,
  isHarnessAuthNavigation,
  configureNavigation,
  isTrustedMainWindowUrl,
  isMainWindowSenderFor,
  miaosWorkspacePath,
  venvBinDir,
  venvPythonPath,
  bundledPythonPath,
  runtimeLauncherPath,
  nativeRuntimeBinaryPath,
  discoverClaudeCodeCommand,
  preparePackagedRuntime,
  syncPackagedDirectory,
  configuredUpdateFeedUrl,
  configureAutoUpdates,
  checkForMiaUpdate,
};
