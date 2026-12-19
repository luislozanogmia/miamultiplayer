'use strict';
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const crypto = require('node:crypto');
const { spawn } = require('node:child_process');
const { discover, publicSuite } = require('../registry/manifest.cjs');
const MAX_OUTPUT = 128 * 1024;
function live(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}
function revisionInfo(cwd) {
  const { spawnSync } = require('node:child_process');
  const options = {
    cwd,
    encoding: 'utf8',
    env: { PATH: process.env.PATH, HOME: os.homedir(), GIT_OPTIONAL_LOCKS: '0' },
  };
  const sha = spawnSync('git', ['rev-parse', '--short', 'HEAD'], options).stdout?.trim() || 'unknown';
  const dirty = !!spawnSync(
    'git',
    ['status', '--porcelain', '--untracked-files=normal'],
    options,
  ).stdout?.trim();
  return { revision: sha + (dirty ? '+dirty' : ''), dirty };
}
function sourceDirectory(suite) {
  return suite.base && suite.files?.length
    ? path.dirname(path.resolve(suite.base, suite.files[0]))
    : suite.command.cwd;
}
class Lab {
  constructor({ root, stateDir, sdkRoot, timeoutMs = 120000 } = {}) {
    this.root = root;
    this.sdkRoot = sdkRoot;
    this.timeoutMs = timeoutMs;
    this.stateDir =
      stateDir ||
      process.env.MIA_LAB_STATE_DIR ||
      path.join(
        os.homedir(),
        '.local/state/mia-lab',
        crypto.createHash('sha256').update(root).digest('hex').slice(0, 12),
      );
    fs.mkdirSync(this.stateDir, { recursive: true, mode: 0o700 });
    this.lock = path.join(this.stateDir, 'execution.lock');
    this.active = false;
    this.revision = revisionInfo(root).revision;
  }
  suites() {
    return discover({ root: this.root, sdkRoot: this.sdkRoot });
  }
  save(run) {
    const target = path.join(this.stateDir, run.id + '.json');
    const temporary = target + '.' + process.pid + '.tmp';
    fs.writeFileSync(temporary, JSON.stringify(run), { mode: 0o600 });
    fs.renameSync(temporary, target);
  }
  runs() {
    return fs
      .readdirSync(this.stateDir)
      .filter((name) => /^[a-f0-9-]+\.json$/.test(name))
      .flatMap((name) => {
        try {
          const run = JSON.parse(fs.readFileSync(path.join(this.stateDir, name), 'utf8'));
          if (['queued', 'running'].includes(run.status) && !live(run.processId)) {
            run.status = 'interrupted';
            run.finishedAt = new Date().toISOString();
            run.summary = 'Runner exited before completion.';
            this.save(run);
          }
          return [run];
        } catch {
          return [];
        }
      })
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt))
      .slice(0, 100);
  }
  state() {
    const runs = this.runs();
    const suites = this.suites().map((s) => {
      const last = runs.find((r) => r.suiteId === s.id);
      return { ...publicSuite(s), status: s.runnable && last ? last.status : s.status };
    });
    return {
      suites,
      runs: runs.map(({ output, results, processId, ...run }) => run),
      revision: revisionInfo(this.root).revision,
    };
  }
  acquire() {
    try {
      const fd = fs.openSync(this.lock, 'wx', 0o600);
      fs.writeFileSync(fd, String(process.pid));
      fs.closeSync(fd);
    } catch (error) {
      if (error.code !== 'EEXIST') throw error;
      let pid;
      try {
        pid = Number(fs.readFileSync(this.lock, 'utf8'));
      } catch {}
      if (pid && !live(pid)) {
        fs.unlinkSync(this.lock);
        return this.acquire();
      }
      throw Object.assign(new Error('A suite batch is already running.'), { statusCode: 409 });
    }
  }
  enqueue(ids) {
    if (
      !Array.isArray(ids) ||
      !ids.length ||
      ids.length > 96 ||
      ids.some((id) => typeof id !== 'string') ||
      new Set(ids).size !== ids.length
    )
      throw Object.assign(new Error('suiteIds must contain 1–96 unique suite IDs.'), { statusCode: 400 });
    const suites = this.suites();
    const selected = ids.map((id) => {
      const suite = suites.find((s) => s.id === id);
      if (!suite || !suite.runnable)
        throw Object.assign(new Error(suite ? suite.reason : 'Unknown suite ID: ' + id), { statusCode: 400 });
      return suite;
    });
    this.acquire();
    this.active = true;
    this.revision = revisionInfo(this.root).revision;
    const runs = selected.map((suite) => ({
      id: crypto.randomUUID(),
      suiteId: suite.id,
      status: 'queued',
      createdAt: new Date().toISOString(),
      startedAt: null,
      finishedAt: null,
      passed: 0,
      failed: 0,
      skipped: 0,
      durationMs: null,
      tests: 0,
      summary: 'Waiting for the local runner.',
      revision: this.revision,
      sourceRevision: revisionInfo(sourceDirectory(suite)),
      processId: process.pid,
      output: '',
    }));
    try {
      for (const run of runs) this.save(run);
    } catch (error) {
      fs.unlinkSync(this.lock);
      this.active = false;
      throw error;
    }
    this.pending = (async () => {
      try {
        for (let i = 0; i < runs.length; i++) await this.execute(selected[i], runs[i]);
      } finally {
        fs.unlinkSync(this.lock);
        this.active = false;
      }
    })();
    return runs.map(({ output, processId, ...run }) => ({ ...run }));
  }
  async execute(suite, run) {
    const started = Date.now();
    run.revision = revisionInfo(this.root).revision;
    run.sourceRevision = revisionInfo(sourceDirectory(suite));
    run.status = 'running';
    run.startedAt = new Date().toISOString();
    run.summary = 'Running local checks.';
    this.save(run);
    const env = {
      PATH: process.env.PATH || '/usr/bin:/bin',
      HOME: fs.mkdtempSync(path.join(os.tmpdir(), 'mia-lab-home-')),
      LANG: 'C.UTF-8',
      NO_COLOR: '1',
      CI: '1',
      TMPDIR: os.tmpdir(),
    };
    env.NODE_PATH = [
      path.join(this.root, 'backend/node_modules'),
      path.join(this.root, 'macos/node_modules'),
    ].join(path.delimiter);
    if (suite.pytest)
      env.PLAYWRIGHT_BROWSERS_PATH =
        process.env.PLAYWRIGHT_BROWSERS_PATH || path.join(os.homedir(), '.cache', 'ms-playwright');
    if (process.platform === 'win32') {
      for (const key of ['SystemRoot', 'TEMP', 'TMP', 'LOCALAPPDATA', 'ComSpec', 'PATHEXT'])
        if (process.env[key]) env[key] = process.env[key];
    }
    if (suite.hermes) env.MIA_TEST_HERMES_SOURCE = suite.hermes;
    if (suite.id === 'checks-machines-lab' && process.env.MIA_LAB_UI_TEST === '1') env.MIA_LAB_UI_TEST = '1';
    if (suite.id === 'browser-capture') {
      env.MIA_SOURCE_DISPLAY = process.env.MIA_SOURCE_DISPLAY;
      env.MIA_SOURCE_AUTH = process.env.MIA_SOURCE_AUTH;
    }
    if (suite.id === 'broker-smoke') env.PYTHONPATH = suite.hermes;
    if (suite.experience) env.MIA_VIEWER_URL = process.env.MIA_VIEWER_URL;
    await new Promise((resolve) => {
      let child,
        timer,
        killTimer,
        finished = false,
        timedOut = false,
        summaryOutput = '';
      const finish = (code, error) => {
        if (finished) return;
        finished = true;
        clearTimeout(timer);
        clearTimeout(killTimer);
        run.durationMs = Date.now() - started;
        run.finishedAt = new Date().toISOString();
        run.exitCode = code;
        run.status = timedOut ? 'timed-out' : code === 0 && !error ? 'passed' : 'failed';
        const count = (name) =>
          Number(summaryOutput.match(new RegExp('^# ' + name + ' (\\d+)', 'm'))?.[1] || 0);
        run.passed = count('pass');
        run.failed = count('fail');
        run.skipped = count('skipped');
        if (suite.report) {
          try {
            run.results = JSON.parse(run.output);
            run.passed = run.results.filter((row) => row.summary.pass).length;
            run.failed = run.results.length - run.passed;
          } catch {}
        }
        const py = summaryOutput.match(/Ran (\d+) tests?/);
        if (py) {
          const countField = (key) =>
            Number(summaryOutput.match(new RegExp('(?:^|[, (])' + key + '=(\\d+)'))?.[1] || 0);
          run.failed = countField('failures') + countField('errors');
          run.skipped = countField('skipped');
          run.passed = Math.max(0, Number(py[1]) - run.failed - run.skipped);
        }
        if (suite.pytest) {
          const last = summaryOutput.trim().split('\n').at(-1);
          const total = (key) => Number(last.match(new RegExp('(\\d+) ' + key))?.[1] || 0);
          run.passed = total('passed');
          run.failed = total('failed') + total('error');
          run.skipped = total('skipped');
        }
        run.tests = count('tests') || (py ? Number(py[1]) : run.passed + run.failed + run.skipped);
        // Assertion scripts and native smoke checks return one exit status instead of TAP.
        if (
          !run.tests &&
          !suite.report &&
          !suite.pytest &&
          !suite.prefix?.includes('--test') &&
          !timedOut &&
          !error
        ) {
          run.tests = 1;
          if (code === 0) run.passed = 1;
          else run.failed = 1;
        }
        run.summary = timedOut
          ? 'Stopped after the local time limit.'
          : error
            ? 'Could not start the test runtime: ' + error.code
            : code === 0
              ? 'Checks passed.'
              : 'Checks failed; inspect the run output.';
        if (run.outputTruncated) run.summary += ' Output was truncated.';
        try {
          fs.rmSync(env.HOME, { recursive: true, force: true });
        } catch {
          run.summary += ' Temporary profile cleanup failed.';
        }
        this.save(run);
        resolve();
      };
      try {
        child = spawn(suite.command.executable, suite.command.args, {
          cwd: suite.command.cwd,
          env,
          shell: false,
          detached: process.platform !== 'win32',
          stdio: ['ignore', 'pipe', 'pipe'],
        });
      } catch (error) {
        finish(null, error);
        return;
      }
      const collect = (chunk) => {
        summaryOutput = (summaryOutput + chunk.toString('utf8')).slice(-16384);
        run.output += chunk.toString('utf8');
        if (Buffer.byteLength(run.output) > MAX_OUTPUT) {
          run.output = Buffer.from(run.output)
            .subarray(-MAX_OUTPUT + 3)
            .toString('utf8');
          run.outputTruncated = true;
        }
        this.save(run);
      };
      child.stdout.on('data', collect);
      child.stderr.on('data', collect);
      child.once('error', (error) => finish(null, error));
      child.once('close', (code) => finish(code));
      const signal = (sig) => {
        if (!Number.isInteger(child.pid) || child.pid <= 0) return;
        try {
          if (process.platform !== 'win32') process.kill(-child.pid, sig);
          else child.kill(sig);
        } catch {}
      };
      timer = setTimeout(() => {
        timedOut = true;
        signal('SIGTERM');
        killTimer = setTimeout(() => signal('SIGKILL'), 1500);
      }, this.timeoutMs);
    });
  }
}
module.exports = { Lab, MAX_OUTPUT };
