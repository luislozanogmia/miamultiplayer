'use strict';
const http = require('node:http');
const fs = require('node:fs');
const { serverName } = require('./mcp-apps');

// Separate, non-slug IDs cannot collide with user-added MCP servers.
// Only machine-managed sockets belong here, never values from a bot record.
function choices(links) {
  return links.flatMap(({ id, socket }) => {
    try {
      if (!fs.lstatSync(socket).isSocket()) return [];
    } catch {
      return [];
    }
    const server = 't_' + serverName(id).slice(2);
    return [
      { id: '@team:' + id, name: 'Team app · ' + id, socket, server },
      {
        id: '@wake:' + id,
        name: 'Team app · ' + id + ' · allow this app to start this automation when work is due',
        socket,
        server,
        wake: true,
      },
    ];
  });
}

function validSelection(ids) {
  // An app may never trigger a job with another app's authority.
  return !ids.some((id) => id.startsWith('@wake:')) || ids.length === 1;
}

function wait(socket, signal) {
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        socketPath: socket,
        method: 'POST',
        path: '/',
        agent: false,
        signal,
        headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
      },
      (res) => {
        let body = '';
        res.on('error', reject);
        res.on('data', (chunk) => {
          body += chunk;
          if (Buffer.byteLength(body) > 4096) {
            reject(Error('Oversized signal'));
            res.destroy();
          }
        });
        res.on('end', () => {
          try {
            const reply = JSON.parse(body);
            const value = reply.result?.structuredContent;
            if (
              res.statusCode !== 200 ||
              reply.jsonrpc !== '2.0' ||
              reply.id !== 1 ||
              reply.error ||
              reply.result?.isError ||
              typeof value?.ready !== 'boolean'
            )
              throw Error('Invalid signal');
            resolve(value.ready);
          } catch (e) {
            reject(e);
          }
        });
      },
    );
    req.on('error', reject);
    req.end(
      JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/call',
        params: { name: 'mia_wait_for_tasks', arguments: {} },
      }),
    );
  });
}

function approvedWorkers(bots, grantsFor) {
  const bySocket = new Map();
  for (const bot of bots) {
    if (bot.status === 'draft' || bot.archived) continue;
    for (const automation of bot.automations || []) {
      if (automation.enabled !== true) continue;
      const grant = grantsFor(bot, automation);
      if (grant.status !== 'valid' || grant.apps.length !== 1 || !grant.apps[0].wake) continue;
      const { socket, server } = grant.apps[0];
      // Fail closed on ambiguity. Never choose between two workflows.
      bySocket.set(socket, bySocket.has(socket) ? null : { bot, automation, socket, server });
    }
  }
  return [...bySocket.values()].filter(Boolean);
}

// One long poll per approved member-app pair. The ordinary schedule remains
// the recovery path. No app data or instructions enter the run-now call.
function dispatcher({ current, run, admission = require('./platform-admission').platformAdmission, listen = wait, now = Date.now }) {
  const pending = new Map(),
    retry = new Map();
  const key = (w) => JSON.stringify([w.bot.id, w.automation.id, w.socket]);
  async function check(worker, controller) {
    const socket = worker.socket;
    try {
      const ready = await listen(socket, AbortSignal.any([controller.signal, AbortSignal.timeout(27000)]));
      if (controller.signal.aborted || !ready) return;
      const fresh = current().find((other) => key(other) === key(worker));
      if (!fresh) return;
      retry.set(socket, now() + 60000);
      // Polling is idle. Only hold a maintenance lease during actual launch.
      const leave = admission.enter();
      try {
        await run(fresh.bot, fresh.automation.id, { wakeServer: fresh.server });
      } finally {
        leave();
      }
    } catch {
      // An unavailable app or unsupported protocol cannot start work.
      retry.set(socket, now() + 60000);
    } finally {
      pending.delete(socket);
    }
  }
  function tick() {
    let active;
    try {
      admission.assertAdmission();
      active = current();
    } catch {
      active = [];
    }
    for (const [socket, task] of pending) {
      if (!active.some((w) => key(w) === task.key)) task.controller.abort();
    }
    for (const worker of active) {
      const socket = worker.socket;
      if (pending.has(socket) || retry.get(socket) > now()) continue;
      const controller = new AbortController();
      pending.set(socket, { key: key(worker), controller });
      void check(worker, controller);
    }
  }
  return {
    tick,
    close() {
      for (const task of pending.values()) task.controller.abort();
    },
  };
}
module.exports = { choices, validSelection, approvedWorkers, dispatcher, wait };
