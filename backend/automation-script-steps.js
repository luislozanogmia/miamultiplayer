'use strict';

// Script steps. An automation step written "run: <file>" names a script in
// the bot's own folder. During a run Mia's report_step tool runs that file
// itself and records the step from its exit code, so the result does not
// depend on what the model chooses to do. Mia runs only the script that was
// there when the automation was saved: each script step is pinned to its
// file's SHA-256 here, and a file changed since then is refused at run time.
// Pins are always worked out by Mia, never read from a request.

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

const SCRIPT_STEP = /^run:\s*(\S.*)$/i;
// Up to five folders deep, no hidden or parent segments, a known kind of file.
const SCRIPT_PATH = /^[A-Za-z0-9_][A-Za-z0-9._-]*(?:\/[A-Za-z0-9_][A-Za-z0-9._-]*){0,5}\.(?:sh|py|js|mjs)$/;
const MAX_SCRIPT_PATH = 200;
const MAX_SCRIPT_BYTES = 256 * 1024;
const SCRIPT_STEP_RULE = 'a script step is "run: <file>", a .sh, .py, .js or .mjs file in the bot\'s folder, with nothing after the file name';

// The file a step runs, or null when the step is ordinary text.
function scriptOfStep(step) {
  const match = SCRIPT_STEP.exec(String(step || '').trim());
  return match ? match[1].trim() : null;
}

function scriptStepError(step) {
  const file = scriptOfStep(step);
  if (file === null) return null;
  return file.length <= MAX_SCRIPT_PATH && SCRIPT_PATH.test(file) ? null : SCRIPT_STEP_RULE;
}

function automationSteps(automation) {
  const steps = automation && Array.isArray(automation.steps) ? automation.steps : [];
  return steps.map((step) => String(step || '').trim()).filter(Boolean);
}

// The SHA-256 of a script inside the bot's folder, or null when it is not a
// plain file there.
function scriptHash(directory, file) {
  try {
    const root = fs.realpathSync(directory);
    const target = path.join(root, ...file.split('/'));
    const stat = fs.lstatSync(target);
    if (!stat.isFile() || stat.size > MAX_SCRIPT_BYTES) return null;
    if (fs.realpathSync(target) !== target) return null;
    return crypto.createHash('sha256').update(fs.readFileSync(target)).digest('hex');
  } catch (_) {
    return null;
  }
}

// Sets automation.scriptPins ({ "<step number>": { path, sha256 } }) from the
// files in the bot's folder. With `previous`, an automation whose steps did
// not change keeps the pins it had, so a save that only renames or pauses it
// does not accept a script edited since.
function pinScriptSteps(automation, directory, previous) {
  const steps = automationSteps(automation);
  const earlier = previous && previous.scriptPins && typeof previous.scriptPins === 'object'
    && JSON.stringify(automationSteps(previous)) === JSON.stringify(steps) ? previous.scriptPins : null;
  const pins = {};
  steps.forEach((step, index) => {
    const file = scriptOfStep(step);
    if (!file || scriptStepError(step)) return;
    const kept = earlier && earlier[index + 1];
    const sha256 = earlier
      ? (kept && kept.path === file && /^[a-f0-9]{64}$/.test(String(kept.sha256)) ? kept.sha256 : null)
      : (directory ? scriptHash(directory, file) : null);
    if (sha256) pins[index + 1] = { path: file, sha256 };
  });
  if (Object.keys(pins).length) automation.scriptPins = pins;
  else delete automation.scriptPins;
  return automation;
}

// What the run's step tool needs: { "<step number>": { path, sha256 } } for
// every script step. A step with no valid pin gets an empty hash, which the
// tool refuses to run.
function scriptsForRun(automation) {
  const pins = automation && automation.scriptPins && typeof automation.scriptPins === 'object' ? automation.scriptPins : {};
  const scripts = {};
  automationSteps(automation).forEach((step, index) => {
    const file = scriptOfStep(step);
    if (!file) return;
    const pin = pins[index + 1];
    const valid = !scriptStepError(step) && pin && pin.path === file && /^[a-f0-9]{64}$/.test(String(pin.sha256));
    scripts[index + 1] = { path: file, sha256: valid ? pin.sha256 : '' };
  });
  return scripts;
}

module.exports = { SCRIPT_STEP_RULE, pinScriptSteps, scriptOfStep, scriptStepError, scriptsForRun };
