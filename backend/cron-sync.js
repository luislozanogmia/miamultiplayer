'use strict';

// cron-sync.js — Mia bot automations <-> Hermes cron jobs.
//
// Mia bots carry up to ten independent `automations`. This module turns
// each config into a real Hermes cron job via the CLI (never by writing
// jobs.json directly —
// the CLI is the lock-safe, validated path), and reconciles both sides at
// boot so they can't drift.
//
// Mapping (agent automation -> Hermes cron):
//   enabled daily   at 12:30  -> 30 18 * * *   (with the default UTC-6 offset)
//   enabled weekly  Monday 9  -> 0 15 * * 1    (with the default UTC-6 offset)
//   enabled monthly day 15 8  -> 0 14 15 * *
//   enabled schedule            -> Hermes local run (output kept by Hermes)
//   disabled                    -> job paused (config kept, resume on re-enable)
//   agent deleted               -> job removed
//
// Timezone: the Hermes scheduler evaluates cron expressions on the VM's own
// clock, which is UTC. UTC_OFFSET_MIN converts configured local wall-clock minutes to
// UTC minutes; override MIA_AUTOMATION_UTC_OFFSET_MIN if the deployment
// moves timezones. Cron jobs are owned by the bot record via the server-owned
// `hermesCronJobIds` map plus the bot/automation ids in the job name. The
// namespace check remains a defense-in-depth
// boundary before Mia edits, pauses, resumes, or removes a Hermes job.

const { execFile, spawn } = require('child_process');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const db = require('./db');
const { createBotPackageStore } = require('./bot-packages');
const { configuredHermesLaunch, requiredConfiguredExecutable, requiredConfiguredPath } = require('./runtime-paths');
const { buildScheduledBotPrompt, hermesProcessEnv } = require('./inference');
const { scriptsForRun } = require('./automation-script-steps');
const { isPlaceholderModel } = require('./chat-model-selection');
const {
  SAFE_DERIVATIVE_PREVIEW_MIME_TYPES,
  validatedArtifactFile,
} = require('./artifact-policy');

const HERMES_HOME = requiredConfiguredPath('HERMES_HOME', process.env.HERMES_HOME);
const HERMES_BIN = String(process.env.HERMES_BIN || '').trim();
const HERMES_PYTHON = String(process.env.HERMES_PYTHON || '').trim();
// A scheduled run has the same tools as the bot in its chat (one shared list,
// hermes-bot-profile.js botToolsets), plus artifacts and report_step (the
// mia_run_report toolset). Search-only stays search-only.
function scheduledBotToolsets({ searchOnly } = {}) {
  const { botToolsets } = require('./hermes-bot-profile');
  return [...botToolsets(searchOnly === undefined ? {} : { searchOnly }), 'artifacts', 'mia_run_report'];
}
const RUN_REPORT_PLUGIN = 'mia-run-report';
const ASK_BEFORE_DO_PLUGIN = 'mia-ask-before-do';
const PROVIDER_LIMITS_PLUGIN = 'mia-provider-limits';
const ARTIFACT_ROOT = requiredConfiguredPath(
  'MIAOS_AUTOMATION_ARTIFACT_DIR',
  process.env.MIAOS_AUTOMATION_ARTIFACT_DIR
);
const ARTIFACT_MARKER = '.miaos-artifact-scope.json';
// Company bots work in <Mia folder>/companies/<company name>/<bot name>, beside bots/.
const TEAM_ARTIFACT_ROOT = path.resolve(String(process.env.MIAOS_TEAM_ARTIFACT_DIR || '').trim()
  || path.join(path.dirname(ARTIFACT_ROOT), 'companies'));
const ARTIFACT_MANIFEST = '.miaos-artifacts.jsonl';
const ARTIFACT_MANIFEST_MAX_BYTES = 1 * 1024 * 1024;
const CRON_JOBS_FILE = process.env.HERMES_CRON_JOBS_FILE
  ? path.resolve(process.env.HERMES_CRON_JOBS_FILE)
  : path.join(HERMES_HOME, 'cron', 'jobs.json');
const HERMES_CRON_EXECUTIONS_DB = process.env.HERMES_CRON_EXECUTIONS_DB
  || path.join(path.dirname(CRON_JOBS_FILE), 'executions.db');
const HERMES_STATE_DB = process.env.HERMES_STATE_DB || path.join(HERMES_HOME, 'state.db');
const HERMES_AGENT_ROOT = process.env.HERMES_AGENT_ROOT
  ? path.resolve(process.env.HERMES_AGENT_ROOT)
  : path.join(HERMES_HOME, 'hermes-agent');
const { MIAOS_BOT_APPS_HERMES_PROFILE } = require('./hermes-bot-profile');
const APP_CRON_PROFILE = MIAOS_BOT_APPS_HERMES_PROFILE;
const CRON_PROFILES = Object.freeze(['default', APP_CRON_PROFILE]);
const cronHome = (profile = 'default') => profile === 'default' ? HERMES_HOME : path.join(HERMES_HOME, 'profiles', profile);
const cronJobsFile = (profile = 'default') => profile === 'default' ? CRON_JOBS_FILE : path.join(cronHome(profile), 'cron', 'jobs.json');
const cronExecutionsDb = (profile = 'default') => profile === 'default' ? HERMES_CRON_EXECUTIONS_DB : path.join(cronHome(profile), 'cron', 'executions.db');
const cronStateDb = (profile = 'default') => profile === 'default' ? HERMES_STATE_DB : path.join(cronHome(profile), 'state.db');
function cronProcessEnv(profile = 'default') {
  const env = hermesProcessEnv();
  env.HERMES_HOME = HERMES_HOME;
  env.HERMES_STATE_DB = cronStateDb(profile);
  env.HERMES_CRON_JOBS_FILE = cronJobsFile(profile);
  env.HERMES_CRON_EXECUTIONS_DB = cronExecutionsDb(profile);
  return env;
}
function cronPythonEnv(profile = 'default') {
  return { ...cronProcessEnv(profile), HERMES_HOME: cronHome(profile) };
}
const BOT_PACKAGE_ROOT = path.resolve(
  process.env.MIAOS_BOT_PACKAGE_DIR
    || path.join(path.dirname(path.resolve(process.env.DB_PATH || path.join(__dirname, 'mia-os.db'))), 'bots')
);
const BOT_PACKAGE_STORE = createBotPackageStore(BOT_PACKAGE_ROOT);

// The default deployment offset is UTC-6. Override it for other timezones.
const UTC_OFFSET_MIN = parseInt(process.env.MIA_AUTOMATION_UTC_OFFSET_MIN || '360', 10);

// Job names are namespaced so they can never collide with hand-made Hermes
// jobs or with a same-named agent's job: "Mia <agent-id> · <agent name>".
const JOB_PREFIX = 'Mia ';
const MAX_BOT_AUTOMATIONS = 10;
const MAX_AUTOMATION_STEPS = 20;

const WEEKDAY_TO_CRON = {
  sunday: 0,
  monday: 1,
  tuesday: 2,
  wednesday: 3,
  thursday: 4,
  friday: 5,
  saturday: 6,
};

function isValidAutomationTime(value) {
  return typeof value === 'string' && /^(?:[01]\d|2[0-3]):[0-5]\d$/.test(value);
}

function runHermes(args, profile = 'default') {
  return runHermesCommand(['cron', '--accept-hooks', ...args], profile);
}

function runHermesCommand(args, profile = 'default') {
  return new Promise((resolve, reject) => {
    const launch = configuredHermesLaunch(HERMES_BIN);
    execFile(
      launch.command,
      [...launch.prefixArgs, '--profile', profile, ...args],
      { timeout: 90000, maxBuffer: 4 * 1024 * 1024, env: cronProcessEnv(profile) },
      (err, stdout, stderr) => {
        if (err) return reject(new Error(String(stderr || stdout || err.message || '').trim().slice(0, 1000)));
        resolve(String(stdout || ''));
      }
    );
  });
}

const WINDOWS_RESERVED_NAMES = new Set([
  'con', 'prn', 'aux', 'nul',
  ...Array.from({ length: 9 }, (_, i) => `com${i + 1}`),
  ...Array.from({ length: 9 }, (_, i) => `lpt${i + 1}`),
]);
const LEGACY_ARTIFACT_ROOT = String(process.env.MIAOS_LEGACY_AUTOMATION_ARTIFACT_DIR || '').trim()
  ? path.resolve(process.env.MIAOS_LEGACY_AUTOMATION_ARTIFACT_DIR)
  : '';
const artifactWorkspaceCache = new Map();

// A readable, filesystem-safe folder name derived from the bot's name.
function botFolderBaseName(bot) {
  let name = String(bot && bot.name || '').normalize('NFKC')
    .replace(/[^\p{L}\p{N} _-]+/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/^[.\- ]+|[.\- ]+$/g, '')
    .slice(0, 48)
    .trim();
  if (!name) name = 'bot';
  if (WINDOWS_RESERVED_NAMES.has(name.toLowerCase())) name = `${name}-bot`;
  return name;
}

// Returns the marker's bot id, or null when there is no valid marker.
function readArtifactMarker(workspace) {
  const markerPath = path.join(workspace, ARTIFACT_MARKER);
  try {
    const markerStat = fs.lstatSync(markerPath);
    if (markerStat.isSymbolicLink() || !markerStat.isFile()) {
      throw new Error('bot artifact workspace marker must be a real file');
    }
    const stored = JSON.parse(fs.readFileSync(markerPath, 'utf8'));
    return stored && stored.kind === 'miaos-bot-artifact-workspace' ? String(stored.botId || '') : null;
  } catch (error) {
    if (error.code === 'ENOENT' || error instanceof SyntaxError) return null;
    throw error;
  }
}

function isRealDirectory(target) {
  try {
    const stat = fs.lstatSync(target);
    return !stat.isSymbolicLink() && stat.isDirectory();
  } catch (_) {
    return false;
  }
}

// True when anything at all occupies the path, including a symlink whose
// target is gone (existsSync follows links and would call that free).
function pathOccupied(target) {
  try {
    fs.lstatSync(target);
    return true;
  } catch (error) {
    return error.code !== 'ENOENT';
  }
}

// Move a bot's files out of the old hidden bot-artifacts/bot-<hash> folder.
// Symlinks and entries that already exist at the destination are left behind;
// the old folder is removed once nothing but its scope marker remains.
function migrateLegacyArtifacts(botId, workspace) {
  if (!LEGACY_ARTIFACT_ROOT) return;
  const key = crypto.createHash('sha256').update(botId).digest('hex').slice(0, 32);
  const legacy = path.join(LEGACY_ARTIFACT_ROOT, `bot-${key}`);
  if (!isRealDirectory(legacy)) return;
  try {
    if (readArtifactMarker(legacy) !== botId) return;
  } catch (_) {
    return;
  }
  let leftover = 0;
  for (const entry of fs.readdirSync(legacy)) {
    if (entry === ARTIFACT_MARKER) continue;
    const from = path.join(legacy, entry);
    const to = path.join(workspace, entry);
    if (fs.lstatSync(from).isSymbolicLink() || pathOccupied(to)) { leftover += 1; continue; }
    try {
      fs.renameSync(from, to);
    } catch (error) {
      if (error.code !== 'EXDEV') { leftover += 1; continue; }
      try {
        fs.cpSync(from, to, { recursive: true, errorOnExist: true, force: false });
        fs.rmSync(from, { recursive: true, force: true });
      } catch (_) { leftover += 1; }
    }
  }
  if (leftover === 0) fs.rmSync(legacy, { recursive: true, force: true });
}

function findBotWorkspace(botId) {
  for (const entry of fs.readdirSync(ARTIFACT_ROOT)) {
    const candidate = path.join(ARTIFACT_ROOT, entry);
    if (!isRealDirectory(candidate)) continue;
    let owner = null;
    try { owner = readArtifactMarker(candidate); } catch (_) { continue; }
    if (owner === botId) return candidate;
  }
  return '';
}

function createBotWorkspace(bot) {
  const base = botFolderBaseName(bot);
  for (let index = 1; index < 10000; index += 1) {
    const workspace = path.join(ARTIFACT_ROOT, index === 1 ? base : `${base}-${index}`);
    try {
      fs.mkdirSync(workspace, { mode: 0o700 });
    } catch (error) {
      if (error.code === 'EEXIST') continue;
      throw error;
    }
    return workspace;
  }
  throw new Error('no free bot artifact folder name');
}

// Bot files live in <Mia folder>/bots/<bot name>. A folder is bound to its bot
// by the scope marker, so renaming a bot keeps its existing folder (and its
// cron job path), and two bots with the same name get "name" and "name-2".
function artifactWorkspaceForBot(bot) {
  const botId = String(bot && bot.id || '').trim();
  if (!botId) throw new Error('bot id is required for its artifact workspace');
  fs.mkdirSync(ARTIFACT_ROOT, { recursive: true, mode: 0o700 });
  const rootStat = fs.lstatSync(ARTIFACT_ROOT);
  if (rootStat.isSymbolicLink() || !rootStat.isDirectory()) {
    throw new Error('bot artifact root must be a real directory');
  }
  fs.chmodSync(ARTIFACT_ROOT, 0o700);

  let workspace = artifactWorkspaceCache.get(botId);
  if (workspace) {
    const owner = isRealDirectory(workspace) ? readArtifactMarker(workspace) : null;
    if (owner !== botId) workspace = '';
  }
  if (!workspace) workspace = findBotWorkspace(botId);
  if (!workspace) workspace = createBotWorkspace(bot);
  artifactWorkspaceCache.set(botId, workspace);

  const existing = fs.lstatSync(workspace);
  if (existing.isSymbolicLink() || !existing.isDirectory()) {
    throw new Error('bot artifact workspace must be a real directory');
  }
  fs.chmodSync(workspace, 0o700);
  const markerPath = path.join(workspace, ARTIFACT_MARKER);
  const marker = { kind: 'miaos-bot-artifact-workspace', botId };
  try {
    fs.writeFileSync(markerPath, JSON.stringify(marker), { flag: 'wx', mode: 0o600 });
  } catch (error) {
    if (error.code !== 'EEXIST') throw error;
    const markerStat = fs.lstatSync(markerPath);
    if (markerStat.isSymbolicLink() || !markerStat.isFile()) {
      throw new Error('bot artifact workspace marker must be a real file');
    }
    const stored = JSON.parse(fs.readFileSync(markerPath, 'utf8'));
    if (stored.kind !== marker.kind || stored.botId !== botId) {
      throw new Error('bot artifact workspace marker does not match its owner');
    }
  }
  fs.chmodSync(markerPath, 0o600);
  migrateLegacyArtifacts(botId, workspace);
  return workspace;
}

// A folder under root bound to one key by a marker file, named readably and
// found again by its marker after a rename. Creates it on first use.
function markedFolder(root, marker, name) {
  fs.mkdirSync(root, { recursive: true, mode: 0o700 });
  const rootStat = fs.lstatSync(root);
  if (rootStat.isSymbolicLink() || !rootStat.isDirectory()) throw new Error('team folder root must be a real directory');
  const matches = (folder) => {
    try {
      const stat = fs.lstatSync(path.join(folder, ARTIFACT_MARKER));
      if (stat.isSymbolicLink() || !stat.isFile()) return false;
      const stored = JSON.parse(fs.readFileSync(path.join(folder, ARTIFACT_MARKER), 'utf8'));
      return Object.keys(marker).every((key) => stored[key] === marker[key]);
    } catch (_) {
      return false;
    }
  };
  for (const entry of fs.readdirSync(root)) {
    const candidate = path.join(root, entry);
    if (isRealDirectory(candidate) && matches(candidate)) return candidate;
  }
  const base = botFolderBaseName({ name });
  for (let index = 1; index < 10000; index += 1) {
    const folder = path.join(root, index === 1 ? base : `${base}-${index}`);
    try {
      fs.mkdirSync(folder, { mode: 0o700 });
    } catch (error) {
      if (error.code === 'EEXIST') continue;
      throw error;
    }
    fs.writeFileSync(path.join(folder, ARTIFACT_MARKER), JSON.stringify(marker), { flag: 'wx', mode: 0o600 });
    return folder;
  }
  throw new Error('no free team folder name');
}

// Where a company's bot works on this computer: one folder per company, one
// per bot inside it, kept apart from the person's Solo bots. A bot is keyed by its
// team registration, so every approved version uses the same folder.
function teamBotWorkspace(team, bot) {
  const teamId = String(team && team.teamId || '');
  const registrationId = String(bot && bot.registrationId || '');
  if (!/^[a-f0-9]{32}$/.test(teamId) || !/^[A-Za-z0-9_-]{1,120}$/.test(registrationId)) {
    throw new Error('team and bot ids are required for a team bot folder');
  }
  const teamFolder = markedFolder(TEAM_ARTIFACT_ROOT, { kind: 'miaos-team-workspace', teamId }, team.teamName || 'Company');
  return markedFolder(teamFolder, { kind: 'miaos-bot-artifact-workspace', botId: `team-${registrationId}` }, bot.name || 'Bot');
}

// Where a company bot keeps its scripts, notes and temporary files on this
// computer: inside Mia's own data, never in Documents. Its finished files go
// in its company folder (teamBotWorkspace).
function teamBotWorkFolder(team, bot) {
  const teamId = String(team && team.teamId || '');
  const registrationId = String(bot && bot.registrationId || '');
  if (!/^[a-f0-9]{32}$/.test(teamId) || !/^[A-Za-z0-9_-]{1,120}$/.test(registrationId)) {
    throw new Error('team and bot ids are required for a team bot work folder');
  }
  const folder = path.join(path.dirname(BOT_PACKAGE_ROOT), 'company-bot-work', teamId, registrationId);
  fs.mkdirSync(folder, { recursive: true, mode: 0o700 });
  return folder;
}

// Every bot folder in the Mia folder with the working folder it belongs to,
// for the one-time tidy-up (bot-files-tidy.js). Remove with it in 0.3.6.
function listBotFileFolders() {
  const found = [];
  const folders = (root) => { try { return fs.readdirSync(root).map((name) => path.join(root, name)).filter(isRealDirectory); } catch (_) { return []; } };
  for (const folder of folders(ARTIFACT_ROOT)) {
    try {
      const botId = readArtifactMarker(folder);
      const workFolder = botId && BOT_PACKAGE_STORE.findDirectory(botId);
      if (workFolder) found.push({ folder, workFolder });
    } catch (_) { /* not a bot folder Mia can place */ }
  }
  for (const company of folders(TEAM_ARTIFACT_ROOT)) {
    let teamId = '';
    try { teamId = String(JSON.parse(fs.readFileSync(path.join(company, ARTIFACT_MARKER), 'utf8')).teamId || ''); } catch (_) { continue; }
    for (const folder of folders(company)) {
      try {
        const botId = readArtifactMarker(folder) || '';
        if (!botId.startsWith('team-')) continue;
        found.push({ folder, workFolder: teamBotWorkFolder({ teamId }, { registrationId: botId.slice(5) }) });
      } catch (_) { /* not a company bot folder */ }
    }
  }
  return found;
}

function readBotInstructions(bot) {
  return BOT_PACKAGE_STORE.readInstructions(bot);
}

function writeBotInstructions(bot, instructions, options) {
  return BOT_PACKAGE_STORE.writeInstructions(bot, instructions, options);
}

function botPackageDirectoryFor(bot) {
  BOT_PACKAGE_STORE.hydrate(bot);
  const directory = BOT_PACKAGE_STORE.findDirectory(bot && bot.id);
  if (!directory) throw new Error(`bot package is missing for ${bot && bot.id}`);
  return directory;
}

// The step-reporting context Mia stores on the Hermes job. The model never
// sees or supplies it: the report_step tool reads it from the job record, so
// a bot can only report into its own automation and its own folder. `scripts`
// names the steps the tool runs itself and the file each one is pinned to.
function runReportContextFor(automation) {
  const id = cleanAutomationId(automation && automation.id);
  const steps = Array.isArray(automation && automation.steps)
    ? automation.steps.map((step) => String(step || '').trim()).filter(Boolean).length
    : 0;
  if (!id || !steps) return null;
  const scripts = scriptsForRun(automation);
  return { automationId: id, steps: Math.min(steps, MAX_AUTOMATION_STEPS), ...(Object.keys(scripts).length ? { scripts } : {}) };
}

const cronPluginsReady = new Map();

// Installs a bundled plugin into the Hermes home that runs the scheduled jobs
// and enables it there. Once per process; a failure is retried on the next
// sync and never blocks the schedule itself.
// Whether the Hermes home's config.yaml already lists the plugin as enabled,
// so startup only pays for `hermes plugins enable` the first time.
function cronPluginEnabled(plugin, profile = 'default') {
  let text = '';
  try { text = fs.readFileSync(path.join(cronHome(profile), 'config.yaml'), 'utf8'); } catch (_) { return false; }
  const block = /^plugins:\n((?:[ \t]+.*\n?)*)/m.exec(text);
  const enabled = block && /^  enabled:\n((?:    - .*\n?)*)/m.exec(block[1]);
  const disabled = block && /^  disabled:\n((?:    - .*\n?)*)/m.exec(block[1]);
  const listed = (match) => !!match && match[1].split('\n').some((line) => line.replace(/^\s*-\s*/, '').replace(/^["']|["']$/g, '').trim() === plugin);
  return listed(enabled) && !listed(disabled);
}

function ensureCronPlugin(plugin, profile = 'default') {
  const key = `${profile}:${plugin}`;
  if (!cronPluginsReady.has(key)) {
    cronPluginsReady.set(key, (async () => {
      const { provisionBundledPlugin } = require('./hermes-bot-profile');
      provisionBundledPlugin(cronHome(profile), plugin);
      if (!cronPluginEnabled(plugin, profile)) await runHermesCommand(['plugins', 'enable', plugin], profile);
    })().catch(() => {
      cronPluginsReady.delete(key);
      console.error('automation plugin unavailable');
      throw new Error('automation plugin unavailable');
    }));
  }
  return cronPluginsReady.get(plugin);
}

// Scheduled jobs run from the Hermes home, not from a bot's profile, so a
// bot's chat setup is repeated there, once per process: the shell guard on
// the terminal (a search-only bot has no terminal and gets none), the
// instruction-file guard, and the same tools as the bot's chat. Commands are
// allowed the way chat allows them (its approvals are off; Hermes' hardline
// floor still blocks catastrophic ones), so the one gate is ask-before-do:
// when it is on, a blocked action asks in the bot's chat or becomes a "needs
// you" step (ask-before-do.js decide); when it is off, the run just does it.
// A bot's apps profile is also the one its chats run in, so there the chat's
// own approvals stay off as hermes-bot-profile.js writes them: Mia cannot
// answer a Hermes approval prompt, so "manual" withdrew every flagged command.
// In a scheduled run cron_mode decides, the same with either chat setting.
// Google's server is the one in the bot's chat (hermes-bot-profile.js); it
// carries no credential, which the gateway sends over the MCP pipe.
const cronGuardsReady = new Map();
// Run by Hermes' own Python so Hermes writes its own config.yaml.
const CRON_GUARD_SCRIPT = [
  'import json,sys',
  'from hermes_cli.config import load_config, save_config',
  'cfg=load_config() or {}',
  'a=cfg.setdefault("approvals",{})',
  'a["cron_mode"]="approve"',
  'len(sys.argv)>6 and sys.argv[6]=="bot" and a.update({"mode":"off"})',
  'cfg.setdefault("security",{})["protected_instruction_files"]=True',
  'g=sys.argv[1] if len(sys.argv)>1 else ""',
  't=cfg.setdefault("terminal",{})',
  'g and t.update({"shell_init_files":[g],"auto_source_bashrc":False})',
  // Long runs compress at the same point as chat (hermes-bot-profile.js).
  'cfg.setdefault("compression",{}).update({"enabled":True,"threshold_tokens":int(sys.argv[2]),"protect_last_n":20,"min_tail_user_messages":3})',
  // Work cut off by a close waits for the person (interrupted-work.js).
  // Hermes reads this switch from the main home when a chat's session
  // reopens, whichever profile the chat runs in, so the profile line in
  // hermes-bot-profile.js alone did not stop its own resume.
  'cfg.setdefault("desktop",{}).setdefault("auto_continue",{})["enabled"]=False',
  // A bot's chat gets Google's tools shown directly, not behind tool_search.
  'gs=json.loads(sys.argv[3]) if len(sys.argv)>3 and sys.argv[3] else None',
  'm=dict(cfg.get("mcp_servers") or {})',
  'm.update({"google":gs}) if gs else m.pop("google",None)',
  'cfg["mcp_servers"]=m',
  'gs and cfg.setdefault("tools",{}).setdefault("tool_search",{}).update({"enabled":"off"})',
  // The owner's own MCP apps (mcp-apps.js), replaced as a set: an app removed
  // from Connected apps leaves the config too. Only the owner's bots' jobs
  // may use them (restrictHermesJob); every other job lists no_mcp.
  'ap=json.loads(sys.argv[4]) if len(sys.argv)>4 and sys.argv[4] else {}',
  'px=sys.argv[5] if len(sys.argv)>5 and sys.argv[5] else ""',
  'px and [m.pop(k) for k in list(m) if k.startswith(px)]',
  'px and m.update(ap)',
  'cfg["mcp_servers"]=m',
  'save_config(cfg)',
].join('\n');
function ensureCronGuards(profile = 'default') {
  if (!cronGuardsReady.has(profile)) {
    cronGuardsReady.set(profile, (async () => {
      const { cronShellGuard, COMPRESSION_THRESHOLD_TOKENS, googleWorkspaceMcpServer } = require('./hermes-bot-profile');
      const guardPath = cronShellGuard(cronHome(profile)) || '';
      const google = googleWorkspaceMcpServer();
      await new Promise((resolve, reject) => {
        execFile(requiredConfiguredExecutable('HERMES_PYTHON', HERMES_PYTHON), ['-c', CRON_GUARD_SCRIPT, guardPath, String(COMPRESSION_THRESHOLD_TOKENS), google ? JSON.stringify(google) : '',
          '', profile === 'default' ? require('./mcp-apps').SERVER_PREFIX : '',
          require('./hermes-bot-profile').BOT_HERMES_PROFILES.includes(profile) ? 'bot' : ''], {
          timeout: 30000,
          maxBuffer: 1024 * 1024,
          cwd: requiredConfiguredPath('HERMES_AGENT_ROOT', HERMES_AGENT_ROOT, { mustExist: true, directory: true }),
          env: cronPythonEnv(profile),
        }, (err, stdout, stderr) => (err ? reject(new Error(String(stderr || stdout || err.message || '').trim().slice(0, 1000))) : resolve()));
      });
      await ensureCronPlugin(ASK_BEFORE_DO_PLUGIN, profile);
    })().catch((error) => {
      cronGuardsReady.delete(profile);
      throw error;
    }));
  }
  return cronGuardsReady.get(profile);
}

// The owner's MCP apps in scheduled runs. The server-owned approval record is
// checked for each automation; an editable bot document cannot grant itself
// access. An empty or stale approval has no MCP tools.
let scheduledMcpAppsPolicy = null;
function setScheduledMcpAppsPolicy(policy) {
  scheduledMcpAppsPolicy = policy && typeof policy.approvedServers === 'function' && typeof policy.servers === 'function'
    && typeof policy.approvalStatus === 'function' && typeof policy.approvalStatusForJob === 'function'
    && typeof policy.serverPrefix === 'string' && policy.serverPrefix ? policy : null;
}
// The owner's app choice only adds apps. Without one an automation still runs,
// with no connected apps (scheduledJobToolsets lists no_mcp), so one that needs
// none never waits for a review nobody can make.
// After an app is added, removed or signed in to: rewrite the home config's
// apps. Hermes reads them when its gateway next starts (Mia restarts it then).
function refreshScheduledMcpApps() {
  if (!scheduledMcpAppsPolicy) return Promise.resolve(false);
  cronGuardsReady.delete('default');
  return ensureCronGuards('default').then(() => true, (error) => {
    console.error('[cron-sync] could not update the apps for scheduled runs:', String(error && error.message || error).slice(0, 200));
    return false;
  });
}
// Hermes adds every configured MCP server to a job that names none. Every
// job therefore names exactly its approved servers or says no_mcp.
function scheduledJobToolsets(bot, automation) {
  if (!scheduledMcpAppsPolicy) return [...scheduledBotToolsets(), 'no_mcp'];
  const configured = scheduledMcpAppsPolicy.servers();
  const names = scheduledMcpAppsPolicy.approvedServers(bot, automation);
  if (!Array.isArray(names) || names.some((name) => typeof name !== 'string' || !Object.hasOwn(configured, name))) {
    return [...scheduledBotToolsets(), 'no_mcp'];
  }
  return names.length ? [...scheduledBotToolsets(), ...new Set(names)] : [...scheduledBotToolsets(), 'no_mcp'];
}
function cronProfileFor(bot, automation) {
  const prefix = scheduledMcpAppsPolicy && scheduledMcpAppsPolicy.serverPrefix;
  return prefix && scheduledJobToolsets(bot, automation).some((name) => name.startsWith(prefix) || name.startsWith('t_'))
    ? APP_CRON_PROFILE : 'default';
}

// Hermes loads plugins when its gateway starts, so Mia prepares scheduled
// runs before starting it (server.js): a run never starts without the bot's
// guards, ask-before-do or step reports, even on the first automation.
let scheduledPreparationFailed = false;
async function prepareScheduledRuns() {
  try {
    for (const profile of CRON_PROFILES) {
      await ensureCronGuards(profile);
      await ensureCronPlugin(PROVIDER_LIMITS_PLUGIN, profile);
      await ensureCronPlugin(RUN_REPORT_PLUGIN, profile);
    }
    await pauseUnapprovedJobs();
    scheduledPreparationFailed = false;
  } catch (_) {
    scheduledPreparationFailed = true;
    throw new Error('scheduled-run safety preparation failed');
  }
}

async function pauseUnapprovedJobs() {
  const registry = readHermesJobs();
  for (const job of registry.byId.values()) {
    if (jobIsPaused(job)) continue;
    // The owner-app profile is reserved for Mia-managed, approved work.
    // Unknown jobs there must never inherit its connected-app credentials.
    if (job.miaCronProfile === APP_CRON_PROFILE || jobOwnerFromJob(job)) {
      await runHermes(['pause', job.id], job.miaCronProfile);
    }
  }
}

async function restrictHermesJob(jobId, bot, workdir, automation, profile = 'default') {
  const artifactWorkspace = artifactWorkspaceForBot(bot);
  const runReport = runReportContextFor(automation);
  // A job never gets the bot's tools without the bot's guards.
  await ensureCronGuards(profile);
  await ensureCronPlugin(PROVIDER_LIMITS_PLUGIN, profile);
  if (runReport) await ensureCronPlugin(RUN_REPORT_PLUGIN, profile);
  const source = [
    'import json,sys',
    'from cron.jobs import update_job',
    'job=update_job(sys.argv[1], {"enabled_toolsets": json.loads(sys.argv[2]), "workdir": sys.argv[3], "artifact_workspace": sys.argv[4], "mia_run_report": json.loads(sys.argv[5])})',
    'raise SystemExit(0 if job else 2)',
  ].join(';');
  return new Promise((resolve, reject) => {
    execFile(requiredConfiguredExecutable('HERMES_PYTHON', HERMES_PYTHON), ['-c', source, jobId, JSON.stringify(scheduledJobToolsets(bot, automation)), workdir, artifactWorkspace, JSON.stringify(runReport)], {
      timeout: 30000,
      maxBuffer: 1024 * 1024,
      cwd: requiredConfiguredPath('HERMES_AGENT_ROOT', HERMES_AGENT_ROOT, { mustExist: true, directory: true }),
      env: cronPythonEnv(profile),
    }, (err, stdout, stderr) => {
      if (err) return reject(new Error(String(stderr || stdout || err.message || '').trim().slice(0, 1000)));
      resolve();
    });
  });
}

// automation -> cron expression in the scheduler's (UTC) clock, or null when
// the automation is off or malformed enough that it must not be scheduled.
function automationToCronExpr(automation, schedulerUtcOffsetMinutes = 0) {
  if (!automation || automation.enabled !== true || automation.frequency === 'none') return null;
  if (automation.frequency === 'interval') {
    const intervalMinutes = Number(automation.intervalMinutes);
    if (!Number.isInteger(intervalMinutes) || intervalMinutes < 1 || intervalMinutes > 1440) return null;
    if (intervalMinutes > 60 && intervalMinutes % 60 !== 0) return null;
    if (intervalMinutes === 60) return '0 * * * *';
    if (intervalMinutes > 60) {
      const intervalHours = intervalMinutes / 60;
      return intervalHours === 24 ? '0 0 * * *' : `0 */${intervalHours} * * *`;
    }
    return `*/${intervalMinutes} * * * *`;
  }
  const time = automation.time === undefined || automation.time === '' ? '09:00' : automation.time;
  if (!isValidAutomationTime(time)) return null;
  const [hh, mm] = time.split(':').map((n) => Number(n));
  const localMinutes = hh * 60 + mm;
  const offset = Number.isInteger(automation.utcOffsetMinutes) ? automation.utcOffsetMinutes - schedulerUtcOffsetMinutes : UTC_OFFSET_MIN;
  const dayShift = Math.floor((localMinutes + offset) / 1440);
  const utcMinutes = (((localMinutes + offset) % 1440) + 1440) % 1440;
  const hour = Math.floor(utcMinutes / 60);
  const minute = utcMinutes % 60;
  const day = String(automation.day || '').trim();
  switch (automation.frequency) {
    case 'daily':
      if (automation.weekdaysOnly) return `${minute} ${hour} * * ${[1,2,3,4,5].map(day => (day + dayShift + 7) % 7).join(',')}`;
      return `${minute} ${hour} * * *`;
    case 'weekly': {
      const cronDay = WEEKDAY_TO_CRON[day.toLowerCase()];
      if (cronDay === undefined) return null;
      return `${minute} ${hour} * * ${automation.utcOffsetMinutes === undefined ? cronDay : (cronDay + dayShift + 7) % 7}`;
    }
    case 'monthly': {
      const dom = parseInt(day, 10);
      if (!Number.isFinite(dom) || dom < 1 || dom > 31) return null;
      return `${minute} ${hour} ${dom} * *`;
    }
    default:
      return null;
  }
}

function cleanAutomationId(value) {
  return String(value || '').trim().replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 80);
}

function botAutomations(bot) {
  if (!bot || typeof bot !== 'object') return [];
  const source = Array.isArray(bot.automations)
    ? bot.automations
    : (bot.automation && typeof bot.automation === 'object' ? [bot.automation] : []);
  const used = new Set();
  return source.slice(0, MAX_BOT_AUTOMATIONS).map((value, index) => {
    const automation = value && typeof value === 'object' && !Array.isArray(value) ? { ...value } : {};
    let id = cleanAutomationId(automation.id) || `automation-${index + 1}`;
    while (used.has(id)) id = `${id}-${index + 1}`;
    used.add(id);
    automation.id = id;
    automation.name = String(automation.name || (index === 0 ? bot.name : '') || `Automation ${index + 1}`).trim().slice(0, 80);
    return automation;
  });
}

function migrateBotAutomations(bot) {
  if (!bot || typeof bot !== 'object') return bot;
  const automations = botAutomations(bot);
  bot.automations = automations;
  const jobIds = bot.hermesCronJobIds && typeof bot.hermesCronJobIds === 'object' && !Array.isArray(bot.hermesCronJobIds)
    ? { ...bot.hermesCronJobIds } : {};
  const deliveries = bot.hermesCronDeliveries && typeof bot.hermesCronDeliveries === 'object' && !Array.isArray(bot.hermesCronDeliveries)
    ? { ...bot.hermesCronDeliveries } : {};
  if (automations[0] && bot.hermesCronJobId && !jobIds[automations[0].id]) {
    jobIds[automations[0].id] = bot.hermesCronJobId;
  }
  if (automations[0] && bot.hermesCronLastDeliveredSessionId && !deliveries[automations[0].id]) {
    deliveries[automations[0].id] = {
      sessionId: bot.hermesCronLastDeliveredSessionId,
      deliveredAt: bot.hermesCronLastDeliveredAt || null,
    };
  }
  bot.hermesCronJobIds = jobIds;
  bot.hermesCronDeliveries = deliveries;
  delete bot.automation;
  delete bot.hermesCronJobId;
  delete bot.hermesCronLastDeliveredSessionId;
  delete bot.hermesCronLastDeliveredAt;
  return bot;
}

function mergeBotCronSyncState(current, synchronized, started) {
  if (!current) return null;
  const automationIds = new Set((current.automations || []).map((automation) => String(automation.id || '')));
  const filteredMap = (value) => Object.fromEntries(
    Object.entries(value || {}).filter(([automationId]) => automationIds.has(automationId))
  );
  const schedulingSnapshot = (bot) => JSON.stringify({
    status: bot && bot.status,
    name: bot && bot.name,
    model: bot && bot.model,
    modelProvider: bot && bot.modelProvider,
    instructionsRevision: bot && bot.instructionsRevision,
    automations: bot && bot.automations,
  });
  const operationStillCurrent = schedulingSnapshot(current) === schedulingSnapshot(started)
    && JSON.stringify(filteredMap(current.hermesCronJobIds)) === JSON.stringify(filteredMap(started.hermesCronJobIds));
  return {
    ...current,
    hermesCronJobIds: operationStillCurrent
      ? filteredMap(synchronized.hermesCronJobIds)
      : filteredMap(current.hermesCronJobIds),
    // Delivery checkpoints can advance while a scheduler subprocess is in
    // flight. They are never outputs of synchronization, so preserve current.
    hermesCronDeliveries: filteredMap(current.hermesCronDeliveries),
  };
}

function automationOwnerKey(botId, automationId) {
  return `${String(botId || '')}/${String(automationId || '')}`;
}

function jobNameFor(bot, automation) {
  return `${JOB_PREFIX}${automationOwnerKey(bot.id, automation.id)} · ${String(bot.name || '').trim() || 'bot'} · ${String(automation.name || '').trim() || 'automation'}`;
}

function jobOwnerFromJob(job) {
  const name = String((job && job.name) || '');
  if (!name.startsWith(JOB_PREFIX)) return null;
  const rest = name.slice(JOB_PREFIX.length);
  const separator = rest.indexOf(' · ');
  if (separator <= 0) return null;
  const owner = rest.slice(0, separator).trim();
  if (!owner) return null;
  const slash = owner.indexOf('/');
  return slash > 0
    ? { botId: owner.slice(0, slash), automationId: owner.slice(slash + 1), legacy: false }
    : { botId: owner, automationId: null, legacy: true };
}

function botIdFromJob(job) {
  const owner = jobOwnerFromJob(job);
  return owner && owner.botId;
}

function jobOwnedByBot(job, bot) {
  const owner = jobOwnerFromJob(job);
  return !!owner && owner.botId === String((bot && bot.id) || '');
}

function jobOwnedByAutomation(job, bot, automation, allowLegacy = false) {
  const owner = jobOwnerFromJob(job);
  return !!owner && owner.botId === String((bot && bot.id) || '')
    && (owner.automationId === String((automation && automation.id) || '') || (allowLegacy && owner.legacy));
}

// A schedule is never allowed to infer work from the bot brief. Bot identity
// and scheduled tasks are separate product concepts; a missing explicit task
// therefore makes the automation unrunnable until its prompt is supplied.
function jobPromptFor(bot, automation, options = {}) {
  return buildScheduledBotPrompt(bot, automation, options);
}

const NO_MODEL_MESSAGE = 'This automation has no valid connected model to run on. Connect a model in Mia.';

// An automation can pick its own model; otherwise it runs on the bot's, as
// botModelSelection resolved it for the caller (botModel, null when nothing is
// connected). The store's "default" placeholder is never sent to a provider.
function jobModelFor(bot, automation, botModel) {
  const own = automation && String(automation.model || '').trim() && String(automation.modelProvider || '').trim();
  const source = own ? automation
    : botModel !== undefined ? botModel && { model: botModel.model, modelProvider: botModel.provider } : bot;
  const model = String(source && source.model || '').trim();
  const provider = String(source && source.modelProvider || '').trim();
  if (isPlaceholderModel(model)) throw new Error(NO_MODEL_MESSAGE);
  // Some provider model ids use a single slash-delimited namespace.
  // Hermes' Claude subscription plugin publishes extended-context models
  // with the literal `[1m]` suffix. Keep the existing bounded namespace
  // grammar and allow only that documented bracketed suffix.
  if (!/^[a-z0-9][a-z0-9._-]*(?:\/[a-z0-9][a-z0-9._-]*)?(?:\[1m\])?$/i.test(model) || model.length > 128) {
    throw new Error(NO_MODEL_MESSAGE);
  }
  if (!/^[a-z0-9][a-z0-9_-]{0,63}$/i.test(provider)) {
    throw new Error('scheduled bot requires a valid connected model provider');
  }
  return { model, provider };
}

function jobIsPaused(job) {
  return !!(job && (job.enabled === false || job.state === 'paused'));
}

function hermesTimestampMs(value) {
  const numeric = Number(value);
  if (Number.isFinite(numeric) && String(value).trim() !== '') {
    return numeric * (numeric < 10_000_000_000 ? 1000 : 1);
  }
  return Date.parse(String(value));
}

function jobNeedsEdit(job, expr, prompt, deliver, name, workdir, artifactWorkspace, model, provider, runReport = null, toolsets = scheduledBotToolsets()) {
  if (!job) return true;
  const sched = (job.schedule && job.schedule.expr) || job.schedule_display || '';
  return (
    job.name !== name ||
    sched !== expr ||
    String(job.prompt || '') !== prompt ||
    String(job.deliver || '') !== deliver ||
    String(job.model || '') !== model ||
    String(job.provider || '') !== provider ||
    JSON.stringify(job.enabled_toolsets || []) !== JSON.stringify(toolsets) ||
    String(job.workdir || '') !== workdir ||
    String(job.artifact_workspace || '') !== artifactWorkspace ||
    JSON.stringify(job.mia_run_report || null) !== JSON.stringify(runReport)
  );
}

function readHermesJobs() {
  const byId = new Map();
  const byName = new Map();
  const byBotId = new Map();
  const byOwnerKey = new Map();
  for (const profile of CRON_PROFILES) {
    let list;
    try {
      const raw = JSON.parse(fs.readFileSync(cronJobsFile(profile), 'utf8'));
      list = Array.isArray(raw) ? raw : raw && Array.isArray(raw.jobs) ? raw.jobs : null;
      if (!list) throw new Error('Hermes jobs registry has an invalid shape');
    } catch (err) {
      if (err && err.code === 'ENOENT') continue;
      throw new Error(`could not read hermes jobs file: ${err.message}`);
    }
    for (const stored of list) {
      const job = { ...stored, miaCronProfile: profile };
      if (!job || !job.id) continue;
      if (byId.has(job.id)) throw new Error(`duplicate scheduler job id across profiles: ${job.id}`);
      byId.set(job.id, job);
      if (job.name) byName.set(job.name, job);
      const owner = jobOwnerFromJob(job);
      if (owner) {
        const jobs = byBotId.get(owner.botId) || [];
        jobs.push(job);
        byBotId.set(owner.botId, jobs);
        if (!owner.legacy) {
          const key = automationOwnerKey(owner.botId, owner.automationId);
          const ownerJobs = byOwnerKey.get(key) || [];
          ownerJobs.push(job);
          byOwnerKey.set(key, ownerJobs);
        }
      }
    }
  }
  return { byId, byName, byBotId, byOwnerKey };
}

function hasActiveMiaJobs() {
  const registry = readHermesJobs();
  return [...registry.byId.values()].some(job => jobOwnerFromJob(job) && !jobIsPaused(job));
}

function resolveOwnedAutomationJob(bot, automation, registry, existingJob, allowLegacy, targetProfile = cronProfileFor(bot, automation)) {
  const key = automationOwnerKey(bot.id, automation.id);
  const ownedJobs = (registry.byOwnerKey.get(key) || []).slice();
  if (ownedJobs.length > 2 || new Set(ownedJobs.map((item) => item.miaCronProfile)).size !== ownedJobs.length) {
    throw new Error(`multiple scheduler jobs already belong to automation ${key}`);
  }
  let job = null;
  const atTarget = ownedJobs.find((item) => item.miaCronProfile === targetProfile);
  if (atTarget) job = atTarget;
  if (!job && existingJob && jobOwnedByAutomation(existingJob, bot, automation, allowLegacy)) job = existingJob;
  const stampedId = bot.hermesCronJobIds && bot.hermesCronJobIds[automation.id];
  if (!job && stampedId) {
    const stamped = registry.byId.get(stampedId) || null;
    if (jobOwnedByAutomation(stamped, bot, automation, allowLegacy)) job = stamped;
    else delete bot.hermesCronJobIds[automation.id];
  }
  if (!job && ownedJobs.length === 1) job = ownedJobs[0];
  if (!job && allowLegacy) {
    const legacy = (registry.byBotId.get(String(bot.id)) || []).filter((candidate) => {
      const owner = jobOwnerFromJob(candidate);
      return owner && owner.legacy;
    });
    if (legacy.length > 1) throw new Error(`multiple legacy scheduler jobs already belong to bot ${bot.id}`);
    if (legacy.length === 1) job = legacy[0];
  }
  if (job) bot.hermesCronJobIds[automation.id] = job.id;
  return job;
}

// Run an automation that is already on, once, now. Hermes's own run command
// also switches a paused job on, so a paused automation is refused rather
// than silently re-enabled. -> { status: 'started'|'off'|'missing', jobId }
async function runBotAutomationNow(bot, automationId, { wakeServer, globalInstructions } = {}) {
  const automation = botAutomations(bot).find((item) => item.id === automationId);
  if (!automation) return { status: 'missing' };
  if (automation.enabled !== true) return { status: 'off' };
  // The lookup stamps job ids onto the bot it is given; keep the caller's copy unchanged.
  const lookup = migrateBotAutomations(JSON.parse(JSON.stringify(bot)));
  const job = resolveOwnedAutomationJob(lookup, automation, readHermesJobs(), null, false);
  if (!job) return { status: 'missing' };
  if (jobIsPaused(job)) return { status: 'off' };
  if (wakeServer) {
    // A schedule may still be reconciling after a grant change. Never wake
    // the old job, even when its owner and schedule identifier still match.
    const expected = [...scheduledBotToolsets(), wakeServer];
    if (scheduledPreparationFailed || job.prompt !== jobPromptFor(bot, automation, { globalInstructions }) ||
        !wakeServer.startsWith('t_') || job.miaCronProfile !== APP_CRON_PROFILE ||
        JSON.stringify(job.enabled_toolsets) !== JSON.stringify(expected) ||
        JSON.stringify(scheduledJobToolsets(bot, automation)) !== JSON.stringify(expected)) {
      return { status: 'off' };
    }
  }
  await startHermesRun(job.id, job.miaCronProfile);
  return { status: 'started', jobId: job.id };
}

// `hermes cron run` runs the whole job before it exits, and a run can take
// minutes. Waiting on it made Run now time out after 90 seconds, report
// "Could not start" and kill the run halfway. The run now goes on in its own
// process; Mia only waits long enough to see that it did not fail at once.
const RUN_START_GRACE_MS = 2500;
function startHermesRun(jobId, profile = 'default') {
  return new Promise((resolve, reject) => {
    const launch = configuredHermesLaunch(HERMES_BIN);
    let child;
    try {
      child = spawn(launch.command, [...launch.prefixArgs, '--profile', profile, 'cron', '--accept-hooks', 'run', jobId],
        { detached: true, stdio: 'ignore', env: cronProcessEnv(profile) });
    } catch (error) {
      return reject(error);
    }
    let settled = false;
    const finish = (error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      child.unref();
      if (error) reject(error); else resolve();
    };
    const timer = setTimeout(() => finish(null), RUN_START_GRACE_MS);
    child.once('error', (error) => finish(error));
    child.once('exit', (code, signal) => finish(code === 0 ? null : new Error(`hermes cron run exited (${signal || code})`)));
  });
}

// Stop a run that is going now. Mia writes a stop request named after the
// run's execution id; the run-report plugin, loaded into every scheduled
// run, sees it within a second and interrupts that run only. The automation
// itself stays on; its next scheduled runs happen as usual.
// -> { status: 'stopping'|'not_running'|'missing', executionId }
const cronStopDir = (profile = 'default') => path.join(path.dirname(cronExecutionsDb(profile)), 'mia-stop');
const CRON_STOP_MAX_AGE_MS = 24 * 60 * 60 * 1000;
function stopBotAutomationRun(conn, bot, automationId) {
  const automation = botAutomations(bot).find((item) => item.id === automationId);
  if (!automation) return { status: 'missing' };
  const run = listActiveBotCronRuns(conn, { includePaused: true }).find((item) => item.bot && item.bot.id === bot.id && item.automationId === automationId);
  if (!run || !/^[A-Za-z0-9_-]{1,80}$/.test(String(run.sessionId || ''))) return { status: 'not_running' };
  const stopDir = cronStopDir(run.profile);
  fs.mkdirSync(stopDir, { recursive: true, mode: 0o700 });
  // Old requests are cleared so the folder never grows.
  for (const name of fs.readdirSync(stopDir)) {
    try {
      const file = path.join(stopDir, name);
      if (Date.now() - fs.lstatSync(file).mtimeMs > CRON_STOP_MAX_AGE_MS) fs.rmSync(file, { force: true });
    } catch (_) { /* gone already */ }
  }
  const file = path.join(stopDir, run.sessionId);
  if (!fs.existsSync(file)) fs.writeFileSync(file, '', { mode: 0o600, flag: 'wx' });
  return { status: 'stopping', executionId: run.sessionId };
}

function schedulerUtcOffsetMinutes() {
  return new Promise((resolve, reject) => {
    const source = 'import sys; sys.path.insert(0, sys.argv[1]); from hermes_time import now; print(int(-now().utcoffset().total_seconds() / 60))';
    execFile(requiredConfiguredExecutable('HERMES_PYTHON', HERMES_PYTHON), ['-c', source, HERMES_AGENT_ROOT],
      {timeout:10000, env:hermesProcessEnv()}, (error, stdout) => {
        const text = String(stdout || '').trim();
        const offset = Number(text);
        if(error || !text || !Number.isInteger(offset) || offset < -840 || offset > 720) return reject(new Error('Could not determine the scheduler time zone.'));
        resolve(offset);
      });
  });
}

async function syncOneBotAutomation(bot, automation, registry, allowLegacy, existingJob, options = {}) {
  const targetProfile = cronProfileFor(bot, automation);
  const prompt = jobPromptFor(bot, automation, options);
  const schedulerOffset = prompt && automation.enabled && Number.isInteger(automation.utcOffsetMinutes) ? await schedulerUtcOffsetMinutes() : 0;
  const expr = prompt ? automationToCronExpr(automation, schedulerOffset) : null;
  const name = jobNameFor(bot, automation);
  // Mia owns the conversation event store; external delivery targets are
  // intentionally not selected here. The native event sink will consume
  // scheduled output in a later slice, while Hermes keeps local run output.
  const deliver = 'local';
  let job = resolveOwnedAutomationJob(bot, automation, registry, existingJob, allowLegacy, targetProfile);
  if (job && !job.miaCronProfile) job = { ...job, miaCronProfile: 'default' };
  const priorJobs = (registry.byOwnerKey.get(automationOwnerKey(bot.id, automation.id)) || [])
    .filter((item) => item.miaCronProfile !== targetProfile);
  if (priorJobs.length > 1) throw new Error('multiple old automation jobs need migration');
  const priorJob = priorJobs[0] || (job && job.miaCronProfile !== targetProfile ? job : null);
  if (priorJob && !jobIsPaused(priorJob)) {
    await runHermes(['pause', priorJob.id], priorJob.miaCronProfile);
    const paused = readHermesJobs().byId.get(priorJob.id);
    if (!paused || !jobIsPaused(paused)) throw new Error('old automation job was not paused for migration');
  }
  if (job && job.miaCronProfile !== targetProfile) job = null;

  if (!expr) {
    // Automation off or malformed: nothing should fire. Pause rather than
    // remove — re-enabling later resumes the same job.
    if (job && !jobIsPaused(job)) await runHermes(['pause', job.id], job.miaCronProfile);
    return;
  }

  // If startup could not install the guards and plugins, an automation must
  // never be created, edited or resumed in the still-running gateway.
  if (scheduledPreparationFailed) throw new Error('scheduled-run safety preparation failed');

  let workdir;
  try {
    workdir = botPackageDirectoryFor(bot);
  } catch (error) {
    // Hermes deliberately falls back to a context-free run when a configured
    // workdir disappears. Mia bots must fail closed instead: pause only the
    // already ownership-verified job and let reconciliation retry later.
    if (job && !jobIsPaused(job)) await runHermes(['pause', job.id], job.miaCronProfile);
    throw error;
  }
  const artifactWorkspace = artifactWorkspaceForBot(bot);

  let jobModel;
  try {
    jobModel = jobModelFor(bot, automation, options.botModel);
  } catch (error) {
    // A job left running would keep sending its old model; pause it until a
    // connected model is there, the way a missing workdir does.
    if (job && !jobIsPaused(job)) await runHermes(['pause', job.id], job.miaCronProfile);
    throw error;
  }
  const { model, provider } = jobModel;

  if (job) {
    if (jobNeedsEdit(job, expr, prompt, deliver, name, workdir, artifactWorkspace, model, provider, runReportContextFor(automation), scheduledJobToolsets(bot, automation))) {
      if (!jobIsPaused(job)) await runHermes(['pause', job.id], targetProfile);
      await runHermes([
        'edit',
        job.id,
        '--schedule',
        expr,
        '--prompt',
        prompt,
        '--deliver',
        deliver,
        '--name',
        name,
        '--workdir',
        workdir,
        '--model',
        model,
        '--provider',
        provider,
      ], targetProfile);
      await restrictHermesJob(job.id, bot, workdir, automation, targetProfile);
      await runHermes(['resume', job.id], targetProfile);
    } else if (jobIsPaused(job)) {
      // Editing a paused job does not activate it. Resume independently so a
      // changed schedule cannot remain paused after the user re-enables it.
      await runHermes(['resume', job.id], targetProfile);
    }
    if (priorJob) await runHermes(['remove', priorJob.id], priorJob.miaCronProfile);
    return;
  }

  const out = await runHermes([
    'create', expr, prompt,
    '--paused',
    '--name', name,
    '--deliver', deliver,
    '--workdir', workdir,
    '--model', model,
    '--provider', provider,
  ], targetProfile);
  const m = String(out).match(/Created job:\s*([\w-]+)/i);
  if (!m) throw new Error('Hermes did not return the paused automation job id');
  bot.hermesCronJobIds[automation.id] = m[1];
  await restrictHermesJob(m[1], bot, workdir, automation, targetProfile);
  await runHermes(['resume', m[1]], targetProfile);
  if (priorJob) await runHermes(['remove', priorJob.id], priorJob.miaCronProfile);
}

// Bring every stored automation in line with its independent scheduler job.
// The exported singular name is retained for callers while the persisted
// contract is now a collection.
async function syncBotAutomation(bot, existingJob, existingRegistry, options = {}) {
  migrateBotAutomations(bot);
  const registry = existingRegistry || readHermesJobs();
  const automations = bot.automations;
  for (let index = 0; index < automations.length; index++) {
    await syncOneBotAutomation(bot, automations[index], registry, index === 0, index === 0 ? existingJob : null, options);
  }
  const liveIds = new Set(automations.map((automation) => automation.id));
  for (const job of registry.byBotId.get(String(bot.id)) || []) {
    const owner = jobOwnerFromJob(job);
    if (!owner || owner.legacy || liveIds.has(owner.automationId)) continue;
    await runHermes(['remove', job.id], job.miaCronProfile);
  }
  for (const automationId of Object.keys(bot.hermesCronJobIds)) {
    if (!liveIds.has(automationId)) delete bot.hermesCronJobIds[automationId];
  }
  for (const automationId of Object.keys(bot.hermesCronDeliveries)) {
    if (!liveIds.has(automationId)) delete bot.hermesCronDeliveries[automationId];
  }
  return bot;
}

async function pauseBotCron(bot, _existingJob, existingRegistry) {
  migrateBotAutomations(bot);
  const registry = existingRegistry || readHermesJobs();
  for (const job of registry.byBotId.get(String(bot.id)) || []) {
    if (!jobIsPaused(job)) await runHermes(['pause', job.id], job.miaCronProfile);
  }
  return bot;
}

async function removeBotCron(bot, _existingJob, existingRegistry) {
  migrateBotAutomations(bot);
  const registry = existingRegistry || readHermesJobs();
  for (const job of registry.byBotId.get(String(bot.id)) || []) {
    try {
      await runHermes(['remove', job.id], job.miaCronProfile);
    } catch (err) {
      console.error('cron-sync: remove failed for', bot.id, err.message);
    }
  }
  bot.hermesCronJobIds = {};
  bot.hermesCronDeliveries = {};
  return bot;
}

// Boot-time reconcile: make jobs.json match the agents table, and vice versa.
// - agents with automation on  -> job exists, correct, and active
// - agents with automation off -> job paused
// - namespaced jobs whose agent no longer exists -> paused (never removed:
//   an out-of-band DB edit shouldn't destroy a job; the API delete path is
//   the sanctioned remover)
async function reconcileBotCrons(conn, options = {}) {
  const registry = readHermesJobs();
  const { byName } = registry;
  const agents = db.loadAll(conn, 'bots') || [];
  const seenBotIds = new Set();
  let created = 0;
  let edited = 0;
  let paused = 0;
  let resumed = 0;
  let errors = 0;

  for (const agent of agents) {
    seenBotIds.add(agent.id);
    try {
      migrateBotAutomations(agent);
      const globalInstructions = typeof options.globalInstructionsForBot === 'function'
        ? options.globalInstructionsForBot(agent)
        : '';
      const botModel = typeof options.botModelFor === 'function' ? await options.botModelFor(agent) : undefined;
      await syncBotAutomation(agent, null, registry, { globalInstructions, botModel });
      db.saveOne(conn, 'bots', agent.id, agent);
    } catch (err) {
      errors++;
      console.error('cron-sync: reconcile failed for bot', agent.id, err.message);
    }
  }

  // Non-destructive sweep: pause namespaced jobs whose agent row is gone.
  for (const [name, job] of byName) {
    if (!name || !name.startsWith(JOB_PREFIX)) continue;
    const owner = jobOwnerFromJob(job);
    if (!owner || seenBotIds.has(owner.botId)) continue;
    if (!jobIsPaused(job)) {
      try {
        await runHermes(['pause', job.id], job.miaCronProfile);
        paused++;
      } catch (err) {
        errors++;
        console.error('cron-sync: sweep pause failed for', name, err.message);
      }
    }
  }

  console.log(
    `cron-sync: reconcile done — created=${created} edited=${edited} paused=${paused} resumed=${resumed} errors=${errors}`
  );
  return { created, edited, paused, resumed, errors };
}

function listSessionArtifacts(bot, jobId, sessionId) {
  const workspace = artifactWorkspaceForBot(bot);
  const manifestPath = path.join(workspace, ARTIFACT_MANIFEST);
  let manifestStat;
  try {
    manifestStat = fs.lstatSync(manifestPath);
  } catch (error) {
    if (error.code === 'ENOENT') return [];
    throw error;
  }
  if (manifestStat.isSymbolicLink() || !manifestStat.isFile()) {
    throw new Error('bot artifact manifest must be a real file');
  }
  if (manifestStat.size > ARTIFACT_MANIFEST_MAX_BYTES) return [];
  const found = new Map();
  const rejectedNames = new Set();
  for (const line of fs.readFileSync(manifestPath, 'utf8').split('\n')) {
    if (!line.trim()) continue;
    let record;
    try {
      record = JSON.parse(line);
    } catch (_) {
      continue;
    }
    if (!record || typeof record !== 'object' || Array.isArray(record)) continue;
    if (record.jobId !== jobId || record.sessionId !== sessionId) continue;
    const filename = typeof record.filename === 'string' ? record.filename : '';
    if (found.has(filename) || rejectedNames.has(filename)) {
      found.delete(filename);
      rejectedNames.add(filename);
      continue;
    }
    const artifact = validatedArtifactFile({ workspace, descriptor: record });
    if (!artifact) {
      if (filename) rejectedNames.add(filename);
      continue;
    }
    if (record.preview !== undefined) {
      const preview = validatedArtifactFile({ workspace, descriptor: record.preview, preview: true });
      if (!preview || !SAFE_DERIVATIVE_PREVIEW_MIME_TYPES.has(preview.mimeType)) {
        rejectedNames.add(filename);
        continue;
      }
      artifact.preview = preview;
    }
    found.set(filename, artifact);
  }
  return [...found.values()];
}

// Interactive bot turns use the same isolated workspace and descriptor
// contract as cron delivery. Invalid or out-of-scope model descriptors are
// ignored; no path supplied by Hermes is ever trusted over the derived bot
// workspace path.
function validateBotArtifacts(bot, artifacts) {
  if (!Array.isArray(artifacts) || artifacts.length === 0) return [];
  const workspace = artifactWorkspaceForBot(bot);
  const found = new Map();
  const rejectedNames = new Set();
  for (const descriptor of artifacts) {
    const filename = descriptor && typeof descriptor.filename === 'string' ? descriptor.filename : '';
    if (!filename || found.has(filename) || rejectedNames.has(filename)) {
      if (filename) {
        found.delete(filename);
        rejectedNames.add(filename);
      }
      continue;
    }
    const artifact = validatedArtifactFile({ workspace, descriptor });
    if (!artifact) {
      rejectedNames.add(filename);
      continue;
    }
    if (descriptor.preview !== undefined) {
      const preview = validatedArtifactFile({ workspace, descriptor: descriptor.preview, preview: true });
      if (!preview || !SAFE_DERIVATIVE_PREVIEW_MIME_TYPES.has(preview.mimeType)) {
        rejectedNames.add(filename);
        continue;
      }
      artifact.preview = preview;
    }
    found.set(filename, artifact);
  }
  return [...found.values()];
}

const { cronFailureMessage, failureMatchesTranscript } = require('./cron-failure-message');

function hasSqliteTable(database, table) {
  return Boolean(database && database.prepare(
    "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?"
  ).get(table));
}

function profileForJobId(registry, jobId) {
  const job = registry.byId.get(jobId);
  return job && job.miaCronProfile || 'default';
}

function withCronStatements(fileFor, tables, sql, action) {
  const Database = require('better-sqlite3');
  const databases = [];
  const statements = new Map();
  const forProfile = (profile) => {
    if (!statements.has(profile)) {
      const file = fileFor(profile);
      if (!fs.existsSync(file)) statements.set(profile, null);
      else {
        const database = new Database(file, { readonly: true, fileMustExist: true });
        databases.push(database);
        statements.set(profile, tables.every((table) => hasSqliteTable(database, table)) ? database.prepare(sql) : null);
      }
    }
    return statements.get(profile);
  };
  try { return action(forProfile); }
  finally { for (const database of databases) database.close(); }
}

// Return the newest terminal Hermes cron result for each bot when Mia has
// not yet persisted that exact run. Successful runs come from the transcript
// store; failed runs come from the execution ledger so provider/configuration
// failures are visible instead of disappearing silently.
function listUndeliveredBotCronResults(conn) {
  const registry = readHermesJobs();
  return withCronStatements(cronStateDb, ['sessions', 'messages'],
      `SELECT s.id AS sessionId, s.started_at AS startedAt, s.ended_at AS endedAt,
              (SELECT m.content FROM messages m
                WHERE m.session_id = s.id AND m.role = 'assistant'
                  AND m.active = 1 AND trim(coalesce(m.content, '')) <> ''
                ORDER BY m.id DESC LIMIT 1) AS content
         FROM sessions s
        WHERE s.source = 'cron' AND s.id LIKE ?
          AND s.ended_at IS NOT NULL AND s.end_reason = 'cron_complete'
        ORDER BY s.started_at DESC LIMIT 1`, (latestFor) => withCronStatements(cronExecutionsDb, ['executions'],
    // A lost fire claim means another execution owned that fire; it is
    // scheduler-internal overlap, not a run the user should see fail.
      `SELECT id AS executionId, coalesce(started_at, claimed_at) AS startedAt, error
         FROM executions
        WHERE job_id = ? AND status = 'failed'
          AND coalesce(error, '') NOT LIKE 'Fire claim lost%'
        ORDER BY claimed_at DESC, id DESC LIMIT 1`, (failureFor) => {
    const results = [];
    for (const bot of db.loadAll(conn, 'bots')) {
      migrateBotAutomations(bot);
      for (const automation of bot.automations) {
        const jobId = bot.hermesCronJobIds[automation.id];
        if (!jobId || !jobPromptFor(bot, automation)) continue;
        const profile = profileForJobId(registry, jobId);
        const delivery = bot.hermesCronDeliveries[automation.id] || {};
        const latest = latestFor(profile);
        const latestFailure = failureFor(profile);
        const row = latest ? latest.get(`cron_${jobId}_%`) : null;
        const failed = latestFailure ? latestFailure.get(jobId) : null;
        // A success outranks any failure that began before it ended: a failed
        // claim taken while a successful run was still executing must not
        // mask that run's deliverable.
        if (failed && (!row || hermesTimestampMs(failed.startedAt) > hermesTimestampMs(row.endedAt)
            || failureMatchesTranscript(row, failed, hermesTimestampMs))) {
          const sessionId = failureMatchesTranscript(row, failed, hermesTimestampMs)
            ? row.sessionId : `cron-failure-${failed.executionId}`;
          if (sessionId !== delivery.sessionId) {
            results.push({
              bot,
              automation,
              automationId: automation.id,
              jobId,
              sessionId,
              startedAt: failed.startedAt,
              content: cronFailureMessage(bot, failed.error, automation, registry.byId.get(jobId))
                + (row?.content?.trim().startsWith('This turn did not complete.')
                  ? ' Some actions may already have run; verify their effects before retrying.' : ''),
              artifacts: [],
              failed: true,
            });
          }
          continue;
        }
        if (!row || row.sessionId === delivery.sessionId) continue;
        const artifacts = listSessionArtifacts(bot, jobId, row.sessionId);
        if (!row.content && artifacts.length === 0) continue;
        results.push({ bot, automation, automationId: automation.id, jobId, ...row, artifacts });
      }
    }
    return results;
  }));
}

// Hermes' execution ledger is the runtime authority for whether a scheduled
// job is actually running. state.db is a transcript store and can legitimately
// retain ended_at=NULL after a crash; using it for liveness made those orphaned
// transcripts pulse in the sidebar long after the worker had stopped.
// Runs cut off when Mia stopped: still marked running by a process that is gone,
// or already marked unknown by Hermes when it found them after a restart.
const INTERRUPTED_RUN_LOOKBACK_MS = 24 * 60 * 60 * 1000;
function listInterruptedBotCronRuns(conn) {
  const registry = readHermesJobs();
  const ownerGone = (pid) => {
    try { process.kill(Number(pid), 0); return false; } catch (error) { return error.code === 'ESRCH'; }
  };
  return withCronStatements(cronExecutionsDb, ['executions'],
      `SELECT id, status, pid, claimed_at AS claimedAt, started_at AS startedAt, finished_at AS finishedAt
         FROM executions WHERE job_id = ? ORDER BY claimed_at DESC, id DESC LIMIT 1`, (statementFor) => {
    const results = [];
    for (const bot of db.loadAll(conn, 'bots')) {
      migrateBotAutomations(bot);
      for (const automation of bot.automations) {
        const jobId = bot.hermesCronJobIds[automation.id];
        const latest = jobId && statementFor(profileForJobId(registry, jobId));
        const row = latest && latest.get(jobId);
        if (!row) continue;
        const recent = Date.now() - Date.parse(row.finishedAt || '') < INTERRUPTED_RUN_LOOKBACK_MS;
        const cutOff = row.status === 'unknown' ? recent : (['claimed', 'running'].includes(row.status) && ownerGone(row.pid));
        if (!cutOff || !jobOwnedByAutomation(registry.byId.get(jobId) || null, bot, automation, true)) continue;
        const steps = Array.isArray(automation.steps) ? automation.steps.map((step) => String(step || '').trim()).filter(Boolean) : [];
        let directory = null;
        try {
          BOT_PACKAGE_STORE.hydrate(bot);
          directory = BOT_PACKAGE_STORE.findDirectory(bot.id);
        } catch (_error) {
          directory = null;
        }
        const list = steps.length ? automationChecklist(steps, readRunReports(directory, automation.id), row) : { done: 0, total: 0 };
        results.push({ bot, automation, executionId: row.id, done: list.done || 0, total: list.total || steps.length });
      }
    }
    return results;
  });
}

function executionOwnerAlive(pid) {
  const value = Number(pid);
  if (!Number.isInteger(value) || value <= 0) return false;
  try { process.kill(value, 0); return true; } catch (error) { return error.code === 'EPERM'; }
}

function listActiveBotCronRuns(conn, options = {}) {
  const registry = readHermesJobs();
  return withCronStatements(cronExecutionsDb, ['executions'],
      `SELECT id AS executionId, status, pid,
              coalesce(started_at, claimed_at) AS startedAt
         FROM executions
        WHERE job_id = ?
        ORDER BY claimed_at DESC, id DESC LIMIT 1`, (statementFor) => {
    const results = [];
    for (const bot of db.loadAll(conn, 'bots')) {
      migrateBotAutomations(bot);
      for (const automation of bot.automations) {
        const jobId = bot.hermesCronJobIds[automation.id];
        if (!jobId) continue;
        const job = registry.byId.get(jobId) || null;
        if (!jobOwnedByAutomation(job, bot, automation, true)) continue;
        const paused = !automationToCronExpr(automation) || !jobPromptFor(bot, automation) || jobIsPaused(job);
        if (paused && !options.includePaused) continue;
        const latest = statementFor(profileForJobId(registry, jobId));
        const row = latest ? latest.get(jobId) : null;
        if (!row || !['claimed', 'running'].includes(row.status)) continue;
        // A run keeps going after its automation is paused, so Stop can still
        // find it; a paused job's row counts only while its owner is alive,
        // so an abandoned session never shows as running.
        if (paused && !executionOwnerAlive(row.pid)) continue;
        results.push({
          bot,
          automation,
          automationId: automation.id,
          jobId,
          profile: job.miaCronProfile,
          sessionId: row.executionId,
          startedAt: row.startedAt,
        });
      }
    }
    return results;
  });
}

// Step checklists: during a scheduled run the bot reports each step with the
// `report_step` tool (hermes-plugins/mia-run-report), which appends JSON lines
// to .mia-runs/<automation-id>.jsonl in the bot's package folder, the run's
// working directory. Reports count toward the automation's latest run when
// they were written after it started.
const RUN_REPORTS_DIR = '.mia-runs';
const RUN_REPORTS_MAX_BYTES = 128 * 1024;
// 'escalated' is the legacy spelling of 'needs_you'.
const RUN_REPORT_STATES = new Set(['working', 'done', 'failed', 'skipped', 'needs_you', 'escalated']);

function readRunReports(directory, automationId) {
  const id = cleanAutomationId(automationId);
  if (!directory || !id) return [];
  const folder = path.join(directory, RUN_REPORTS_DIR);
  const file = path.join(folder, `${id}.jsonl`);
  try {
    const folderStat = fs.lstatSync(folder);
    if (folderStat.isSymbolicLink() || !folderStat.isDirectory()) return [];
    const stat = fs.lstatSync(file);
    if (stat.isSymbolicLink() || !stat.isFile()) return [];
    let text;
    if (stat.size > RUN_REPORTS_MAX_BYTES) {
      const fd = fs.openSync(file, 'r');
      try {
        const buffer = Buffer.alloc(RUN_REPORTS_MAX_BYTES);
        fs.readSync(fd, buffer, 0, RUN_REPORTS_MAX_BYTES, stat.size - RUN_REPORTS_MAX_BYTES);
        text = buffer.toString('utf8').split('\n').slice(1).join('\n');
      } finally {
        fs.closeSync(fd);
      }
    } else {
      text = fs.readFileSync(file, 'utf8');
    }
    return text.split('\n').map((line) => {
      try { return JSON.parse(line); } catch (_error) { return null; }
    }).filter((entry) => entry && Number.isFinite(entry.ts) && Number.isInteger(entry.step) && RUN_REPORT_STATES.has(entry.state));
  } catch (error) {
    if (error.code !== 'ENOENT') console.error('automation run reports unreadable:', error.message);
    return [];
  }
}

// automationChecklist(steps, reports, run) -> each step's latest reported
// state for the run, the step the bot is on now, and an open "needs you".
// Steps run one at a time: the current step is the most recent `working`
// report whose step has not been finished since. A finished run's unreported
// steps read "unreported" so a silent skip is visible. A failed run carries
// the same plain reason its chat message gives, so the page says why.
function automationChecklist(steps, reports, run, untilMs, context = {}) {
  const startedMs = hermesTimestampMs(run && run.startedAt);
  const finished = !!run && ['completed', 'failed', 'unknown'].includes(run.status);
  const latest = new Map();
  let working = null;
  for (const report of reports || []) {
    if (Number.isFinite(startedMs) && report.ts * 1000 < startedMs - 5000) continue;
    // A run that is not the latest stops where the next one began.
    if (Number.isFinite(untilMs) && report.ts * 1000 >= untilMs - 5000) continue;
    if (report.step < 1 || report.step > steps.length) continue;
    const state = report.state === 'escalated' ? 'needs_you' : report.state;
    const entry = { ...report, state };
    const previous = latest.get(entry.step);
    if (!previous || entry.ts >= previous.ts) latest.set(entry.step, entry);
    if (state === 'working' && (!working || entry.ts >= working.ts)) working = entry;
  }
  const items = steps.map((text, index) => {
    const report = latest.get(index + 1);
    const state = report ? report.state : (finished ? 'unreported' : 'pending');
    return { n: index + 1, text, state, note: report ? String(report.note || '').slice(0, 300) : '' };
  });
  const current = working && latest.get(working.step) === working && !finished
    ? { step: working.step, text: steps[working.step - 1], note: String(working.note || '').slice(0, 300) }
    : null;
  // A step the bot started but never closed is not still going once another
  // step has started or the run has ended: it reads "unreported", not a spinner.
  for (const item of items) {
    if (item.state === 'working' && (!current || current.step !== item.n)) item.state = 'unreported';
  }
  const needsYou = items.filter((item) => item.state === 'needs_you').pop() || null;
  return {
    runId: run ? run.executionId : null,
    runStatus: run ? run.status : null,
    startedAt: run ? run.startedAt : null,
    finishedAt: run ? run.finishedAt || null : null,
    failure: run && run.status === 'failed'
      ? cronFailureMessage(context.bot, run.error, context.automation, context.job || {}) : null,
    steps: items,
    current,
    done: items.filter((item) => item.state === 'done' || item.state === 'skipped').length,
    total: items.length,
    escalation: needsYou ? { step: needsYou.n, text: needsYou.text, note: needsYou.note } : null,
  };
}

// The latest run of every automation that has steps, with its checklist.
function listAutomationChecklists(conn) {
  const registry = readHermesJobs();
  return withCronStatements(cronExecutionsDb, ['executions'],
      `SELECT id AS executionId, status, error,
              coalesce(started_at, claimed_at) AS startedAt, finished_at AS finishedAt
         FROM executions
        WHERE job_id = ?
        ORDER BY claimed_at DESC, id DESC LIMIT 1`, (statementFor) => {
    const results = [];
    for (const bot of db.loadAll(conn, 'bots')) {
      migrateBotAutomations(bot);
      for (const automation of bot.automations) {
        const steps = Array.isArray(automation.steps) ? automation.steps.map((step) => String(step || '').trim()).filter(Boolean) : [];
        const jobId = bot.hermesCronJobIds && bot.hermesCronJobIds[automation.id];
        if (!steps.length || !jobId) continue;
        const latest = statementFor(profileForJobId(registry, jobId));
        const run = latest ? latest.get(jobId) : null;
        if (!run) continue;
        const delivery = bot.hermesCronDeliveries && bot.hermesCronDeliveries[automation.id];
        results.push({
          bot,
          automationId: automation.id,
          // Read fresh on every poll, so the page's "last result" follows each
          // run instead of the bot record the page loaded earlier.
          lastResultAt: (delivery && delivery.deliveredAt) || null,
          ...automationChecklist(steps, readRunReports(botRunReportsDirectory(bot), automation.id), run, NaN,
            { bot, automation, job: registry.byId.get(jobId) }),
        });
      }
    }
    return results;
  });
}

function botRunReportsDirectory(bot) {
  try {
    BOT_PACKAGE_STORE.hydrate(bot);
    return BOT_PACKAGE_STORE.findDirectory(bot.id);
  } catch (_error) {
    return null;
  }
}

// The checklist of the run a "run now" in a chat started: the first run of the
// automation's job claimed from that moment on. null until that run begins.
function automationRunChecklistSince(bot, automationId, sinceMs) {
  if (!bot || !Number.isFinite(sinceMs)) return null;
  migrateBotAutomations(bot);
  const automation = bot.automations.find((item) => item.id === automationId);
  const jobId = automation && bot.hermesCronJobIds && bot.hermesCronJobIds[automation.id];
  if (!jobId) return null;
  const registry = readHermesJobs();
  const runs = withCronStatements(cronExecutionsDb, ['executions'],
      `SELECT id AS executionId, status, error, claimed_at AS claimedAt,
              coalesce(started_at, claimed_at) AS startedAt, finished_at AS finishedAt
         FROM executions
        WHERE job_id = ?
        ORDER BY claimed_at DESC, id DESC LIMIT 200`, (statementFor) => {
      const statement = statementFor(profileForJobId(registry, jobId));
      return statement ? statement.all(jobId).reverse() : [];
    });
  const index = runs.findIndex((run) => hermesTimestampMs(run.claimedAt) >= sinceMs - 5000);
  if (index < 0) return null;
  const next = runs[index + 1];
  const steps = Array.isArray(automation.steps) ? automation.steps.map((step) => String(step || '').trim()).filter(Boolean) : [];
  return {
    automationId: automation.id,
    startedMs: hermesTimestampMs(runs[index].startedAt) || null,
    finishedMs: hermesTimestampMs(runs[index].finishedAt) || null,
    ...automationChecklist(steps, readRunReports(botRunReportsDirectory(bot), automation.id), runs[index],
      next ? hermesTimestampMs(next.claimedAt) : NaN, { bot, automation, job: registry.byId.get(jobId) }),
  };
}

// Find the durable root of a scheduled session. The name alone is not proof:
// an old session of the same job must not inherit the current run's browser.
// A long run can continue under a new session whose parents lead to the root.
function cronRootForSession(sessionId) {
  const named = (id) => (/^cron_(.+)_\d{8}_\d{6}$/.exec(id) || [])[1] || '';
  const originalId = String(sessionId || '');
  if (!originalId || originalId.length > 200) return null;
  const Database = require('better-sqlite3');
  for (const profile of CRON_PROFILES) {
    const file = cronStateDb(profile);
    if (!fs.existsSync(file)) continue;
    const state = new Database(file, { readonly: true, fileMustExist: true });
    try {
      if (!hasSqliteTable(state, 'sessions')) continue;
      const parent = state.prepare('SELECT parent_session_id AS parent, source, started_at AS startedAt FROM sessions WHERE id = ?');
      let id = originalId;
      for (let hop = 0; hop < 8; hop += 1) {
        const row = parent.get(id);
        if (!row) break;
        const jobId = named(id);
        if (jobId) return row.source === 'cron' ? { jobId, startedAt: row.startedAt, profile } : null;
        id = String(row.parent || '');
        if (!id) break;
      }
    } catch (_) { /* Another profile may hold this session. */ }
    finally { state.close(); }
  }
  return null;
}

// The scheduled run going on right now that a live Hermes session belongs to,
// with the folders that run works in, or null. A finished run matches nothing.
function activeBotCronRunForSession(conn, sessionId) {
  const root = cronRootForSession(sessionId);
  if (!root) return null;
  const registry = readHermesJobs();
  const run = listActiveBotCronRuns(conn).find((candidate) => candidate.jobId === root.jobId
    && profileForJobId(registry, candidate.jobId) === root.profile);
  if (!run) return null;
  // Hermes creates the root session after marking this execution running.
  // Comparing durable start times rejects a prior execution of the same job.
  const sessionStarted = hermesTimestampMs(root.startedAt);
  const runStarted = hermesTimestampMs(run.startedAt);
  if (!Number.isFinite(sessionStarted) || !Number.isFinite(runStarted) || sessionStarted < runStarted - 1000 || sessionStarted > Date.now() + 1000) return null;
  const job = registry.byId.get(root.jobId) || {};
  return { ...run, folders: [job.artifact_workspace, job.workdir].filter(Boolean) };
}

module.exports = {
  automationToCronExpr,
  isValidAutomationTime,
  jobNameFor,
  botIdFromJob,
  jobOwnerFromJob,
  jobOwnedByBot,
  jobOwnedByAutomation,
  jobPromptFor,
  MAX_AUTOMATION_STEPS,
  botAutomations,
  migrateBotAutomations,
  mergeBotCronSyncState,
  MAX_BOT_AUTOMATIONS,
  syncBotAutomation,
  pauseBotCron,
  runBotAutomationNow,
  stopBotAutomationRun,
  removeBotCron,
  reconcileBotCrons,
  listUndeliveredBotCronResults,
  listActiveBotCronRuns,
  activeBotCronRunForSession,
  listInterruptedBotCronRuns,
  listAutomationChecklists,
  automationRunChecklistSince,
  automationChecklist,
  readRunReports,
  runReportContextFor,
  artifactWorkspaceForBot,
  teamBotWorkspace,
  teamBotWorkFolder,
  listBotFileFolders,
  botPackageDirectoryFor,
  writeBotInstructions,
  readBotInstructions,
  listSessionArtifacts,
  validateBotArtifacts,
  scheduledBotToolsets,
  scheduledJobToolsets,
  setScheduledMcpAppsPolicy,
  refreshScheduledMcpApps,
  CRON_GUARD_SCRIPT,
  prepareScheduledRuns,
  pauseUnapprovedJobs,
  hasActiveMiaJobs,
  cronPluginEnabled,
};
