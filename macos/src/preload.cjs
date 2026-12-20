"use strict";

const { contextBridge, ipcRenderer } = require("electron");

// Keep the desktop bridge intentionally tiny. The Mia renderer receives no
// Node.js access and no raw IPC object; it can only ask the main process to
// retry the local connection when the backend was unavailable at startup.
contextBridge.exposeInMainWorld("miaDesktop", {
  browserDisplay: process.argv.includes("--mia-browser-display"),
  onOpenSettings: (callback) => {
    const listener = () => callback();
    ipcRenderer.on("miaos-open-settings", listener);
    return () => ipcRenderer.removeListener("miaos-open-settings", listener);
  },
  version: () => ipcRenderer.sendSync("mia-version"),
  ready: () => ipcRenderer.send("miaos-renderer-ready"),
  hydrated: () => ipcRenderer.send("miaos-renderer-hydrated"),
  retryConnection: () => ipcRenderer.invoke("miaos-retry-connection"),
  // A new version being downloaded: its progress, and the restart that installs it.
  updates: {
    state: () => ipcRenderer.invoke("miaos-update", "state"),
    install: () => ipcRenderer.invoke("miaos-update", "install"),
    onState: callback => {
      const listener = (_event, state) => callback(state);
      ipcRenderer.on("miaos-update-state", listener);
      return () => ipcRenderer.removeListener("miaos-update-state", listener);
    },
  },
  claudeCode: {
    status: () => ipcRenderer.sendSync("miaos-claude-code-status"),
    install: () => ipcRenderer.invoke("miaos-claude-code-install"),
  },
  openGoogleWorkspaceAuth: (url, proof) => ipcRenderer.invoke("miaos-google-workspace-auth-open", { url, proof }),
  openMcpAppAuth: (url, proof) => ipcRenderer.invoke("miaos-mcp-app-auth-open", { url, proof }),
  accounts: {
    list: () => ipcRenderer.invoke("miaos-accounts", "list"),
    add: () => ipcRenderer.invoke("miaos-accounts", "add"),
    switchTo: id => ipcRenderer.invoke("miaos-accounts", "switch", { id }),
    takeNotice: () => ipcRenderer.invoke("miaos-accounts", "notice"),
    route: token => ipcRenderer.invoke("miaos-accounts", "route", { token }),
    confirmed: (token, profile) => ipcRenderer.invoke("miaos-accounts", "confirmed", { token, email: profile.email, name: profile.name }),
    openOther: (token, conflict) => ipcRenderer.invoke("miaos-accounts", "other", { token, ...conflict }),
  },
  auth: {
    status: () => ipcRenderer.invoke("miaos-clerk-auth", "status"),
    startGoogle: () => ipcRenderer.invoke("miaos-clerk-auth", "google"),
    startEmail: email => ipcRenderer.invoke("miaos-clerk-auth", "email", email),
    verifyEmail: code => ipcRenderer.invoke("miaos-clerk-auth", "verify", code),
    completeSignUp: details => ipcRenderer.invoke("miaos-clerk-auth", "signUpDetails", details),
    getSessionToken: () => ipcRenderer.invoke("miaos-clerk-auth", "token"),
    signOut: () => ipcRenderer.invoke("miaos-clerk-auth", "signOut"),
    cancel: () => ipcRenderer.invoke("miaos-clerk-auth", "cancel"),
    onState: callback => {
      const listener = (_event, state) => callback(state);
      ipcRenderer.on("miaos-clerk-state", listener);
      return () => ipcRenderer.removeListener("miaos-clerk-state", listener);
    },
  },
  artifact: {
    open: (url) => ipcRenderer.invoke("miaos-artifact-open", url),
  },
  // Apps run in a sandboxed native view over the page's pane (app-sandbox.cjs).
  apps: {
    open: (source) => ipcRenderer.invoke("miaos-app-pane", { ...source, action: "open" }),
    layout: (key, bounds) => ipcRenderer.invoke("miaos-app-pane", { action: "layout", key, bounds }),
    reload: (key) => ipcRenderer.invoke("miaos-app-pane", { action: "reload", key }),
    close: (key) => ipcRenderer.invoke("miaos-app-pane", { action: "close", key }),
    onState: (callback) => {
      const listener = (_event, state) => callback(state);
      ipcRenderer.on("miaos-app-state", listener);
      return () => ipcRenderer.removeListener("miaos-app-state", listener);
    },
  },
  notifications: {
    // Resolves "shown", "blocked" (macOS said no), "pending" (still asking),
    // "failed" or "unsupported".
    show: (payload) => ipcRenderer.invoke("miaos-notification-show", payload),
    openSettings: () => ipcRenderer.invoke("miaos-notification-settings"),
    setBadge: (count) => ipcRenderer.invoke("miaos-notification-badge", count),
    onClick: (callback) => {
      const listener = (_event, tag) => callback(tag);
      ipcRenderer.on("miaos-notification-click", listener);
      return () => ipcRenderer.removeListener("miaos-notification-click", listener);
    },
  },
  reset: {
    // After a clean slate the renderer asks the shell to drop Electron
    // storage and relaunch the whole app. Resolves false when refused.
    relaunch: () => ipcRenderer.invoke("miaos-reset-relaunch"),
  },
  defaultBrowser: {
    // Both resolve { http, https } — the shell's actual current
    // registration state, never an optimistic guess.
    get: () => ipcRenderer.invoke("miaos-default-browser-get"),
    set: () => ipcRenderer.invoke("miaos-default-browser-set"),
  },
  state: {
    get: (key) => ipcRenderer.sendSync("miaos-state-get", key),
    set: (key, value) => ipcRenderer.send("miaos-state-set", key, value),
  },
  browser: {
    command: (command) => ipcRenderer.invoke("miaos-browser-command", command),
    // Authorizes the in-app browser to load one Mia chat attachment preview.
    // Resolves { ok: true, url } to navigate to, or { ok: false, error }.
    prepareAttachment: (url) => ipcRenderer.invoke("miaos-browser-attachment-prepare", url),
    // Top visited-URL entries for the URL-bar autocomplete dropdown, ranked
    // by recency-weighted visit frequency. Resolves
    // { history: [{ url, title, count, lastVisit }, ...] } (most relevant
    // first, capped at `limit`, default/max 20/200). Local-only state; never
    // sent anywhere but this renderer.
    history: (limit) => ipcRenderer.invoke("miaos-browser-command", { action: "history", limit }),
    historyRemove: (url, limit) => ipcRenderer.invoke("miaos-browser-command", { action: "historyRemove", url, limit }),
    onState: (callback) => {
      const listener = (_event, state) => callback(state);
      ipcRenderer.on("miaos-browser-state", listener);
      return () => ipcRenderer.removeListener("miaos-browser-state", listener);
    },
    onFocus: (callback) => {
      const listener = () => callback();
      ipcRenderer.on("miaos-browser-focus", listener);
      return () => ipcRenderer.removeListener("miaos-browser-focus", listener);
    },
    onOpen: (callback) => {
      const listener = (_event, action) => callback(action);
      ipcRenderer.on("miaos-browser-open", listener);
      return () => ipcRenderer.removeListener("miaos-browser-open", listener);
    },
    onLayoutRequest: (callback) => {
      const listener = () => callback();
      ipcRenderer.on("miaos-browser-layout-request", listener);
      return () => ipcRenderer.removeListener("miaos-browser-layout-request", listener);
    },
    onFind: (callback) => {
      const listener = () => callback();
      ipcRenderer.on("miaos-browser-find", listener);
      return () => ipcRenderer.removeListener("miaos-browser-find", listener);
    },
    onFindResult: (callback) => {
      const listener = (_event, result) => callback(result);
      ipcRenderer.on("miaos-browser-find-result", listener);
      return () => ipcRenderer.removeListener("miaos-browser-find-result", listener);
    },
    // Asks the tab strip to start editing a tab group's name.
    onGroupEdit: (callback) => {
      const listener = (_event, payload) => callback(payload);
      ipcRenderer.on("miaos-browser-group-edit", listener);
      return () => ipcRenderer.removeListener("miaos-browser-group-edit", listener);
    },
    // A tab's menu saved a page, or asks for its address to be saved as an app.
    onPageSaved: (callback) => {
      const listener = (_event, payload) => callback(payload);
      ipcRenderer.on("miaos-browser-page-saved", listener);
      return () => ipcRenderer.removeListener("miaos-browser-page-saved", listener);
    },
    // { action: "choose", groupId } opens a group's bot picker;
    // { action: "stop", botId } stops a bot that just lost its group.
    onGroupBot: (callback) => {
      const listener = (_event, payload) => callback(payload);
      ipcRenderer.on("miaos-browser-group-bot", listener);
      return () => ipcRenderer.removeListener("miaos-browser-group-bot", listener);
    },
  },
});
