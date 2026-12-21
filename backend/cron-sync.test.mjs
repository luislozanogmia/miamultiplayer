import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import crypto from 'node:crypto';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mia-cron-sync-'));
const fakeHermes = path.join(tempDir, 'fake-hermes');
const fakePython = path.join(tempDir, 'python');
const commandLog = path.join(tempDir, 'commands.jsonl');
const pythonLog = path.join(tempDir, 'python-commands.jsonl');
const jobsFile = path.join(tempDir, 'jobs.json');
const stateDbFile = path.join(tempDir, 'state.db');
const executionsDbFile = path.join(tempDir, 'executions.db');
const artifactRoot = path.join(tempDir, 'artifacts');
const legacyArtifactRoot = path.join(tempDir, 'legacy-bot-artifacts');
const botPackageRoot = path.join(tempDir, 'bots');
const hermesHome = path.join(tempDir, 'hermes');
const hermesAgentRoot = path.join(hermesHome, 'hermes-agent');
fs.mkdirSync(hermesAgentRoot, { recursive: true });

fs.writeFileSync(
  fakeHermes,
  `#!/usr/bin/env node
const fs = require('fs');
const args = process.argv.slice(2);
fs.appendFileSync(${JSON.stringify(commandLog)}, JSON.stringify(args) + '\\n');
if (args.includes('pause') && args.includes('old-shared-job')) {
  const file = ${JSON.stringify(jobsFile)};
  const registry = JSON.parse(fs.readFileSync(file, 'utf8'));
  const job = registry.jobs.find((item) => item.id === 'old-shared-job');
  if (job) { job.enabled = false; fs.writeFileSync(file, JSON.stringify(registry)); }
}
if (args.includes('create')) console.log('Created job: replacement-id');
// A real run lasts as long as the job does; Run now must not wait for it.
if (args.includes('run') && args.includes('job-slow-run')) setTimeout(() => {}, 8000);
if (args.includes('run') && args.includes('job-broken-run')) process.exit(3);
`
);
fs.chmodSync(fakeHermes, 0o755);
fs.writeFileSync(
  fakePython,
  `#!/usr/bin/env node
const fs = require('fs');
fs.appendFileSync(${JSON.stringify(pythonLog)}, JSON.stringify(process.argv.slice(2)) + '\\n');
`
);
fs.chmodSync(fakePython, 0o755);
fs.writeFileSync(jobsFile, JSON.stringify({ jobs: [] }));

process.env.HERMES_BIN = fakeHermes;
process.env.HERMES_PYTHON = fakePython;
process.env.HERMES_HOME = hermesHome;
process.env.HERMES_AGENT_ROOT = hermesAgentRoot;
process.env.HERMES_CRON_JOBS_FILE = jobsFile;
process.env.HERMES_STATE_DB = stateDbFile;
process.env.HERMES_CRON_EXECUTIONS_DB = executionsDbFile;
process.env.MIAOS_AUTOMATION_ARTIFACT_DIR = artifactRoot;
process.env.MIAOS_LEGACY_AUTOMATION_ARTIFACT_DIR = legacyArtifactRoot;
process.env.MIAOS_BOT_PACKAGE_DIR = botPackageRoot;
process.env.FAKE_HERMES_LOG = commandLog;
process.env.FAKE_HERMES_PYTHON_LOG = pythonLog;
process.env.MIA_AUTOMATION_UTC_OFFSET_MIN = '360';

const cronSync = require('./cron-sync.js');
const baseAppPolicy = {
  approvalStatus: () => 'valid',
  approvalStatusForJob: () => 'valid',
  approvedServers: () => [],
  servers: () => ({}),
  serverPrefix: 'u_',
};
cronSync.setScheduledMcpAppsPolicy(baseAppPolicy);
const { createBotPackageStore } = require('./bot-packages.js');
const botPackageStore = createBotPackageStore(botPackageRoot);

test('startup blocks a gateway only when an active Mia automation exists', () => {
  const original = fs.readFileSync(jobsFile);
  try {
    fs.writeFileSync(jobsFile, JSON.stringify({ jobs: [] }));
    assert.equal(cronSync.hasActiveMiaJobs(), false);
    fs.writeFileSync(jobsFile, JSON.stringify({ jobs: [
      { id: 'other', name: 'Other app job', enabled: true },
      { id: 'paused', name: 'Mia bot-id/automation-id · Bot · Work', enabled: false },
    ] }));
    assert.equal(cronSync.hasActiveMiaJobs(), false);
    fs.writeFileSync(jobsFile, JSON.stringify({ jobs: [
      { id: 'active', name: 'Mia bot-id/automation-id · Bot · Work', enabled: true },
    ] }));
    assert.equal(cronSync.hasActiveMiaJobs(), true);
  } finally {
    fs.writeFileSync(jobsFile, original);
  }
});

function ensureBotPackage(bot) {
  const current = botPackageStore.findDirectory(bot.id);
  const change = botPackageStore.prepare(bot, current ? {} : { writeInstructions: true });
  change.apply();
  change.finish();
  return botPackageStore.findDirectory(bot.id);
}

function readCommands() {
  if (!fs.existsSync(commandLog)) return [];
  return fs
    .readFileSync(commandLog, 'utf8')
    .trim()
    .split('\n')
    .filter(Boolean)
    .map((line) => {
      const args = JSON.parse(line);
      const profile = args.indexOf('--profile');
      return profile < 0 ? args : args.filter((_, index) => index !== profile && index !== profile + 1);
    });
}

function resetCommands() {
  fs.writeFileSync(commandLog, '');
  fs.writeFileSync(pythonLog, '');
}

function readAllPythonCommands() {
  if (!fs.existsSync(pythonLog)) return [];
  return fs
    .readFileSync(pythonLog, 'utf8')
    .trim()
    .split('\n')
    .filter(Boolean)
    .map((line) => JSON.parse(line));
}

// Job restrictions only; the one-time guard setup has its own test.
function readPythonCommands() {
  return readAllPythonCommands().filter((args) => args[1] !== cronSync.CRON_GUARD_SCRIPT);
}

function setJobs(jobs) {
  fs.writeFileSync(jobsFile, JSON.stringify({ jobs }));
}

function setExecutions(rows) {
  const Database = require('better-sqlite3');
  const executions = new Database(executionsDbFile);
  executions.exec(`
    CREATE TABLE IF NOT EXISTS executions (
      id TEXT PRIMARY KEY,
      job_id TEXT NOT NULL,
      source TEXT NOT NULL,
      process_id TEXT NOT NULL,
      pid INTEGER NOT NULL,
      process_started_at INTEGER,
      status TEXT NOT NULL,
      claimed_at TEXT NOT NULL,
      started_at TEXT,
      finished_at TEXT,
      error TEXT
    );
    DELETE FROM executions;
  `);
  const insert = executions.prepare(`
    INSERT INTO executions
      (id, job_id, source, process_id, pid, status, claimed_at, started_at, finished_at, error)
    VALUES
      (@id, @job_id, 'builtin', 'test-process', @pid, @status, @claimed_at, @started_at, @finished_at, @error)
  `);
  for (const row of rows) insert.run({ finished_at: null, error: null, pid: 1, ...row });
  executions.close();
}

function enabledAgent(overrides = {}) {
  const bot = {
    id: 'agent-1',
    name: 'Newsletter',
    instructions: 'Publish the weekly newsletter.\nAutomation: Every Monday at 09:00',
    model: 'deepseek-v4-pro',
    modelProvider: 'deepseek',
    automation: { enabled: true, frequency: 'weekly', time: '09:00', day: 'Monday', prompt: 'Publish the weekly newsletter.' },
    ...overrides,
  };
  ensureBotPackage(bot);
  return bot;
}

test.after(() => fs.rmSync(tempDir, { recursive: true, force: true }));

test('every cron subprocess receives the strict Hermes environment allowlist', () => {
  const source = fs.readFileSync(new URL('./cron-sync.js', import.meta.url), 'utf8');
  assert.match(source, /function cronProcessEnv\(profile = 'default'\)[\s\S]*?const env = hermesProcessEnv\(\)/);
  assert.match(source, /function cronPythonEnv\(profile = 'default'\)[\s\S]*?cronProcessEnv\(profile\)/);
  // Run now starts its run detached, with the same allowlisted environment.
  assert.match(source, /spawn\(launch\.command, \[\.\.\.launch\.prefixArgs, '--profile', profile, 'cron', '--accept-hooks', 'run', jobId\],\s*\{ detached: true, stdio: 'ignore', env: cronProcessEnv\(profile\) \}\)/);
});

test('briefing schedules preserve selected UTC offset and weekday across midnight', () => {
  const base = {enabled:true, frequency:'daily', weekdaysOnly:true, utcOffsetMinutes:360};
  assert.equal(cronSync.automationToCronExpr({...base,time:'09:00'}), '0 15 * * 1,2,3,4,5');
  assert.equal(cronSync.automationToCronExpr({...base,time:'23:30'}), '30 5 * * 2,3,4,5,6');
  assert.equal(cronSync.automationToCronExpr({...base,time:'01:00',utcOffsetMinutes:-540}), '0 16 * * 0,1,2,3,4');
  assert.equal(cronSync.automationToCronExpr({...base,frequency:'weekly',day:'Sunday',time:'23:30'}), '30 5 * * 1');
  assert.equal(cronSync.automationToCronExpr({...base,time:'09:00'},360), '0 9 * * 1,2,3,4,5');
});

test('automationToCronExpr preserves daily, weekly, and monthly schedules in UTC', () => {
  assert.equal(
    cronSync.automationToCronExpr({ enabled: true, frequency: 'interval', intervalMinutes: 10 }),
    '*/10 * * * *'
  );
  assert.equal(
    cronSync.automationToCronExpr({ enabled: true, frequency: 'interval', intervalMinutes: 60 }),
    '0 * * * *'
  );
  assert.equal(
    cronSync.automationToCronExpr({ enabled: true, frequency: 'interval', intervalMinutes: 120 }),
    '0 */2 * * *'
  );
  assert.equal(
    cronSync.automationToCronExpr({ enabled: true, frequency: 'interval', intervalMinutes: 1440 }),
    '0 0 * * *'
  );
  assert.equal(
    cronSync.automationToCronExpr({ enabled: true, frequency: 'daily', time: '12:30' }),
    '30 18 * * *'
  );
  assert.equal(
    cronSync.automationToCronExpr({ enabled: true, frequency: 'weekly', time: '09:00', day: 'Monday' }),
    '0 15 * * 1'
  );
  assert.equal(
    cronSync.automationToCronExpr({ enabled: true, frequency: 'monthly', time: '08:00', day: '15' }),
    '0 14 15 * *'
  );
});

test('automationToCronExpr rejects disabled and malformed schedules', () => {
  assert.equal(cronSync.automationToCronExpr(null), null);
  assert.equal(cronSync.automationToCronExpr({ enabled: false, frequency: 'daily', time: '09:00' }), null);
  assert.equal(
    cronSync.automationToCronExpr({ enabled: true, frequency: 'weekly', time: '09:00', day: 'Someday' }),
    null
  );
  assert.equal(
    cronSync.automationToCronExpr({ enabled: true, frequency: 'monthly', time: '09:00', day: '32' }),
    null
  );
  assert.equal(cronSync.automationToCronExpr({ enabled: true, frequency: 'daily', time: '24:00' }), null);
  assert.equal(cronSync.automationToCronExpr({ enabled: true, frequency: 'daily', time: '12:60' }), null);
  assert.equal(cronSync.automationToCronExpr({ enabled: true, frequency: 'daily', time: '25:99' }), null);
  assert.equal(cronSync.automationToCronExpr({ enabled: true, frequency: 'interval', intervalMinutes: 0 }), null);
  assert.equal(cronSync.automationToCronExpr({ enabled: true, frequency: 'interval', intervalMinutes: 61 }), null);
  assert.equal(cronSync.automationToCronExpr({ enabled: true, frequency: 'interval', intervalMinutes: 1500 }), null);
  assert.equal(cronSync.isValidAutomationTime('09:00'), true);
  assert.equal(cronSync.isValidAutomationTime('9:00'), false);
});

test('jobPromptFor requires an explicit scheduled task instead of guessing from the bot brief', () => {
  const missing = {
    enabled: true, frequency: 'weekly', time: '09:00', day: 'Monday',
  };
  assert.equal(cronSync.jobPromptFor(enabledAgent(), missing), null);
  const explicit = {
    enabled: true,
    frequency: 'interval',
    intervalMinutes: 10,
    prompt: 'Run the reminder now.',
  };
  const prompt = cronSync.jobPromptFor(enabledAgent(), explicit);
  assert.match(prompt, /specialized task bot inside Mia/);
  assert.match(prompt, /authorized owner of this bot/);
  // Brevity is for the reply, never the investigation (the shared working method).
  assert.doesNotMatch(prompt, /concise and tight/);
  assert.match(prompt, /How you work:\n- Investigate until you have evidence/);
  assert.match(prompt, /Check the data before the code/);
  assert.match(prompt, /web_extract[\s\S]*Task:\nRun the reminder now\.$/);
  assert.doesNotMatch(prompt, /Purpose:/);
  assert.doesNotMatch(prompt, /Publish the weekly newsletter/);
});

test('a slash-namespaced provider model id schedules a job', async () => {
  resetCommands();
  setJobs([]);
  const agent = enabledAgent({ model: 'vendor/model-family.v1', modelProvider: 'router' });

  await cronSync.syncBotAutomation(agent, null);

  // The first scheduled job also installs the plugin that stops retries on provider limits.
  const allCommands = readCommands();
  assert.ok(allCommands.some((args) => args.join(' ') === 'plugins enable mia-provider-limits'));
  assert.ok(fs.existsSync(path.join(hermesHome, 'plugins', 'mia-provider-limits', '__init__.py')));
  const commands = allCommands.filter((args) => args[0] !== 'plugins');
  assert.equal(commands.length, 2);
  assert.equal(commands[0][2], 'create');
  assert.ok(commands[0].includes('--paused'));
  assert.deepEqual(commands[1].slice(2), ['resume', 'replacement-id']);
  assert.deepEqual(commands[0].slice(commands[0].indexOf('--workdir'), commands[0].indexOf('--workdir') + 2), [
    '--workdir', cronSync.botPackageDirectoryFor(agent),
  ]);
  assert.deepEqual(commands[0].slice(-4), ['--model', 'vendor/model-family.v1', '--provider', 'router']);
});

test('an automation with its own model runs on it, others on the bot model', async () => {
  resetCommands();
  setJobs([]);
  const agent = enabledAgent({
    automation: { enabled: true, frequency: 'weekly', time: '09:00', day: 'Monday', prompt: 'Run it.', model: 'gpt-5.5', modelProvider: 'openai-codex' },
  });
  await cronSync.syncBotAutomation(agent, null);
  assert.deepEqual(readCommands()[0].slice(-4), ['--model', 'gpt-5.5', '--provider', 'openai-codex']);

  resetCommands();
  setJobs([]);
  const halfSet = enabledAgent({
    id: 'agent-half',
    automation: { enabled: true, frequency: 'weekly', time: '09:00', day: 'Monday', prompt: 'Run it.', model: 'gpt-5.5' },
  });
  await cronSync.syncBotAutomation(halfSet, null);
  assert.deepEqual(readCommands()[0].slice(-4), ['--model', 'deepseek-v4-pro', '--provider', 'deepseek']);
});

test('the Claude subscription extended-context model id schedules a job', async () => {
  resetCommands();
  setJobs([]);
  const agent = enabledAgent({
    model: 'claude-sonnet-5-5[1m]',
    modelProvider: 'claude-subscription-directsdk-experimental',
  });

  await cronSync.syncBotAutomation(agent, null);

  const commands = readCommands();
  assert.equal(commands.length, 2);
  assert.deepEqual(commands[1].slice(2), ['resume', 'replacement-id']);
  assert.deepEqual(commands[0].slice(-4), [
    '--model', 'claude-sonnet-5-5[1m]',
    '--provider', 'claude-subscription-directsdk-experimental',
  ]);
});

test('a model id with multiple slashes, a bare slash, or an unknown bracket suffix is still rejected', async () => {
  for (const model of ['a/b/c', '/model', 'model/', 'model[2m]', 'model[1m]suffix', '']) {
    resetCommands();
    setJobs([]);
    await assert.rejects(
      () => cronSync.syncBotAutomation(enabledAgent({ id: `agent-bad-${model.length}`, model, modelProvider: 'router' }), null),
      /valid connected model/
    );
    assert.equal(readCommands().length, 0);
  }
});

test('a bot saved on the "default" placeholder runs on the model resolved for it, never on "default"', async () => {
  resetCommands();
  setJobs([]);
  const agent = enabledAgent({ id: 'agent-placeholder', model: 'default', modelProvider: 'deepseek' });
  await cronSync.syncBotAutomation(agent, null, null, { botModel: { provider: 'deepseek', model: 'deepseek-flash' } });
  assert.deepEqual(readCommands()[0].slice(-4), ['--model', 'deepseek-flash', '--provider', 'deepseek']);

  // Without a resolved model the placeholder is refused, in plain words.
  resetCommands();
  setJobs([]);
  await assert.rejects(() => cronSync.syncBotAutomation(enabledAgent({ id: 'agent-placeholder-2', model: 'default' }), null),
    /^Error: This automation has no valid connected model to run on\. Connect a model in Mia\.$/);
  assert.equal(readCommands().length, 0);
});

test('with no connected model, a bot\'s running job is paused instead of sending its old model', async () => {
  resetCommands();
  const agent = enabledAgent({ id: 'agent-no-model', model: 'default' });
  cronSync.migrateBotAutomations(agent);
  const automation = agent.automations[0];
  agent.hermesCronJobIds[automation.id] = 'placeholder-job';
  setJobs([{ id: 'placeholder-job', name: cronSync.jobNameFor(agent, automation), enabled: true, model: 'default', provider: 'deepseek' }]);

  await assert.rejects(() => cronSync.syncBotAutomation(agent, null, null, { botModel: null }), /no valid connected model/);

  assert.deepEqual(readCommands().map((args) => args.slice(2)), [['pause', 'placeholder-job']]);
});

test('a stale Hermes job id is replaced by a newly created job', async () => {
  resetCommands();
  setJobs([]);
  const agent = enabledAgent({ hermesCronJobId: 'missing-job' });

  await cronSync.syncBotAutomation(agent, null);

  const commands = readCommands();
  assert.equal(commands.length, 2);
  assert.equal(commands[0][2], 'create');
  assert.ok(commands[0].includes('--paused'));
  assert.deepEqual(commands[1].slice(2), ['resume', 'replacement-id']);
  assert.deepEqual(commands[0].slice(-4), ['--model', 'deepseek-v4-pro', '--provider', 'deepseek']);
  assert.equal(commands.some((args) => args.includes('edit')), false);
  assert.equal(agent.hermesCronJobIds['automation-1'], 'replacement-id');
  const restrictions = readPythonCommands();
  assert.equal(restrictions.length, 1);
  assert.equal(restrictions[0][2], 'replacement-id');
  assert.deepEqual(JSON.parse(restrictions[0][3]), [...cronSync.scheduledBotToolsets(), 'no_mcp']);
  assert.equal(restrictions[0][4], cronSync.botPackageDirectoryFor(agent));
  assert.equal(restrictions[0][5], cronSync.artifactWorkspaceForBot(agent));
  assert.equal(fs.statSync(restrictions[0][5]).mode & 0o777, 0o700);
});

test('an edited paused job is also resumed', async () => {
  resetCommands();
  const agent = enabledAgent({ hermesCronJobId: 'paused-job' });
  const pausedJob = {
    id: 'paused-job',
    name: 'Mia agent-1 · Old name',
    enabled: false,
    schedule: { expr: '0 1 * * *' },
    prompt: 'Old prompt',
    deliver: 'local',
    model: 'old-model',
    provider: 'deepseek',
  };

  await cronSync.syncBotAutomation(agent, pausedJob);

  const commands = readCommands();
  assert.equal(commands.length, 2);
  assert.equal(commands[0][2], 'edit');
  assert.deepEqual(commands[0].slice(commands[0].indexOf('--workdir'), commands[0].indexOf('--workdir') + 2), [
    '--workdir', cronSync.botPackageDirectoryFor(agent),
  ]);
  assert.deepEqual(commands[0].slice(-4), ['--model', 'deepseek-v4-pro', '--provider', 'deepseek']);
  assert.equal(commands[1][2], 'resume');
});

test('a disabled agent clears a missing job stamp without issuing a command', async () => {
  resetCommands();
  setJobs([]);
  const agent = enabledAgent({
    hermesCronJobId: 'missing-job',
    automation: { enabled: false, frequency: 'weekly', time: '09:00', day: 'Monday' },
  });

  await cronSync.syncBotAutomation(agent, null);

  assert.equal(agent.hermesCronJobIds['automation-1'], undefined);
  assert.deepEqual(readCommands(), []);
});

test('a disabled bot can pause its owned job even when its package is missing', async () => {
  resetCommands();
  const agent = enabledAgent({
    automation: { enabled: false, frequency: 'weekly', time: '09:00', day: 'Monday', prompt: 'Publish.' },
  });
  cronSync.migrateBotAutomations(agent);
  const automation = agent.automations[0];
  agent.hermesCronJobIds[automation.id] = 'owned-job';
  setJobs([{ id: 'owned-job', name: cronSync.jobNameFor(agent, automation), enabled: true }]);
  fs.rmSync(botPackageStore.findDirectory(agent.id), { recursive: true });

  await cronSync.syncBotAutomation(agent);

  assert.deepEqual(readCommands().map((args) => args.slice(2)), [['pause', 'owned-job']]);
});

test('an enabled bot with a missing package pauses only its owned job and fails closed', async () => {
  resetCommands();
  const agent = enabledAgent();
  cronSync.migrateBotAutomations(agent);
  const automation = agent.automations[0];
  agent.hermesCronJobIds[automation.id] = 'owned-job';
  setJobs([{ id: 'owned-job', name: cronSync.jobNameFor(agent, automation), enabled: true }]);
  fs.rmSync(botPackageStore.findDirectory(agent.id), { recursive: true });

  await assert.rejects(() => cronSync.syncBotAutomation(agent), /package is missing/);

  assert.deepEqual(readCommands().map((args) => args.slice(2)), [['pause', 'owned-job']]);
});

test('a package rename edits the owned job to the new workdir without creating a duplicate', async () => {
  resetCommands();
  const agent = enabledAgent();
  cronSync.migrateBotAutomations(agent);
  const automation = agent.automations[0];
  const oldDirectory = cronSync.botPackageDirectoryFor(agent);
  const renamed = { ...agent, name: 'Renamed Newsletter' };
  const change = botPackageStore.prepare(renamed);
  change.apply(); change.finish();
  const newDirectory = cronSync.botPackageDirectoryFor(renamed);
  assert.notEqual(newDirectory, oldDirectory);
  renamed.hermesCronJobIds[automation.id] = 'owned-job';
  setJobs([{
    id: 'owned-job', name: cronSync.jobNameFor(agent, automation), enabled: true,
    schedule: { expr: cronSync.automationToCronExpr(automation) },
    prompt: cronSync.jobPromptFor(agent, automation), deliver: 'local',
    model: agent.model, provider: agent.modelProvider,
    enabled_toolsets: cronSync.scheduledBotToolsets(), workdir: oldDirectory,
    artifact_workspace: cronSync.artifactWorkspaceForBot(agent),
  }]);

  await cronSync.syncBotAutomation(renamed);

  const commands = readCommands();
  assert.equal(commands.filter((args) => args[2] === 'edit').length, 1);
  assert.equal(commands.some((args) => args[2] === 'create'), false);
  assert.ok(commands.find((args) => args[2] === 'edit').includes(newDirectory));
  assert.deepEqual(commands.map((args) => args[2]), ['pause', 'edit', 'resume']);
});

test('a client-supplied foreign job id can never mutate another agent job', async () => {
  resetCommands();
  setJobs([
    {
      id: 'victim-job',
      name: 'Mia agent-2 · Victim',
      enabled: true,
      schedule: { expr: '0 12 * * *' },
      prompt: 'Victim prompt',
      deliver: 'local',
    },
  ]);
  const agent = enabledAgent({ hermesCronJobId: 'victim-job' });

  await cronSync.syncBotAutomation(agent);

  const commands = readCommands();
  assert.equal(commands.length, 2);
  assert.equal(commands[0][2], 'create');
  assert.deepEqual(commands[1].slice(2), ['resume', 'replacement-id']);
  assert.equal(commands.flat().includes('victim-job'), false);
  assert.equal(agent.hermesCronJobIds['automation-1'], 'replacement-id');
});

test('a foreign stamped job can never be removed through agent deletion', async () => {
  resetCommands();
  setJobs([
    {
      id: 'victim-job',
      name: 'Mia agent-2 · Victim',
      enabled: true,
    },
  ]);
  const agent = enabledAgent({ hermesCronJobId: 'victim-job' });

  await cronSync.removeBotCron(agent);

  assert.deepEqual(readCommands(), []);
  assert.deepEqual(agent.hermesCronJobIds, {});
});

test('a renamed existing job is adopted by agent id before creating a replacement', async () => {
  resetCommands();
  setJobs([
    {
      id: 'existing-job',
      name: 'Mia agent-1 · Previous name',
      enabled: true,
      schedule: { expr: '0 15 * * 1' },
      prompt: 'Publish the weekly newsletter.',
      deliver: 'local',
    },
  ]);
  const agent = enabledAgent({ hermesCronJobId: 'missing-job' });

  await cronSync.syncBotAutomation(agent);

  const commands = readCommands();
  assert.deepEqual(commands.map((args) => args[2]), ['pause', 'edit', 'resume']);
  assert.equal(commands[1][3], 'existing-job');
  assert.equal(commands.some((args) => args.includes('create')), false);
  assert.equal(agent.hermesCronJobIds['automation-1'], 'existing-job');
});

test('an unreadable Hermes registry fails closed without creating a duplicate', async () => {
  resetCommands();
  fs.writeFileSync(jobsFile, '{not-json');

  await assert.rejects(
    cronSync.syncBotAutomation(enabledAgent()),
    /could not read hermes jobs file/
  );

  assert.deepEqual(readCommands(), []);
  setJobs([]);
});

test('a brand-new Hermes profile creates its first automation when jobs.json is absent', async () => {
  resetCommands();
  fs.rmSync(jobsFile, { force: true });

  const agent = enabledAgent();
  await cronSync.syncBotAutomation(agent);

  const commands = readCommands();
  assert.equal(commands.length, 2);
  assert.equal(commands[0][2], 'create');
  assert.deepEqual(commands[1].slice(2), ['resume', 'replacement-id']);
  assert.equal(agent.hermesCronJobIds['automation-1'], 'replacement-id');
  setJobs([]);
});

test('multiple existing jobs for one agent fail closed without mutating either job', async () => {
  resetCommands();
  setJobs([
    { id: 'job-a', name: 'Mia agent-1 · A', enabled: true },
    { id: 'job-b', name: 'Mia agent-1 · B', enabled: true },
  ]);

  await assert.rejects(
    cronSync.syncBotAutomation(enabledAgent()),
    /multiple legacy scheduler jobs already belong to bot agent-1/
  );

  assert.deepEqual(readCommands(), []);
});

test('legacy singleton state migrates once into the first named automation', () => {
  const bot = enabledAgent({
    hermesCronJobId: 'legacy-job',
    hermesCronLastDeliveredSessionId: 'legacy-session',
    hermesCronLastDeliveredAt: '2026-09-07T12:00:00.000Z',
  });
  cronSync.migrateBotAutomations(bot);
  assert.equal(bot.automation, undefined);
  assert.equal(bot.automations.length, 1);
  assert.equal(bot.automations[0].id, 'automation-1');
  assert.equal(bot.automations[0].name, 'Newsletter');
  assert.equal(bot.hermesCronJobIds['automation-1'], 'legacy-job');
  assert.deepEqual(bot.hermesCronDeliveries['automation-1'], {
    sessionId: 'legacy-session',
    deliveredAt: '2026-09-07T12:00:00.000Z',
  });
});

test('post-save cron merge clears removed job ids without overwriting newer deliveries or edits', () => {
  const started = enabledAgent({
    status: 'draft',
    automations: [{ id: 'automation-1', enabled: true, frequency: 'daily', time: '09:00', prompt: 'Run.' }],
    hermesCronJobIds: { 'automation-1': 'old-job' },
    hermesCronDeliveries: { 'automation-1': { sessionId: 'old-session' } },
  });
  const synchronized = {
    ...started,
    hermesCronJobIds: {},
    hermesCronDeliveries: {},
  };
  const current = {
    ...started,
    hermesCronDeliveries: { 'automation-1': { sessionId: 'newer-session' } },
  };
  const merged = cronSync.mergeBotCronSyncState(current, synchronized, started);
  assert.deepEqual(merged.hermesCronJobIds, {});
  assert.deepEqual(merged.hermesCronDeliveries, { 'automation-1': { sessionId: 'newer-session' } });

  const concurrentlyEdited = {
    ...current,
    automations: [{ ...current.automations[0], prompt: 'A newer task.' }],
    hermesCronJobIds: { 'automation-1': 'newer-job' },
  };
  const preserved = cronSync.mergeBotCronSyncState(concurrentlyEdited, synchronized, started);
  assert.equal(preserved.automations[0].prompt, 'A newer task.');
  assert.deepEqual(preserved.hermesCronJobIds, { 'automation-1': 'newer-job' });
  assert.equal(cronSync.mergeBotCronSyncState(null, synchronized, started), null);
});

test('two automations sync independently and deleting one removes only its job', async () => {
  const jobs = [
    {id:'job-morning', name:'Mia bot-multi/morning · Brief Bot · Morning Brief', enabled:true, schedule:{expr:'0 15 * * *'}, prompt:'old', deliver:'local'},
    {id:'job-evening', name:'Mia bot-multi/evening · Brief Bot · Evening Brief', enabled:true, schedule:{expr:'0 0 * * *'}, prompt:'old', deliver:'local'},
  ];
  setJobs(jobs);
  resetCommands();
  const bot = {
    id:'bot-multi', name:'Brief Bot', instructions:'Creates briefs.',
    model:'deepseek-v4-pro', modelProvider:'deepseek',
    automations:[
      {id:'morning', name:'Morning Brief', enabled:true, frequency:'daily', time:'09:00', prompt:'Prepare the morning brief.'},
      {id:'evening', name:'Evening Brief', enabled:true, frequency:'daily', time:'18:00', prompt:'Prepare the evening brief.'},
    ],
    hermesCronJobIds:{morning:'job-morning', evening:'job-evening'},
  };
  ensureBotPackage(bot);
  await cronSync.syncBotAutomation(bot);
  const edits = readCommands().filter((args) => args[2] === 'edit');
  assert.deepEqual(edits.map((args) => args[3]).sort(), ['job-evening', 'job-morning']);

  resetCommands();
  bot.automations = [bot.automations[0]];
  await cronSync.syncBotAutomation(bot);
  const removals = readCommands().filter((args) => args[2] === 'remove');
  assert.deepEqual(removals.map((args) => args[3]), ['job-evening']);
  assert.equal(bot.hermesCronJobIds.morning, 'job-morning');
  assert.equal(bot.hermesCronJobIds.evening, undefined);
});

test('scheduled bot output is returned once and advances only when Hermes creates a newer session', () => {
  const Database = require('better-sqlite3');
  const state = new Database(stateDbFile);
  state.exec(`
    CREATE TABLE sessions (
      id TEXT PRIMARY KEY,
      source TEXT NOT NULL,
      started_at REAL NOT NULL,
      ended_at REAL,
      end_reason TEXT
    );
    CREATE TABLE messages (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      session_id TEXT NOT NULL,
      role TEXT NOT NULL,
      content TEXT,
      timestamp REAL,
      active INTEGER NOT NULL DEFAULT 1
    );
  `);
  state.prepare('INSERT INTO sessions (id, source, started_at, ended_at, end_reason) VALUES (?, ?, ?, ?, ?)')
    .run('cron_job-1_first', 'cron', '2026-09-06T01:00:00.000Z', '2026-09-06T01:01:00.000Z', 'cron_complete');
  state.prepare('INSERT INTO messages (session_id, role, content, active) VALUES (?, ?, ?, 1)')
    .run('cron_job-1_first', 'assistant', 'First scheduled result');
  state.prepare('INSERT INTO sessions (id, source, started_at, ended_at, end_reason) VALUES (?, ?, ?, ?, ?)')
    .run('cron_job-1_latest', 'cron', '2026-09-06T02:00:00.000Z', '2026-09-06T02:01:00.000Z', 'cron_complete');
  state.prepare('INSERT INTO messages (session_id, role, content, active) VALUES (?, ?, ?, 1)')
    .run('cron_job-1_latest', 'assistant', 'Latest scheduled result');
  state.close();

  const appDb = require('./db').openDb(':memory:');
  const bot = { id: 'bot-1', name: 'Scheduler', kind: 'bot', hermesCronJobId: 'job-1', automation: { prompt: 'Run the scheduler.' } };
  require('./db').saveOne(appDb, 'bots', bot.id, bot);

  const firstScan = cronSync.listUndeliveredBotCronResults(appDb);
  assert.equal(firstScan.length, 1);
  assert.equal(firstScan[0].sessionId, 'cron_job-1_latest');
  assert.equal(firstScan[0].content, 'Latest scheduled result');

  bot.hermesCronLastDeliveredSessionId = firstScan[0].sessionId;
  require('./db').saveOne(appDb, 'bots', bot.id, bot);
  assert.deepEqual(cronSync.listUndeliveredBotCronResults(appDb), []);
  appDb.close();
});

test('scheduled bot output waits for cron completion instead of delivering an intermediate assistant turn', () => {
  const Database = require('better-sqlite3');
  const state = new Database(stateDbFile);
  state.exec('DELETE FROM messages; DELETE FROM sessions;');
  state.prepare('INSERT INTO sessions (id, source, started_at, ended_at, end_reason) VALUES (?, ?, ?, ?, ?)')
    .run('cron_job-2_complete', 'cron', '2026-09-06T03:00:00.000Z', '2026-09-06T03:01:00.000Z', 'cron_complete');
  state.prepare('INSERT INTO messages (session_id, role, content, active) VALUES (?, ?, ?, 1)')
    .run('cron_job-2_complete', 'assistant', 'Completed result');
  state.prepare('INSERT INTO sessions (id, source, started_at, ended_at, end_reason) VALUES (?, ?, ?, ?, ?)')
    .run('cron_job-2_running', 'cron', '2026-09-06T04:00:00.000Z', null, null);
  state.prepare('INSERT INTO messages (session_id, role, content, active) VALUES (?, ?, ?, 1)')
    .run('cron_job-2_running', 'assistant', 'Still working');
  state.close();

  const appDb = require('./db').openDb(':memory:');
  const bot = { id: 'bot-2', name: 'Researcher', kind: 'bot', hermesCronJobId: 'job-2', automation: { prompt: 'Run the research.' } };
  require('./db').saveOne(appDb, 'bots', bot.id, bot);

  const scan = cronSync.listUndeliveredBotCronResults(appDb);
  assert.equal(scan.length, 1);
  assert.equal(scan[0].sessionId, 'cron_job-2_complete');
  assert.equal(scan[0].content, 'Completed result');
  appDb.close();
});

test('a failed scheduled run produces one safe user-facing model connection error', () => {
  setExecutions([{
    id: 'execution-failed', job_id: 'job-failed', status: 'failed',
    claimed_at: '2026-09-07T12:14:03-06:00', started_at: '2026-09-07T12:14:04-06:00',
    finished_at: '2026-09-07T12:14:05-06:00',
    error: "RuntimeError: No usable credentials found for provider 'deepseek'. Set DEEPSEEK_API_KEY.",
  }]);

  const appDb = require('./db').openDb(':memory:');
  const bot = { id: 'bot-failed', name: 'Daily Research', kind: 'bot', hermesCronJobId: 'job-failed', automation: { prompt: 'Run daily research.' } };
  require('./db').saveOne(appDb, 'bots', bot.id, bot);

  const scan = cronSync.listUndeliveredBotCronResults(appDb);
  assert.equal(scan.length, 1);
  assert.equal(scan[0].sessionId, 'cron-failure-execution-failed');
  assert.match(scan[0].content, /^Daily Research could not complete because its DeepSeek model connection/);
  assert.doesNotMatch(scan[0].content, /DEEPSEEK_API_KEY|RuntimeError/);

  bot.hermesCronLastDeliveredSessionId = scan[0].sessionId;
  require('./db').saveOne(appDb, 'bots', bot.id, bot);
  assert.deepEqual(cronSync.listUndeliveredBotCronResults(appDb), []);
  appDb.close();
});

test('generic failed-turn transcript surfaces its same-run billing error once', () => {
  const Database = require('better-sqlite3');
  const state = new Database(stateDbFile);
  state.exec('DELETE FROM messages; DELETE FROM sessions;');
  const sessionId = 'cron_job-billing_failed';
  state.prepare('INSERT INTO sessions (id, source, started_at, ended_at, end_reason) VALUES (?, ?, ?, ?, ?)')
    .run(sessionId, 'cron', '2026-09-20T15:00:01-06:00', '2026-09-20T15:00:05-06:00', 'cron_complete');
  state.prepare('INSERT INTO messages (session_id, role, content, active) VALUES (?, ?, ?, 1)')
    .run(sessionId, 'assistant', 'Your request was not processed. Send it again if you still want me to carry it out.');
  state.close();
  setExecutions([{ id: 'billing-execution', job_id: 'job-billing', status: 'failed',
    claimed_at: '2026-09-20T15:00:00-06:00', started_at: '2026-09-20T15:00:00-06:00',
    finished_at: '2026-09-20T15:00:04-06:00', error: 'HTTP 400 native error billing_error PRIVATE_DETAIL' }]);
  const appDb = require('./db').openDb(':memory:');
  const bot = { id: 'bot-billing', name: 'Monitor', kind: 'bot', hermesCronJobId: 'job-billing', automation: { prompt: 'Check status.' } };
  require('./db').saveOne(appDb, 'bots', bot.id, bot);
  const scan = cronSync.listUndeliveredBotCronResults(appDb);
  assert.equal(scan.length, 1);
  assert.equal(scan[0].sessionId, sessionId);
  assert.match(scan[0].content, /provider rejected the model request for a billing or account-access reason/);
  assert.doesNotMatch(scan[0].content, /PRIVATE_DETAIL|Send it again/);
  bot.hermesCronLastDeliveredSessionId = sessionId;
  require('./db').saveOne(appDb, 'bots', bot.id, bot);
  assert.deepEqual(cronSync.listUndeliveredBotCronResults(appDb), []);
  appDb.close();
});

test('a failure claimed while a successful run was executing does not mask its deliverable', () => {
  const Database = require('better-sqlite3');
  const state = new Database(stateDbFile);
  state.exec('DELETE FROM messages; DELETE FROM sessions;');
  // Success ran 14:59:30 → 15:04:12; a scheduled fire failed at 15:00:47
  // (mid-run). The success ended later, so it must win.
  state.prepare('INSERT INTO sessions (id, source, started_at, ended_at, end_reason) VALUES (?, ?, ?, ?, ?)')
    .run('cron_job-overlap_success', 'cron', '2026-09-20T14:59:30-06:00', '2026-09-20T15:04:12-06:00', 'cron_complete');
  state.prepare('INSERT INTO messages (session_id, role, content, active) VALUES (?, ?, ?, 1)')
    .run('cron_job-overlap_success', 'assistant', 'Overlap-surviving result');
  state.close();
  setExecutions([{
    id: 'execution-mid-run', job_id: 'job-overlap', status: 'failed',
    claimed_at: '2026-09-20T15:00:47-06:00', started_at: '2026-09-20T15:00:47-06:00',
    finished_at: '2026-09-20T15:00:48-06:00', error: 'Restart-safe cron worker dispatch failed: boom',
  }]);

  const appDb = require('./db').openDb(':memory:');
  const bot = { id: 'bot-overlap', name: 'Overlap', kind: 'bot', hermesCronJobId: 'job-overlap', automation: { prompt: 'Run it.' } };
  require('./db').saveOne(appDb, 'bots', bot.id, bot);

  const scan = cronSync.listUndeliveredBotCronResults(appDb);
  assert.equal(scan.length, 1);
  assert.equal(scan[0].sessionId, 'cron_job-overlap_success');
  assert.equal(scan[0].content, 'Overlap-surviving result');
  appDb.close();
});

test('a lost fire claim is scheduler-internal and never surfaces as a failed run', () => {
  const Database = require('better-sqlite3');
  const state = new Database(stateDbFile);
  state.exec('DELETE FROM messages; DELETE FROM sessions;');
  state.close();
  setExecutions([{
    id: 'execution-claim-lost', job_id: 'job-claim', status: 'failed',
    claimed_at: '2026-09-20T15:00:47-06:00', started_at: null,
    finished_at: '2026-09-20T15:00:47-06:00', error: 'Fire claim lost; execution was not started.',
  }]);

  const appDb = require('./db').openDb(':memory:');
  const bot = { id: 'bot-claim', name: 'Claimant', kind: 'bot', hermesCronJobId: 'job-claim', automation: { prompt: 'Run it.' } };
  require('./db').saveOne(appDb, 'bots', bot.id, bot);

  assert.deepEqual(cronSync.listUndeliveredBotCronResults(appDb), []);
  appDb.close();
});

test('active automation runs use Hermes execution liveness and retain their delivery conversation', () => {
  setJobs([{
    id: 'job-live',
    name: 'Mia bot-live · Automation QA Spreadsheet',
    enabled: true,
    state: 'active',
  }]);
  const startedAt = '2026-09-07T11:12:26.663006-06:00';
  setExecutions([
    {
      id: 'execution-live', job_id: 'job-live', status: 'running',
      claimed_at: '2026-09-07T11:12:26.617944-06:00', started_at: startedAt,
    },
  ]);

  const appDb = require('./db').openDb(':memory:');
  const bot = {
    id: 'bot-live',
    name: 'Automation QA Spreadsheet',
    kind: 'bot',
    hermesCronJobId: 'job-live',
    automation: {
      enabled: true,
      frequency: 'interval',
      intervalMinutes: 5,
      prompt: 'Append the automation spreadsheet row.',
      deliveryConversationId: 'conversation-live',
      deliveryCompanyId: 'company-live',
    },
  };
  require('./db').saveOne(appDb, 'bots', bot.id, bot);

  // The session a run's commands send leads back to the current execution.
  // A matching name without a durable session, or a prior run of the same job,
  // must not borrow its browser identity.
  const state = new (require('better-sqlite3'))(stateDbFile);
  state.exec('CREATE TABLE IF NOT EXISTS sessions (id TEXT PRIMARY KEY, source TEXT NOT NULL, started_at REAL NOT NULL, ended_at REAL, end_reason TEXT)');
  if (!state.prepare("SELECT 1 FROM pragma_table_info('sessions') WHERE name = 'parent_session_id'").get()) {
    state.exec('ALTER TABLE sessions ADD COLUMN parent_session_id TEXT');
  }
  const addSession = state.prepare('INSERT INTO sessions (id, source, started_at, parent_session_id) VALUES (?, ?, ?, ?)');
  const currentSession = 'cron_job-live_20260907_111226';
  const oldSession = 'cron_job-live_20260907_100000';
  addSession.run(currentSession, 'cron', Date.parse(startedAt) / 1000 + 0.1, null);
  addSession.run(oldSession, 'cron', Date.parse(startedAt) / 1000 - 3600, null);
  addSession.run('cron_job-live_20260907_111227', 'desktop', Date.parse(startedAt) / 1000 + 1, null);
  addSession.run('cron_job-live_20260907_111229', 'cron', 'invalid', null);
  addSession.run('cron_job-live_20260907_111230', 'cron', Date.now() / 1000 + 60, null);
  addSession.run('compacted-1', 'cron', 1, currentSession);
  addSession.run('compacted-2', 'cron', 1, 'compacted-1');
  addSession.run('old-child', 'cron', 1, oldSession);
  addSession.run('chat-child', 'desktop', 1, 'chat-parent');
  state.close();
  const named = cronSync.activeBotCronRunForSession(appDb, 'cron_job-live_20260907_111226');
  assert.equal(named.bot.id, bot.id);
  assert.equal(named.jobId, 'job-live');
  assert.deepEqual(named.folders, []);
  for (const other of ['', 'job-live', 'cron_job-live', 'cron_job-other_20260907_111226', 'execution-live',
    'cron_job-live_20260907_111228', 'cron_job-live_20260907_111227',
    'cron_job-live_20260907_111229', 'cron_job-live_20260907_111230', oldSession, 'old-child', 'x'.repeat(201)]) {
    assert.equal(cronSync.activeBotCronRunForSession(appDb, other), null);
  }
  // A long run that compacted its history goes on under a new session id.
  assert.equal(cronSync.activeBotCronRunForSession(appDb, 'compacted-2').jobId, 'job-live');
  assert.equal(cronSync.activeBotCronRunForSession(appDb, 'chat-child'), null);

  const runs = cronSync.listActiveBotCronRuns(appDb);
  assert.equal(runs.length, 1);
  assert.equal(runs[0].sessionId, 'execution-live');
  assert.equal(runs[0].startedAt, startedAt);
  assert.equal(runs[0].bot.id, bot.id);
  assert.equal(runs[0].automationId, 'automation-1');
  assert.equal(runs[0].automation.deliveryConversationId, 'conversation-live');
  appDb.close();
});

test('paused or disabled automations do not report abandoned Hermes sessions as active', () => {
  setJobs([
    { id: 'job-paused', name: 'Mia bot-paused · Paused', enabled: false, state: 'paused' },
    { id: 'job-disabled', name: 'Mia bot-disabled · Disabled', enabled: true, state: 'active' },
    { id: 'job-stale', name: 'Mia bot-stale · Stale', enabled: true, state: 'scheduled' },
  ]);
  setExecutions([
    { id: 'execution-paused', job_id: 'job-paused', status: 'running', claimed_at: '2026-09-07T10:00:00-06:00', started_at: '2026-09-07T10:00:01-06:00' },
    { id: 'execution-disabled', job_id: 'job-disabled', status: 'running', claimed_at: '2026-09-07T10:01:00-06:00', started_at: '2026-09-07T10:01:01-06:00' },
    { id: 'execution-stale', job_id: 'job-stale', status: 'unknown', claimed_at: '2026-09-07T10:02:00-06:00', started_at: '2026-09-07T10:02:01-06:00', finished_at: '2026-09-07T10:03:00-06:00' },
  ]);

  const appDb = require('./db').openDb(':memory:');
  require('./db').saveOne(appDb, 'bots', 'bot-paused', {
    id: 'bot-paused',
    name: 'Paused',
    kind: 'bot',
    hermesCronJobId: 'job-paused',
    automation: { enabled: true, frequency: 'interval', intervalMinutes: 5 },
  });
  require('./db').saveOne(appDb, 'bots', 'bot-disabled', {
    id: 'bot-disabled',
    name: 'Disabled',
    kind: 'bot',
    hermesCronJobId: 'job-disabled',
    automation: { enabled: false, frequency: 'interval', intervalMinutes: 5 },
  });
  require('./db').saveOne(appDb, 'bots', 'bot-stale', {
    id: 'bot-stale',
    name: 'Stale',
    kind: 'bot',
    hermesCronJobId: 'job-stale',
    automation: { enabled: true, frequency: 'interval', intervalMinutes: 5 },
  });

  assert.deepEqual(cronSync.listActiveBotCronRuns(appDb), []);
  appDb.close();
});

test('a brand-new Hermes database has no cron deliveries until its schema exists', () => {
  const Database = require('better-sqlite3');
  const originalState = process.env.HERMES_STATE_DB;
  const originalExecutions = process.env.HERMES_CRON_EXECUTIONS_DB;
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'miaos-empty-hermes-'));
  const statePath = path.join(root, 'state.db');
  const executionsPath = path.join(root, 'executions.db');
  new Database(statePath).close();
  new Database(executionsPath).close();
  process.env.HERMES_STATE_DB = statePath;
  process.env.HERMES_CRON_EXECUTIONS_DB = executionsPath;
  delete require.cache[require.resolve('./cron-sync')];
  const freshCronSync = require('./cron-sync');
  const appDb = new Database(':memory:');
  appDb.exec('CREATE TABLE bots (id TEXT PRIMARY KEY, json TEXT NOT NULL)');
  try {
    assert.deepEqual(freshCronSync.listUndeliveredBotCronResults(appDb), []);
    assert.deepEqual(freshCronSync.listActiveBotCronRuns(appDb), []);
  } finally {
    appDb.close();
    process.env.HERMES_STATE_DB = originalState;
    process.env.HERMES_CRON_EXECUTIONS_DB = originalExecutions;
    delete require.cache[require.resolve('./cron-sync')];
  }
});

test('a stale unfinished transcript cannot pulse after its execution is terminal', () => {
  setJobs([{ id: 'job-terminal', name: 'Mia bot-terminal · Terminal', enabled: true, state: 'active' }]);
  setExecutions([
    {
      id: 'execution-terminal', job_id: 'job-terminal', status: 'completed',
      claimed_at: '2026-09-07T10:04:00-06:00', started_at: '2026-09-07T10:04:01-06:00',
      finished_at: '2026-09-07T10:04:10-06:00',
    },
  ]);
  const appDb = require('./db').openDb(':memory:');
  require('./db').saveOne(appDb, 'bots', 'bot-terminal', {
    id: 'bot-terminal', name: 'Terminal', kind: 'bot', hermesCronJobId: 'job-terminal',
    automation: { enabled: true, frequency: 'interval', intervalMinutes: 5 },
  });
  assert.deepEqual(cronSync.listActiveBotCronRuns(appDb), []);
  appDb.close();
});

test('completed cron results include only checksum-verified artifacts from the same bot session', () => {
  const Database = require('better-sqlite3');
  const state = new Database(stateDbFile);
  state.exec('DELETE FROM messages; DELETE FROM sessions;');
  state.prepare('INSERT INTO sessions (id, source, started_at, ended_at, end_reason) VALUES (?, ?, ?, ?, ?)')
    .run('cron_job-files_complete', 'cron', '2026-09-06T05:00:00.000Z', '2026-09-06T05:01:00.000Z', 'cron_complete');
  state.prepare('INSERT INTO messages (session_id, role, content, active) VALUES (?, ?, ?, 1)')
    .run('cron_job-files_complete', 'assistant', 'Workbook updated.');
  state.close();

  const appDb = require('./db').openDb(':memory:');
  const bot = { id: 'bot-files', name: 'Spreadsheet', kind: 'bot', hermesCronJobId: 'job-files', automation: { prompt: 'Update the spreadsheet.' } };
  require('./db').saveOne(appDb, 'bots', bot.id, bot);
  const workspace = cronSync.artifactWorkspaceForBot(bot);
  const filename = 'automation.xlsx';
  const bytes = Buffer.from('xlsx fixture bytes');
  fs.writeFileSync(path.join(workspace, filename), bytes, { mode: 0o600 });
  const previewFilename = 'automation-preview.pdf';
  const previewBytes = Buffer.from('%PDF-1.7 preview');
  fs.writeFileSync(path.join(workspace, previewFilename), previewBytes, { mode: 0o600 });
  const good = {
    jobId: 'job-files', sessionId: 'cron_job-files_complete', filename,
    mimeType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    sizeBytes: bytes.length,
    sha256: require('node:crypto').createHash('sha256').update(bytes).digest('hex'),
    preview: {
      filename: previewFilename,
      mimeType: 'application/pdf',
      sizeBytes: previewBytes.length,
      sha256: require('node:crypto').createHash('sha256').update(previewBytes).digest('hex'),
    },
  };
  const wrongSession = { ...good, sessionId: 'cron_other_session', filename: 'other.xlsx' };
  fs.writeFileSync(path.join(workspace, '.miaos-artifacts.jsonl'), `${JSON.stringify(wrongSession)}\n${JSON.stringify(good)}\n`);

  const scan = cronSync.listUndeliveredBotCronResults(appDb);
  assert.equal(scan.length, 1);
  assert.equal(scan[0].artifacts.length, 1);
  assert.equal(scan[0].artifacts[0].filename, filename);
  assert.equal(scan[0].artifacts[0].filePath, path.join(workspace, filename));
  assert.equal(scan[0].artifacts[0].preview.filename, previewFilename);
  assert.deepEqual(scan[0].artifacts[0].preview.bytes, previewBytes);
  appDb.close();
});

test('interactive bot artifacts use the same workspace, derivative, and duplicate protections', () => {
  const bot = { id: 'bot-interactive-artifacts' };
  const workspace = cronSync.artifactWorkspaceForBot(bot);
  const filename = 'deck.pptx';
  const bytes = Buffer.from('pptx fixture');
  const previewFilename = 'deck.html';
  const previewBytes = Buffer.from('<p>safe</p>');
  fs.writeFileSync(path.join(workspace, filename), bytes, { mode: 0o600 });
  fs.writeFileSync(path.join(workspace, previewFilename), previewBytes, { mode: 0o600 });
  const digest = value => require('node:crypto').createHash('sha256').update(value).digest('hex');
  const valid = {
    filename,
    mimeType: 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
    sizeBytes: bytes.length,
    sha256: digest(bytes),
    preview: {
      filename: previewFilename,
      mimeType: 'text/html',
      sizeBytes: previewBytes.length,
      sha256: digest(previewBytes),
    },
  };
  const result = cronSync.validateBotArtifacts(bot, [valid]);
  assert.equal(result.length, 1);
  assert.deepEqual(result[0].bytes, bytes);
  assert.deepEqual(result[0].preview.bytes, previewBytes);

  const invalidPreview = { ...valid, preview: { ...valid.preview, mimeType: 'application/zip' } };
  assert.deepEqual(cronSync.validateBotArtifacts(bot, [invalidPreview]), []);
  assert.deepEqual(cronSync.validateBotArtifacts(bot, [
    valid,
    { ...valid, sha256: '0'.repeat(64) },
  ]), [], 'a duplicate filename is rejected rather than selecting one descriptor');
});

test('bot artifact workspaces are stable, private, and distinct', () => {
  const first = cronSync.artifactWorkspaceForBot({ id: 'bot-a' });
  const again = cronSync.artifactWorkspaceForBot({ id: 'bot-a' });
  const second = cronSync.artifactWorkspaceForBot({ id: 'bot-b' });
  assert.equal(first, again);
  assert.notEqual(first, second);
  assert.equal(fs.statSync(first).mode & 0o777, 0o700);
  assert.equal(fs.statSync(path.join(first, '.miaos-artifact-scope.json')).mode & 0o777, 0o600);
});

test('a symlinked workspace marker is rejected instead of followed', () => {
  const bot = { id: 'bot-marker-escape' };
  const workspace = cronSync.artifactWorkspaceForBot(bot);
  const marker = path.join(workspace, '.miaos-artifact-scope.json');
  const outside = path.join(tempDir, 'outside-marker.json');
  fs.writeFileSync(outside, JSON.stringify({ kind: 'miaos-bot-artifact-workspace', botId: bot.id }));
  fs.unlinkSync(marker);
  fs.symlinkSync(outside, marker);
  assert.throws(() => cronSync.artifactWorkspaceForBot(bot), /marker must be a real file/);
});

function legacyFolder(botId) {
  const key = crypto.createHash('sha256').update(botId).digest('hex').slice(0, 32);
  const legacy = path.join(legacyArtifactRoot, `bot-${key}`);
  fs.mkdirSync(legacy, { recursive: true });
  fs.writeFileSync(
    path.join(legacy, '.miaos-artifact-scope.json'),
    JSON.stringify({ kind: 'miaos-bot-artifact-workspace', botId }),
  );
  return legacy;
}

test('bot files go in a readable folder named after the bot', () => {
  const bot = { id: 'bot-named-1', name: 'Daily News: AI/ML!' };
  const workspace = cronSync.artifactWorkspaceForBot(bot);
  assert.equal(path.dirname(workspace), artifactRoot);
  assert.equal(path.basename(workspace), 'Daily News AI ML');
  assert.equal(cronSync.artifactWorkspaceForBot(bot), workspace);
});

test('bots with the same name get distinct folders and unsafe names are neutralised', () => {
  const first = cronSync.artifactWorkspaceForBot({ id: 'bot-dup-1', name: 'Reporter' });
  const second = cronSync.artifactWorkspaceForBot({ id: 'bot-dup-2', name: 'Reporter' });
  assert.equal(path.basename(first), 'Reporter');
  assert.equal(path.basename(second), 'Reporter-2');
  for (const name of ['../../escape', '..', '   ', '.hidden']) {
    const workspace = cronSync.artifactWorkspaceForBot({ id: `bot-unsafe-${name}`, name });
    assert.equal(path.dirname(workspace), artifactRoot, name);
    assert.ok(!path.basename(workspace).startsWith('.'), name);
  }
  assert.equal(path.basename(cronSync.artifactWorkspaceForBot({ id: 'bot-con', name: 'con' })), 'con-bot');
});

test('renaming a bot keeps its folder and a user-made folder is never claimed', () => {
  const original = cronSync.artifactWorkspaceForBot({ id: 'bot-rename', name: 'Old Name' });
  fs.writeFileSync(path.join(original, 'report.txt'), 'kept');
  const renamed = cronSync.artifactWorkspaceForBot({ id: 'bot-rename', name: 'New Name' });
  assert.equal(renamed, original);
  assert.equal(fs.readFileSync(path.join(renamed, 'report.txt'), 'utf8'), 'kept');

  fs.mkdirSync(path.join(artifactRoot, 'Mine'));
  fs.writeFileSync(path.join(artifactRoot, 'Mine', 'note.txt'), 'user file');
  const other = cronSync.artifactWorkspaceForBot({ id: 'bot-mine', name: 'Mine' });
  assert.equal(path.basename(other), 'Mine-2');
  assert.equal(fs.readFileSync(path.join(artifactRoot, 'Mine', 'note.txt'), 'utf8'), 'user file');
});

test('files in the old hidden bot-artifacts folder move into the new bot folder', () => {
  const botId = 'bot-legacy-migrate';
  const legacy = legacyFolder(botId);
  fs.mkdirSync(path.join(legacy, 'sub'));
  fs.writeFileSync(path.join(legacy, 'chart.png'), 'png');
  fs.writeFileSync(path.join(legacy, 'sub', 'a.txt'), 'a');
  const workspace = cronSync.artifactWorkspaceForBot({ id: botId, name: 'Migrator' });
  assert.equal(path.basename(workspace), 'Migrator');
  assert.equal(fs.readFileSync(path.join(workspace, 'chart.png'), 'utf8'), 'png');
  assert.equal(fs.readFileSync(path.join(workspace, 'sub', 'a.txt'), 'utf8'), 'a');
  assert.equal(fs.existsSync(legacy), false);
});

test('legacy migration never overwrites, follows symlinks, or touches another bot', () => {
  const botId = 'bot-legacy-safe';
  const legacy = legacyFolder(botId);
  const outside = path.join(tempDir, 'outside-secret.txt');
  fs.writeFileSync(outside, 'secret');
  fs.symlinkSync(outside, path.join(legacy, 'link.txt'));
  fs.writeFileSync(path.join(legacy, 'same.txt'), 'old');

  const otherLegacy = legacyFolder('bot-legacy-other');
  fs.writeFileSync(path.join(otherLegacy, 'theirs.txt'), 'theirs');

  const workspace = cronSync.artifactWorkspaceForBot({ id: botId, name: 'Safe' });
  assert.equal(fs.existsSync(path.join(workspace, 'link.txt')), false);
  assert.equal(fs.readFileSync(path.join(workspace, 'same.txt'), 'utf8'), 'old');
  assert.equal(fs.readFileSync(outside, 'utf8'), 'secret');
  assert.equal(fs.existsSync(path.join(otherLegacy, 'theirs.txt')), true);
  assert.equal(fs.existsSync(path.join(workspace, 'theirs.txt')), false);
});

test('legacy migration keeps a dangling symlink at the destination and the old file', () => {
  const botId = 'bot-legacy-dangling';
  const workspace = cronSync.artifactWorkspaceForBot({ id: botId, name: 'Dangling' });
  fs.symlinkSync(path.join(tempDir, 'missing-target.txt'), path.join(workspace, 'report.txt'));
  const legacy = legacyFolder(botId);
  fs.writeFileSync(path.join(legacy, 'report.txt'), 'old report');

  assert.equal(cronSync.artifactWorkspaceForBot({ id: botId, name: 'Dangling' }), workspace);
  assert.equal(fs.lstatSync(path.join(workspace, 'report.txt')).isSymbolicLink(), true);
  assert.equal(fs.readFileSync(path.join(legacy, 'report.txt'), 'utf8'), 'old report');
});

function stepBot(steps) {
  const bot = {
    id: 'bot-steps', name: 'Steps Bot', instructions: 'Does steps.',
    model: 'deepseek-v4-pro', modelProvider: 'deepseek',
    automations: [{ id: 'roundup', name: 'Roundup', enabled: true, frequency: 'daily', time: '09:00', prompt: 'Run it.', steps }],
    hermesCronJobIds: {},
  };
  ensureBotPackage(bot);
  return bot;
}

test('a new job for an automation with steps stores its step-report context, the report tool, and enables the plugin', async () => {
  resetCommands();
  setJobs([]);
  const bot = stepBot(['Search', 'Pick', 'Post']);

  await cronSync.syncBotAutomation(bot);

  const restriction = readPythonCommands()[0];
  assert.deepEqual(JSON.parse(restriction[3]), [...cronSync.scheduledBotToolsets(), 'no_mcp']);
  assert.deepEqual(JSON.parse(restriction[6]), { automationId: 'roundup', steps: 3 });
  // The first job with steps also installs and enables the tool where jobs run.
  assert.ok(readCommands().some((args) => args.join(' ') === 'plugins enable mia-run-report'));
  const installed = path.join(hermesHome, 'plugins', 'mia-run-report');
  assert.ok(fs.existsSync(path.join(installed, 'plugin.yaml')));
  assert.match(fs.readFileSync(path.join(installed, '__init__.py'), 'utf8'), /report_step/);
});

test('an automation without steps stores no step-report context', async () => {
  resetCommands();
  setJobs([]);
  const bot = stepBot([]);

  await cronSync.syncBotAutomation(bot);

  assert.equal(JSON.parse(readPythonCommands()[0][6]), null);
});

test('an existing job without the step-report context is edited to get it', async () => {
  resetCommands();
  const bot = stepBot(['Search', 'Post']);
  const automation = bot.automations[0];
  const directory = cronSync.botPackageDirectoryFor(bot);
  bot.hermesCronJobIds.roundup = 'owned-job';
  const base = {
    id: 'owned-job', name: cronSync.jobNameFor(bot, automation), enabled: true,
    schedule: { expr: cronSync.automationToCronExpr(automation, 360) },
    prompt: cronSync.jobPromptFor(bot, automation), deliver: 'local',
    model: bot.model, provider: bot.modelProvider,
    enabled_toolsets: [...cronSync.scheduledBotToolsets(), 'no_mcp'], workdir: directory,
    artifact_workspace: cronSync.artifactWorkspaceForBot(bot),
  };
  setJobs([base]);
  await cronSync.syncBotAutomation(bot);
  assert.equal(readCommands().filter((args) => args[2] === 'edit').length, 1, 'missing context means the job is out of date');

  resetCommands();
  setJobs([{ ...base, mia_run_report: { automationId: 'roundup', steps: 2 } }]);
  await cronSync.syncBotAutomation(bot);
  assert.equal(readCommands().filter((args) => args[2] === 'edit').length, 0, 'current context means nothing to edit');
});

test('a company bot works in its company folder beside bots/, found again after renames', () => {
  const teamsRoot = path.join(path.dirname(artifactRoot), 'companies');
  const team = { teamId: 'a'.repeat(32), teamName: 'Acme Ops' };
  const folder = cronSync.teamBotWorkspace(team, { registrationId: 'reg1', name: 'LinkedIn' });
  assert.equal(folder, path.join(teamsRoot, 'Acme Ops', 'LinkedIn'));
  assert.equal(cronSync.teamBotWorkspace({ ...team, teamName: 'Acme Renamed' }, { registrationId: 'reg1', name: 'LinkedIn Helper' }), folder,
    'the marker keeps the same folder when the team or bot is renamed');
  const other = cronSync.teamBotWorkspace(team, { registrationId: 'reg2', name: 'LinkedIn' });
  assert.equal(other, path.join(teamsRoot, 'Acme Ops', 'LinkedIn-2'), 'two bots with one name get their own folders');
  const otherTeam = cronSync.teamBotWorkspace({ teamId: 'b'.repeat(32), teamName: 'Acme Ops' }, { registrationId: 'reg1', name: 'LinkedIn' });
  assert.equal(otherTeam, path.join(teamsRoot, 'Acme Ops-2', 'LinkedIn'), 'another team never shares a folder');
  assert.ok(!folder.startsWith(artifactRoot + path.sep), 'never inside the Solo bot folders');
  assert.throws(() => cronSync.teamBotWorkspace({ teamId: '../x', teamName: 'x' }, { registrationId: 'reg1', name: 'x' }));
});

test('a scheduled run gets the same tools as the bot in chat, plus artifacts and step reports', async () => {
  const { botToolsets } = require('./hermes-bot-profile.js');
  const full = cronSync.scheduledBotToolsets({ searchOnly: false });
  assert.deepEqual(full, [...botToolsets({ searchOnly: false }), 'artifacts', 'mia_run_report'], 'one shared list, nothing separate');
  for (const tool of ['terminal', 'file', 'web']) assert.ok(full.includes(tool), `${tool} in a scheduled run`);
  const searchOnly = cronSync.scheduledBotToolsets({ searchOnly: true });
  assert.ok(!searchOnly.includes('terminal') && !searchOnly.includes('file'), 'a search-only bot stays search-only on a schedule');
  assert.deepEqual(searchOnly, [...botToolsets({ searchOnly: true }), 'artifacts', 'mia_run_report']);
});

test('a scheduled job keeps the bot\'s tools across a resync, and an old narrow job is widened', async () => {
  resetCommands();
  setJobs([]);
  const bot = stepBot(['Check disk', 'Report']);
  await cronSync.syncBotAutomation(bot);
  const restriction = readPythonCommands()[0];
  const tools = JSON.parse(restriction[3]);
  assert.deepEqual(tools, [...cronSync.scheduledBotToolsets(), 'no_mcp']);
  const automation = bot.automations[0];
  const job = {
    id: bot.hermesCronJobIds[automation.id], name: cronSync.jobNameFor(bot, automation), enabled: true,
    schedule: { expr: cronSync.automationToCronExpr(automation) },
    prompt: cronSync.jobPromptFor(bot, automation), deliver: 'local',
    model: bot.model, provider: bot.modelProvider,
    enabled_toolsets: tools, workdir: cronSync.botPackageDirectoryFor(bot),
    artifact_workspace: cronSync.artifactWorkspaceForBot(bot),
    mia_run_report: { automationId: automation.id, steps: 2 },
  };
  resetCommands();
  setJobs([job]);
  await cronSync.syncBotAutomation(bot);
  assert.equal(readCommands().filter((args) => args[2] === 'edit').length, 0, 'the resync leaves the tools alone');
  assert.equal(readPythonCommands().length, 0);

  resetCommands();
  setJobs([{ ...job, enabled_toolsets: ['web', 'todo', 'clarify', 'artifacts', 'mia_run_report'] }]);
  await cronSync.syncBotAutomation(bot);
  assert.equal(readCommands().filter((args) => args[2] === 'edit').length, 1, 'a job from before is brought up to the bot\'s tools');
  assert.deepEqual(JSON.parse(readPythonCommands()[0][3]), [...cronSync.scheduledBotToolsets(), 'no_mcp']);
});

test('the first scheduled job sets the bot\'s guards where jobs run, once', async () => {
  const guardCalls = readAllPythonCommands().filter((args) => args[1] === cronSync.CRON_GUARD_SCRIPT);
  // Earlier tests in this file already synced jobs; the guard ran exactly once for all of them.
  assert.equal(guardCalls.length <= 1, true);
  const guard = path.join(hermesHome, 'miaos-shell-guard.sh');
  assert.ok(fs.existsSync(guard), 'the chat shell guard is written beside the jobs');
  assert.match(cronSync.CRON_GUARD_SCRIPT, /cron_mode"\]="approve"/, 'only ask-before-do asks, as in chat');
  assert.match(cronSync.CRON_GUARD_SCRIPT, /protected_instruction_files"\]=True/);
  assert.doesNotMatch(cronSync.CRON_GUARD_SCRIPT, /manual/, 'the guard never turns a chat\'s approvals on');
});

test('the guard keeps a bot profile\'s chat approvals off and leaves the main home\'s alone', async () => {
  const lines = cronSync.CRON_GUARD_SCRIPT.split('\n');
  const start = lines.indexOf('a=cfg.setdefault("approvals",{})');
  const end = lines.findIndex((line) => line.startsWith('cfg.setdefault("security"'));
  assert.ok(start > 0 && end > start);
  const guardApprovals = (approvals, target) => {
    const snippet = ['import json,sys', `cfg=json.loads(${JSON.stringify(JSON.stringify({ approvals }))})`,
      ...lines.slice(start, end), 'print(json.dumps(cfg["approvals"],sort_keys=True))'].join('\n');
    const run = spawnSync('python3', ['-I', '-c', snippet, '', '', '', '', '', target], { encoding: 'utf8' });
    assert.equal(run.status, 0, run.stderr);
    return JSON.parse(run.stdout);
  };
  const { spawnSync } = await import('node:child_process');
  // A bot profile as hermes-bot-profile.js writes it keeps "off" and gains cron_mode.
  assert.deepEqual(guardApprovals({ mode: 'off' }, 'bot'), { mode: 'off', cron_mode: 'approve' });
  // A bot profile an earlier version turned to manual is put back to off.
  assert.deepEqual(guardApprovals({ mode: 'manual', cron_mode: 'approve' }, 'bot'), { mode: 'off', cron_mode: 'approve' });
  // The main home's chat setting is not the guard's to change.
  assert.deepEqual(guardApprovals({ mode: 'manual' }, ''), { mode: 'manual', cron_mode: 'approve' });
  assert.deepEqual(guardApprovals({ mode: 'off' }, ''), { mode: 'off', cron_mode: 'approve' });
  assert.deepEqual(guardApprovals({}, ''), { cron_mode: 'approve' });
});

test('a plugin already enabled where jobs run is not enabled again at startup', () => {
  const config = path.join(hermesHome, 'config.yaml');
  try {
    fs.writeFileSync(config, 'plugins:\n  enabled:\n    - mia-ask-before-do\n    - mia-run-report\n  disabled:\n    - mia-run-report\nterminal:\n  enabled:\n    - mia-provider-limits\n');
    assert.equal(cronSync.cronPluginEnabled('mia-ask-before-do'), true);
    assert.equal(cronSync.cronPluginEnabled('mia-run-report'), false, 'a disabled entry wins, so it is enabled again');
    assert.equal(cronSync.cronPluginEnabled('mia-provider-limits'), false, 'only the plugins list counts');
  } finally {
    fs.rmSync(config, { force: true });
  }
  assert.equal(cronSync.cronPluginEnabled('mia-ask-before-do'), false, 'no config yet');
});


test('Stop asks the running run to end, finds it after a pause, and never shows an abandoned paused run', () => {
  setJobs([
    { id: 'job-stop', name: 'Mia bot-stop · Stop me', enabled: false, state: 'paused' },
    { id: 'job-gone', name: 'Mia bot-gone · Gone', enabled: false, state: 'paused' },
  ]);
  // A pid that is no longer running: spawn a process and let it exit.
  const deadPid = require('node:child_process').spawnSync(process.execPath, ['-e', '0']).pid;
  setExecutions([
    { id: 'execution-stop', job_id: 'job-stop', status: 'running', pid: process.pid, claimed_at: '2026-09-07T10:00:00-06:00', started_at: '2026-09-07T10:00:01-06:00' },
    { id: 'execution-gone', job_id: 'job-gone', status: 'running', pid: deadPid, claimed_at: '2026-09-07T10:01:00-06:00', started_at: '2026-09-07T10:01:01-06:00' },
  ]);
  const appDb = require('./db').openDb(':memory:');
  const save = (id, jobId) => require('./db').saveOne(appDb, 'bots', id, {
    id, name: id, kind: 'bot', hermesCronJobId: jobId,
    automation: { enabled: false, frequency: 'interval', intervalMinutes: 5, prompt: 'Check it.' },
  });
  save('bot-stop', 'job-stop');
  save('bot-gone', 'job-gone');

  // Default view (the scheduler's own callers) is unchanged: paused runs are left out.
  assert.deepEqual(cronSync.listActiveBotCronRuns(appDb), []);
  const visible = cronSync.listActiveBotCronRuns(appDb, { includePaused: true });
  assert.deepEqual(visible.map((run) => run.sessionId), ['execution-stop']);

  const stopFolder = path.join(path.dirname(executionsDbFile), 'mia-stop');
  const bot = require('./db').loadOne(appDb, 'bots', 'bot-stop');
  const result = cronSync.stopBotAutomationRun(appDb, bot, visible[0].automationId);
  assert.deepEqual(result, { status: 'stopping', executionId: 'execution-stop' });
  assert.ok(fs.statSync(path.join(stopFolder, 'execution-stop')).isFile());
  // Asking twice is fine and writes nothing new.
  assert.equal(cronSync.stopBotAutomationRun(appDb, bot, visible[0].automationId).status, 'stopping');

  const gone = require('./db').loadOne(appDb, 'bots', 'bot-gone');
  const goneAutomation = cronSync.listActiveBotCronRuns(appDb, { includePaused: true }).length;
  assert.equal(goneAutomation, 1);
  assert.equal(cronSync.stopBotAutomationRun(appDb, gone, 'automation-1').status, 'not_running');
  assert.equal(fs.existsSync(path.join(stopFolder, 'execution-gone')), false);
  assert.equal(cronSync.stopBotAutomationRun(appDb, bot, 'no-such-automation').status, 'missing');
  appDb.close();
});

test('an automation with no app choice still runs, with no connected apps', async () => {
  const bot = stepBot(['Check the weather', 'Post it to the webhook']);
  bot.owner = 'owner@example.com';
  const automation = bot.automations[0];
  const before = fs.readFileSync(jobsFile, 'utf8');
  resetCommands();
  setJobs([]);
  try {
    // The owner has an app connected, but never chose apps for this automation.
    cronSync.setScheduledMcpAppsPolicy({ ...baseAppPolicy, approvalStatus: () => 'missing', approvalStatusForJob: () => 'missing',
      servers: () => ({ u_asana: { url: 'https://mcp.example.test/asana' } }) });
    await cronSync.syncBotAutomation(bot);
    const create = readCommands().find((args) => args.includes('create'));
    assert.ok(create, 'it is scheduled instead of waiting for an app review');
    const jobId = bot.hermesCronJobIds[automation.id];
    assert.deepEqual(JSON.parse(readPythonCommands().find((args) => args[2] === jobId)[3]),
      [...cronSync.scheduledBotToolsets(), 'no_mcp'], 'and it gets no connected app');
    setJobs([{ id: jobId, name: cronSync.jobNameFor(bot, automation), enabled: true, state: 'scheduled' }]);
    assert.deepEqual(await cronSync.runBotAutomationNow(bot, automation.id), { status: 'started', jobId });
  } finally {
    cronSync.setScheduledMcpAppsPolicy(baseAppPolicy);
    fs.writeFileSync(jobsFile, before);
  }
});

test('Run now starts a long run and answers at once instead of waiting for it to finish', async () => {
  const bot = { id: 'bot-run', name: 'Disk Bot', automations: [
    { id: 'slow', name: 'Daily disk check', enabled: true, frequency: 'daily', time: '09:00', prompt: 'Check the disk' },
    { id: 'broken', name: 'Broken', enabled: true, frequency: 'daily', time: '09:00', prompt: 'x' },
  ] };
  const before = fs.readFileSync(jobsFile, 'utf8');
  fs.writeFileSync(jobsFile, JSON.stringify({ jobs: [
    { id: 'job-slow-run', name: 'Mia bot-run/slow · Disk Bot · Daily disk check', enabled: true, state: 'scheduled' },
    { id: 'job-broken-run', name: 'Mia bot-run/broken · Disk Bot · Broken', enabled: true, state: 'scheduled' },
  ] }));
  try {
    const started = Date.now();
    const result = await cronSync.runBotAutomationNow(bot, 'slow');
    assert.deepEqual(result, { status: 'started', jobId: 'job-slow-run' });
    assert.ok(Date.now() - started < 6000, 'answered before the 8 second run ended');
    const ran = fs.readFileSync(commandLog, 'utf8').trim().split('\n').map((line) => JSON.parse(line));
    assert.ok(ran.some((args) => args.join(' ') === '--profile default cron --accept-hooks run job-slow-run'));
    // A run that fails straight away is still reported as not started.
    await assert.rejects(cronSync.runBotAutomationNow(bot, 'broken'), /exited/);
  } finally {
    fs.writeFileSync(jobsFile, before);
  }
});

// The exact approved server list is a job toolset, not an inheritance of all
// apps in the shared home. Hermes adds every configured MCP server to a job
// that names none, so an unapproved job must say no_mcp.
test('only an approved automation gets its exact connected app server', async () => {
  try {
    cronSync.setScheduledMcpAppsPolicy({
      approvalStatus: () => 'valid',
      approvalStatusForJob: () => 'valid',
      approvedServers: (bot, automation) => bot.owner === 'owner@example.com' && automation.id === 'daily' ? ['u_attio'] : [],
      servers: () => ({ u_attio: { url: 'https://mcp.attio.com/mcp', auth: 'oauth' } }),
      serverPrefix: 'u_',
    });
    assert.deepEqual(cronSync.scheduledJobToolsets({ owner: 'owner@example.com' }, { id: 'daily' }), [...cronSync.scheduledBotToolsets(), 'u_attio']);
    assert.deepEqual(cronSync.scheduledJobToolsets({ owner: 'owner@example.com' }, { id: 'other' }), [...cronSync.scheduledBotToolsets(), 'no_mcp']);
    assert.deepEqual(cronSync.scheduledJobToolsets({ owner: 'teammate@example.com' }, { id: 'daily' }), [...cronSync.scheduledBotToolsets(), 'no_mcp']);
    // The guard can remove pre-release app entries from the shared home.
    const lines = cronSync.CRON_GUARD_SCRIPT.split('\n');
    const start = lines.findIndex((line) => line.startsWith('ap='));
    const snippet = ['import json,sys', 'cfg={}', 'm={"google":{"command":"g"},"u_asana":{"url":"https://old"}}',
      ...lines.slice(start, lines.findIndex((line, index) => index > start && line === 'save_config(cfg)')), 'print(json.dumps(cfg["mcp_servers"],sort_keys=True))'].join('\n');
    const { spawnSync } = await import('node:child_process');
    const run = spawnSync('python3', ['-I', '-c', snippet, '', '', '', JSON.stringify({ u_attio: { url: 'https://mcp.attio.com/mcp' } }), 'u_'], { encoding: 'utf8' });
    assert.equal(run.status, 0, run.stderr);
    assert.deepEqual(JSON.parse(run.stdout), { google: { command: 'g' }, u_attio: { url: 'https://mcp.attio.com/mcp' } });
    // No prefix (no policy yet): the apps are left as they are.
    const untouched = spawnSync('python3', ['-I', '-c', snippet, '', '', '', '', ''], { encoding: 'utf8' });
    assert.deepEqual(JSON.parse(untouched.stdout), { google: { command: 'g' }, u_asana: { url: 'https://old' } });
  } finally {
    cronSync.setScheduledMcpAppsPolicy(baseAppPolicy);
  }
  assert.deepEqual(cronSync.scheduledJobToolsets({ owner: 'teammate@example.com' }), [...cronSync.scheduledBotToolsets(), 'no_mcp']);
});

for (const server of ['u_asana', 't_notes']) test('moving an approved automation to its app profile pauses the old shared job first: ' + server, async () => {
  resetCommands();
  const bot = stepBot(['Read tasks', 'Summarize']);
  bot.owner = 'owner@example.com';
  const automation = bot.automations[0];
  const old = { id: 'old-shared-job', name: cronSync.jobNameFor(bot, automation), enabled: true };
  setJobs([old]);
  const profile = require('./hermes-bot-profile').MIAOS_BOT_APPS_HERMES_PROFILE;
  fs.mkdirSync(path.join(hermesHome, 'profiles', profile), { recursive: true });
  try {
    cronSync.setScheduledMcpAppsPolicy({
      approvalStatus: () => 'valid',
      approvalStatusForJob: () => 'valid',
      approvedServers: (candidate, item) => candidate.id === bot.id && item.id === automation.id ? [server] : [],
      servers: () => ({ [server]: true }),
      serverPrefix: 'u_',
    });
    await cronSync.syncBotAutomation(bot);
    const raw = fs.readFileSync(commandLog, 'utf8').trim().split('\n').map((line) => JSON.parse(line));
    const cron = raw.filter((args) => args.includes('cron'));
    const pause = cron.findIndex((args) => args.includes('pause') && args.includes('old-shared-job'));
    const create = cron.findIndex((args) => args.includes('create') && args.includes(profile));
    const remove = cron.findIndex((args) => args.includes('remove') && args.includes('old-shared-job'));
    assert.ok(pause >= 0 && create > pause && remove > create, 'old job is paused before new one is created, then removed');
    assert.ok(cron[pause].includes('default'));
    assert.ok(cron[create].includes(profile));
    const restriction = readPythonCommands().find((args) => args[2] === 'replacement-id');
    assert.ok(restriction);
    assert.ok(JSON.parse(restriction[3]).includes(server));
    const guard = readAllPythonCommands().filter((args) => args[1] === cronSync.CRON_GUARD_SCRIPT);
    if (server === 't_notes') {
      const registry = path.join(hermesHome, 'profiles', profile, 'cron', 'jobs.json');
      fs.mkdirSync(path.dirname(registry), { recursive: true });
      const job = { id: 'replacement-id', name: cronSync.jobNameFor(bot, automation), enabled: true };
      const run = () => cronSync.runBotAutomationNow(bot, automation.id, { wakeServer: server });
      try {
        fs.writeFileSync(registry, JSON.stringify({ jobs: [job] }));
        assert.equal((await run()).status, 'off', 'stale job must not wake');
        job.enabled_toolsets = JSON.parse(restriction[3]);
        job.prompt = 'previously approved instructions';
        fs.writeFileSync(registry, JSON.stringify({ jobs: [job] }));
        assert.equal((await run()).status, 'off', 'stale instructions must not wake');
        job.prompt = cronSync.jobPromptFor(bot, automation);
        fs.writeFileSync(registry, JSON.stringify({ jobs: [job] }));
        assert.equal((await run()).status, 'started');
      } finally {
        fs.rmSync(registry, { force: true });
      }
      return;
    }
    assert.equal(guard.length, 1, 'the app profile gets its guards once');
    assert.equal(guard[0].at(-1), 'bot', 'the bot apps profile is also a bot chat profile, so its approvals stay off');
  } finally {
    cronSync.setScheduledMcpAppsPolicy(baseAppPolicy);
    setJobs([]);
  }
});

test('Google and an approved app remain available together; teammate jobs stay app-free', () => {
  try {
    cronSync.setScheduledMcpAppsPolicy({
      approvalStatus: (bot) => bot.owner === 'teammate@example.com' ? 'valid' : 'missing',
      approvalStatusForJob: () => 'valid',
      approvedServers: (bot, automation) => bot.owner === 'owner@example.com'
        ? automation.id === 'google-only' ? ['google'] : ['google', 'u_asana'] : [],
      servers: () => ({ google: true, u_asana: { url: 'https://mcp.example.test/asana' } }),
      serverPrefix: 'u_',
    });
    assert.deepEqual(cronSync.scheduledJobToolsets({ owner: 'owner@example.com' }, { id: 'daily' }),
      [...cronSync.scheduledBotToolsets(), 'google', 'u_asana']);
    assert.deepEqual(cronSync.scheduledJobToolsets({ owner: 'owner@example.com' }, { id: 'google-only' }),
      [...cronSync.scheduledBotToolsets(), 'google']);
    assert.deepEqual(cronSync.scheduledJobToolsets({ owner: 'teammate@example.com' }, { id: 'daily' }),
      [...cronSync.scheduledBotToolsets(), 'no_mcp']);
  } finally { cronSync.setScheduledMcpAppsPolicy(baseAppPolicy); }
});
