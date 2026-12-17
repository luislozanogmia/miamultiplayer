'use strict';

// A marketplace definition carries code and templates, never an installation's
// permissions, provider choice, run state or browser session.
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const scripts = require('./automation-script-steps');
const hash = (value) => crypto.createHash('sha256').update(value).digest('hex');
const FIELDS = ['id', 'name', 'prompt', 'goal', 'output', 'frequency', 'intervalMinutes', 'time', 'day', 'weekdaysOnly', 'utcOffsetMinutes', 'timezone', 'steps'];
function invalid(message) {
  const error = new Error(message);
  error.code = 'INVALID_AUTOMATION_PACKAGE';
  error.statusCode = 400;
  throw error;
}
function portableAutomation(value, index) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) invalid('Invalid automation template.');
  const result = { id: String(value.id || `automation-${index + 1}`), name: String(value.name || `Automation ${index + 1}`), frequency: 'none' };
  for (const key of FIELDS.filter((key) => key !== 'id')) if (value[key] !== undefined) result[key] = value[key];
  if (Array.isArray(result.steps)) result.steps = result.steps.map((step) => {
    const file = scripts.scriptOfStep(step);
    return file === null ? step : 'run: ' + file;
  });
  result.enabled = false;
  return result;
}
function safeScriptPath(file) {
  return typeof file === 'string' && file.startsWith('scripts/') && file.split('/').length <= 5
    && !scripts.scriptStepError('run: ' + file)
    && file.split('/').every((part) => !part.includes('..') && !part.endsWith('.')
      && !/^(con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(part));
}
function validatePackage(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value) || !Array.isArray(value.automations)
    || value.automations.length > 10 || !Array.isArray(value.automationFiles) || value.automationFiles.length > 50) invalid('Invalid automation package.');
  const ids = new Set(), referenced = new Set();
  const automations = value.automations.map((source, index) => {
    const a = portableAutomation(source, index);
    if (!/^[a-zA-Z0-9_-]{1,80}$/.test(a.id) || ids.has(a.id)) invalid('Automation template IDs must be unique.');
    ids.add(a.id);
    if (typeof a.name !== 'string' || !a.name.trim() || a.name.length > 80) invalid('Invalid automation template name.');
    for (const key of ['prompt', 'goal', 'output']) if (a[key] !== undefined && (typeof a[key] !== 'string' || a[key].length > 100000)) invalid('Invalid template text.');
    if (!['none', 'interval', 'daily', 'weekly', 'monthly'].includes(a.frequency)) invalid('Invalid template frequency.');
    if (a.frequency === 'interval' && (!Number.isInteger(a.intervalMinutes) || a.intervalMinutes < 1 || a.intervalMinutes > 1440 || a.intervalMinutes > 60 && a.intervalMinutes % 60 !== 0)) invalid('Invalid template interval.');
    if (a.time !== undefined && a.time !== '' && (typeof a.time !== 'string' || !/^([01]\d|2[0-3]):[0-5]\d$/.test(a.time))) invalid('Invalid template time.');
    if (a.day !== undefined && (typeof a.day !== 'string' || a.day.length > 80)) invalid('Invalid template day.');
    if (a.timezone !== undefined && (typeof a.timezone !== 'string' || a.timezone.length > 100)) invalid('Invalid template timezone.');
    if (a.utcOffsetMinutes !== undefined && (!Number.isInteger(a.utcOffsetMinutes) || a.utcOffsetMinutes < -840 || a.utcOffsetMinutes > 720)) invalid('Invalid template time zone.');
    if (a.weekdaysOnly !== undefined && typeof a.weekdaysOnly !== 'boolean') invalid('Invalid template weekdays.');
    if (a.steps !== undefined && (!Array.isArray(a.steps) || a.steps.length > 20 || a.steps.some((s) => typeof s !== 'string' || !s.trim() || s.length > 500))) invalid('Invalid template steps.');
    for (const step of a.steps || []) {
      const file = scripts.scriptOfStep(step);
      if (file === null) continue;
      if (!safeScriptPath(file)) invalid('Marketplace scripts must be under scripts/.');
      referenced.add(file);
    }
    return a;
  });
  let bytes = 0;
  const seen = new Set();
  const automationFiles = value.automationFiles.map((file) => {
    if (!file || !safeScriptPath(file.path)
      || typeof file.body !== 'string' || Buffer.byteLength(file.body) > 256 * 1024
      || !referenced.has(file.path) || seen.has(file.path.toLowerCase())) invalid('Invalid or unreferenced automation script.');
    seen.add(file.path.toLowerCase());
    bytes += Buffer.byteLength(file.body);
    return { path: file.path, body: file.body };
  });
  if (bytes > 1024 * 1024 || referenced.size !== automationFiles.length) invalid('Automation scripts are missing or too large.');
  return { automations, automationFiles };
}
function bundleAutomations(bot, directory) {
  const automations = (bot.automations || []).map((a, index) => portableAutomation({ ...a, id: a.templateId || a.id }, index));
  const files = new Set(automations.flatMap((a) => (a.steps || []).map(scripts.scriptOfStep).filter(Boolean)));
  const root = directory && fs.realpathSync(directory);
  const automationFiles = [...files].map((file) => {
    if (!root || !safeScriptPath(file)) invalid('Automation script cannot be shared.');
    const target = path.join(root, file);
    if (fs.realpathSync(target) !== target || !fs.lstatSync(target).isFile() || fs.statSync(target).size > 256 * 1024) invalid('Automation script cannot be shared.');
    return { path: file, body: fs.readFileSync(target, 'utf8') };
  });
  return validatePackage({ automations, automationFiles });
}
function importAutomations(record) {
  if (record.automationPackage === undefined) return null;
  const pkg = validatePackage(record.automationPackage);
  const digest = hash(JSON.stringify(pkg));
  const priorIds = new Set(record.marketAutomationIds || []);
  const existing = record.automations || [];
  const personal = existing.filter((a) => !priorIds.has(a.id));
  const managed = pkg.automations.map((template) => {
    const id = 'market-' + hash(template.id).slice(0, 24);
    if (personal.some((a) => a.id === id)) invalid('Automation ID conflicts with a personal automation.');
    const previous = existing.find((a) => priorIds.has(a.id) && a.id === id);
    // Replaying the identical package must not undo the owner's setup.
    if (previous && record.marketAutomationDigest === digest) return previous;
    // Keep local history/model and scheduling handles; replace only template
    // behavior. Hash pins are regenerated after the real files are installed.
    const local = { ...previous };
    for (const field of FIELDS) delete local[field];
    const next = { ...local, ...template, id, templateId: template.id, enabled: false };
    delete next.scriptPins;
    return next;
  });
  if (personal.length + managed.length > 10) invalid('The bot has no room for these automation templates.');
  record.automations = personal.concat(managed);
  record.marketAutomationIds = managed.map((a) => a.id);
  record.marketAutomationDigest = digest;
  record.automationPackage = pkg;
  return pkg;
}
module.exports = { portableAutomation, validatePackage, bundleAutomations, importAutomations, hash };
