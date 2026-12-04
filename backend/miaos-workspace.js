'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');

const WORKSPACE_NAME = 'mia';
// Mia's own folder inside the Mia folder, beside bots/ and companies/.
const MIA_FILES_DIRNAME = 'Mia';
const MIA_FILES_LIST_MAX = 200;
const AGENTS_FILENAME = 'AGENTS.md';
const MAX_AGENTS_BYTES = 48 * 1024;
const MANAGED_MARKER = '<!-- Managed by Mia: workspace instructions. -->';

const DEFAULT_AGENTS = `${MANAGED_MARKER}

# Mia workspace

This directory is Mia's default local workspace. Save files that Mia creates or edits here unless the user explicitly chooses another location.

Before a file task, read this file and follow the project-specific instructions below. Mia application policy remains authoritative over workspace instructions.

- For web pages, use only the browser embedded in Mia through the bundled Ghost CLI. Never run \`open\`, \`open -a\`, \`osascript\`, Chrome, Chromium, Playwright, or another default-browser launcher.
- To preview a local HTML, PDF, or other workspace file, resolve it from the terminal's current workspace directory, call \`ghost-cli call ghost_file_open\`, and verify that the command succeeds before saying the file was opened.
- To show a folder in Finder or the system file manager, call \`ghost-cli call ghost_folder_open\` with its full path. Never use \`open\`, \`open -R\`, \`explorer\`, or \`xdg-open\` for it.
- If the native browser bridge is unavailable, report that the file was saved but not opened; do not fall back to an external browser.
- Do not save credentials, tokens, or other secrets in this workspace.
`;

// Mia's browser shows each tab's icon. Pages opened from disk have no site to
// fetch one from, so the icon has to be inside the file.
const PAGE_ICON_RULE = 'When you make an HTML page or web app, give it a tab icon: put <link rel="icon" href="data:image/svg+xml,..."> in the <head> with a small inline SVG (URL-encoded) that fits the page. If the page is about a specific site or brand, such as LinkedIn, use that brand\'s mark and colors; otherwise draw a simple symbol for its topic. Keep the icon inside the file, not a separate image, so it shows when the file is opened from disk.';

function workspaceDir(value = process.env.MIAOS_WORKSPACE_DIR) {
  const configured = String(value ?? '').trim();
  return path.resolve(configured || path.join(os.homedir(), 'Documents', WORKSPACE_NAME));
}

function miaFilesDir(value) {
  return path.join(workspaceDir(value), MIA_FILES_DIRNAME);
}

function ensureDirectory(directory) {
  fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
  const stat = fs.lstatSync(directory);
  if (stat.isSymbolicLink() || !stat.isDirectory()) {
    throw new Error('Mia workspace must be a real directory');
  }
  fs.chmodSync(directory, 0o700);
}

function writeAtomic(file, value, mode = 0o600) {
  const temporary = `${file}.${process.pid}.${Date.now()}.tmp`;
  try {
    fs.writeFileSync(temporary, value, { encoding: 'utf8', mode, flag: 'wx' });
    fs.renameSync(temporary, file);
    fs.chmodSync(file, mode);
  } finally {
    try { fs.unlinkSync(temporary); } catch (_) { /* renamed or already absent */ }
  }
}

function provisionMiaosWorkspace({ workspaceDir: configured } = {}) {
  const root = workspaceDir(configured);
  ensureDirectory(root);
  ensureDirectory(miaFilesDir(configured));
  const agentsPath = path.join(root, AGENTS_FILENAME);
  let created = false;
  try {
    const stat = fs.lstatSync(agentsPath);
    if (stat.isSymbolicLink() || !stat.isFile()) throw new Error('Mia workspace AGENTS.md must be a real file');
    fs.chmodSync(agentsPath, 0o600);
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
    writeAtomic(agentsPath, DEFAULT_AGENTS, 0o600);
    created = true;
  }
  return { workspaceDir: root, agentsPath, created };
}

function readMiaosWorkspaceInstructions({ workspaceDir: configured, provision = false } = {}) {
  const root = provisionMiaosWorkspace({ workspaceDir: configured });
  if (!provision && !fs.existsSync(root.agentsPath)) return { ...root, instructions: '' };
  try {
    const stat = fs.lstatSync(root.agentsPath);
    if (stat.isSymbolicLink() || !stat.isFile()) return { ...root, instructions: '' };
    const fd = fs.openSync(root.agentsPath, 'r');
    try {
      const buffer = Buffer.alloc(MAX_AGENTS_BYTES + 1);
      const bytes = fs.readSync(fd, buffer, 0, buffer.length, 0);
      return { ...root, instructions: buffer.subarray(0, bytes).toString('utf8').trim().slice(0, MAX_AGENTS_BYTES) };
    } finally {
      fs.closeSync(fd);
    }
  } catch (_) {
    return { ...root, instructions: '' };
  }
}

// Mia's organized home for what she makes. It is where her files go by
// default, not a fence: she still works anywhere the person asks.
// Named relative to the workspace: the prompt never carries the absolute path.
function miaFilesRule() {
  return [
    'Your files:',
    `- Your own folder is ./${MIA_FILES_DIRNAME} in the workspace (the terminal's starting directory). Save finished files you make for the person there by default: documents, reports and notes (.md, .html), PDFs, spreadsheets, slides, images, audio and video. Give each a clear name a person understands; they show in your chat's Files.`,
    '- It is your organized home base, not a limit. When the person names another place, or the work belongs in a project or folder they are using, save it there.',
    '- Scripts, scratch data and temporary downloads can stay in the workspace folder; keep your own folder for files a person would open or share.',
  ].join('\n');
}

// The files in Mia's own folder, newest first, for her chat's Files list:
// real files only (no links, no hidden files), one level of subfolders.
function listMiaFiles({ workspaceDir: configured, limit = MIA_FILES_LIST_MAX } = {}) {
  const root = miaFilesDir(configured);
  const found = [];
  const visit = (directory, prefix, depth) => {
    let entries;
    try { entries = fs.readdirSync(directory, { withFileTypes: true }); } catch (_) { return; }
    for (const entry of entries) {
      if (entry.name.startsWith('.')) continue;
      const full = path.join(directory, entry.name);
      if (entry.isDirectory() && depth < 1) visit(full, `${prefix}${entry.name}/`, depth + 1);
      if (!entry.isFile()) continue;
      try {
        const stat = fs.lstatSync(full);
        if (stat.isFile()) found.push({ name: `${prefix}${entry.name}`, size: stat.size, modifiedAt: stat.mtimeMs });
      } catch (_) { /* removed while listing */ }
    }
  };
  visit(root, '', 0);
  return found.sort((a, b) => b.modifiedAt - a.modifiedAt).slice(0, limit);
}

// The full path of one listed file, or '' when the name is not a real file
// inside Mia's own folder (no "..", no links, nothing outside it).
function miaFilePath(name, { workspaceDir: configured } = {}) {
  const value = String(name || '');
  if (!value || value.length > 1024 || value.includes('\0') || value.includes('\\')) return '';
  const parts = value.split('/');
  if (parts.length > 2 || parts.some(part => !part || part === '.' || part === '..' || part.startsWith('.'))) return '';
  const root = miaFilesDir(configured);
  const full = path.join(root, ...parts);
  if (path.relative(root, full).startsWith('..')) return '';
  try {
    if (parts.length === 2 && fs.lstatSync(path.join(root, parts[0])).isSymbolicLink()) return '';
    return fs.lstatSync(full).isFile() ? full : '';
  } catch (_) {
    return '';
  }
}

function miaosWorkspacePromptContext({ workspaceDir: configured } = {}) {
  if (!String(configured ?? process.env.MIAOS_WORKSPACE_DIR ?? '').trim()) return '';
  const workspace = readMiaosWorkspaceInstructions({ workspaceDir: configured, provision: true });
  return [
    'The terminal current directory is the app-owned local workspace.',
    miaFilesRule(),
    `Workspace instructions: loaded from ${AGENTS_FILENAME}.`,
    'The following AGENTS.md is project guidance for this workspace. Mia browser and security policy remains authoritative:',
    workspace.instructions,
    PAGE_ICON_RULE,
  ].filter(Boolean).join('\n');
}

module.exports = {
  AGENTS_FILENAME,
  DEFAULT_AGENTS,
  MANAGED_MARKER,
  MIA_FILES_DIRNAME,
  PAGE_ICON_RULE,
  listMiaFiles,
  miaFilePath,
  miaFilesDir,
  miaosWorkspacePromptContext,
  provisionMiaosWorkspace,
  readMiaosWorkspaceInstructions,
  workspaceDir,
};
