'use strict';

// The commands Hermes runs on an agent's session.
const SLASH_COMMANDS = Object.freeze(['goal', 'loop', 'compact', 'compress']);

// "/goal …" in an agent's own chat, or "@bot1 @bot2 /goal …" anywhere: the
// tags before the command say who runs it, and each runs the same command.
// -> { tags, name, arg } or null.
function parseSlashCommandText(text) {
  const match = /^((?:@[^/\n]*?\s+)?)\/([a-z]+)(?:\s+([\s\S]*))?$/i.exec(String(text || '').trim());
  if (!match || !SLASH_COMMANDS.includes(match[2].toLowerCase())) return null;
  return { tags: match[1].trim(), name: match[2].toLowerCase(), arg: String(match[3] || '').trim() };
}

module.exports = { SLASH_COMMANDS, parseSlashCommandText };
