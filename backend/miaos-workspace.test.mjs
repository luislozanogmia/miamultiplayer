import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const {
  DEFAULT_AGENTS,
  PAGE_ICON_RULE,
  listMiaFiles,
  miaFilePath,
  miaFilesDir,
  miaosWorkspacePromptContext,
  provisionMiaosWorkspace,
} = require('./miaos-workspace');

test('Mia provisions a private workspace AGENTS.md without overwriting user instructions', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'miaos-workspace-'));
  try {
    const first = provisionMiaosWorkspace({ workspaceDir: root });
    assert.equal(first.created, true);
    assert.equal(fs.statSync(root).mode & 0o777, 0o700);
    assert.equal(fs.statSync(first.agentsPath).mode & 0o777, 0o600);
    assert.equal(fs.readFileSync(first.agentsPath, 'utf8'), DEFAULT_AGENTS);

    const custom = '# Project-specific instructions\n\nUse the user\'s preferred format.\n';
    fs.writeFileSync(first.agentsPath, custom);
    const second = provisionMiaosWorkspace({ workspaceDir: root });
    assert.equal(second.created, false);
    assert.equal(fs.readFileSync(second.agentsPath, 'utf8'), custom);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('workspace prompt includes the active AGENTS.md path and content', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'miaos-workspace-prompt-'));
  try {
    const { agentsPath } = provisionMiaosWorkspace({ workspaceDir: root });
    fs.writeFileSync(agentsPath, '# Local rule\nKeep generated files here.\n');
    const prompt = miaosWorkspacePromptContext({ workspaceDir: root });
    assert.doesNotMatch(prompt, new RegExp(root.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
    assert.match(prompt, /terminal current directory is the app-owned local workspace/);
    assert.match(prompt, /Workspace instructions:/);
    assert.match(prompt, /Keep generated files here/);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('Mia is told to give every page it makes a tab icon inside the file', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'miaos-workspace-'));
  try {
    const context = miaosWorkspacePromptContext({ workspaceDir: root });
    assert.ok(context.includes(PAGE_ICON_RULE));
    assert.match(PAGE_ICON_RULE, /rel="icon"/);
    assert.match(PAGE_ICON_RULE, /LinkedIn/);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('bot turns carry the page icon rule too', () => {
  const server = fs.readFileSync(new URL('./server.js', import.meta.url), 'utf8');
  assert.equal((server.match(/agentSearchOnly \? '' : PAGE_ICON_RULE,/g) || []).length, 2);
});

test('Mia gets her own folder inside the Mia folder, as a default home and not a limit', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'miaos-workspace-'));
  try {
    provisionMiaosWorkspace({ workspaceDir: root });
    const own = miaFilesDir(root);
    assert.equal(own, path.join(root, 'Mia'));
    assert.equal(fs.statSync(own).isDirectory(), true);
    assert.equal(fs.statSync(own).mode & 0o777, 0o700);
    const prompt = miaosWorkspacePromptContext({ workspaceDir: root });
    assert.match(prompt, /Your own folder is \.\/Mia in the workspace/);
    assert.doesNotMatch(prompt, new RegExp(root.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
    assert.match(prompt, /not a limit/);
    assert.match(prompt, /When the person names another place/);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("Mia's folder lists real files newest first and serves only files inside it", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'miaos-workspace-'));
  const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'miaos-outside-'));
  try {
    provisionMiaosWorkspace({ workspaceDir: root });
    const own = miaFilesDir(root);
    fs.writeFileSync(path.join(own, 'report.md'), '# Report');
    fs.utimesSync(path.join(own, 'report.md'), 1000, 1000);
    fs.mkdirSync(path.join(own, 'Research'));
    fs.writeFileSync(path.join(own, 'Research', 'notes.html'), '<p>x</p>');
    fs.mkdirSync(path.join(own, 'Research', 'deep'));
    fs.writeFileSync(path.join(own, 'Research', 'deep', 'too-deep.txt'), 'x');
    fs.writeFileSync(path.join(own, '.hidden'), 'x');
    fs.writeFileSync(path.join(outside, 'secret.txt'), 'x');
    fs.symlinkSync(path.join(outside, 'secret.txt'), path.join(own, 'link.txt'));
    fs.symlinkSync(outside, path.join(own, 'linked-folder'));

    assert.deepEqual(listMiaFiles({ workspaceDir: root }).map(file => file.name), ['Research/notes.html', 'report.md']);
    assert.equal(miaFilePath('report.md', { workspaceDir: root }), path.join(own, 'report.md'));
    assert.equal(miaFilePath('Research/notes.html', { workspaceDir: root }), path.join(own, 'Research', 'notes.html'));
    for (const name of ['../AGENTS.md', 'link.txt', 'linked-folder/secret.txt', '.hidden', 'Research/deep/too-deep.txt', '/etc/passwd', 'missing.md', '']) {
      assert.equal(miaFilePath(name, { workspaceDir: root }), '', name);
    }
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
    fs.rmSync(outside, { recursive: true, force: true });
  }
});
