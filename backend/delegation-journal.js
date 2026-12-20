"use strict";
const fs = require("node:fs");
const path = require("node:path");
const { DatabaseSync } = require("node:sqlite");
function receipt(value) {
  const valid = (id) =>
    typeof id === "string" && /^[A-Za-z0-9_-]{1,200}$/.test(id);
  if (!valid(value?.draftId) || !valid(value?.messageId)) return null;
  return { draftId: value.draftId, messageId: value.messageId };
}
function minimizeLegacyResults(db) {
  db.exec("BEGIN IMMEDIATE");
  try {
    if (db.prepare("PRAGMA user_version").get().user_version >= 1) {
      db.exec("COMMIT");
      return;
    }
    const update = db.prepare(
      "UPDATE delegation_effects SET result=? WHERE job_id=?",
    );
    const next = db.prepare(
      "SELECT rowid,job_id,result FROM delegation_effects WHERE rowid>? AND result IS NOT NULL ORDER BY rowid LIMIT 1",
    );
    for (let row = next.get(0); row; row = next.get(row.rowid)) {
      let retained = null;
      try {
        const prior = JSON.parse(row.result);
        if (prior.state === "succeeded") retained = receipt(prior.result);
      } catch {
        /* A malformed legacy record must not authorize another write. */
      }
      update.run(retained ? JSON.stringify(retained) : null, row.job_id);
    }
    db.exec("PRAGMA user_version=1; COMMIT");
  } catch (e) {
    db.exec("ROLLBACK");
    throw e;
  }
}
function createDelegationJournal(filename) {
  const parent = path.dirname(filename);
  fs.mkdirSync(parent, { recursive: true, mode: 0o700 });
  const dir = fs.lstatSync(parent);
  if (
    !dir.isDirectory() ||
    dir.isSymbolicLink() ||
    dir.mode & 0o022 ||
    (process.getuid && dir.uid !== process.getuid())
  )
    throw Error("delegation_journal_directory_unsafe");
  try {
    const fd = fs.openSync(filename, "wx", 0o600);
    fs.closeSync(fd);
  } catch (e) {
    if (e.code !== "EEXIST") throw e;
    const st = fs.lstatSync(filename);
    if (
      !st.isFile() ||
      st.nlink !== 1 ||
      st.isSymbolicLink() ||
      (process.getuid && st.uid !== process.getuid())
    )
      throw Error("delegation_journal_file_unsafe");
    fs.chmodSync(filename, 0o600);
  }
  const db = new DatabaseSync(filename);
  try {
    db.exec(
      "PRAGMA busy_timeout=5000; PRAGMA journal_mode=DELETE; PRAGMA secure_delete=ON; PRAGMA synchronous=FULL;" +
        "CREATE TABLE IF NOT EXISTS delegation_effects(job_id TEXT PRIMARY KEY, binding TEXT NOT NULL,state TEXT NOT NULL,result TEXT)",
    );
    minimizeLegacyResults(db);
  } catch (e) {
    db.close();
    throw e;
  }
  return {
    read(id) {
      const r = db
        .prepare("SELECT * FROM delegation_effects WHERE job_id=?")
        .get(id);
      return r
        ? { ...r, result: r.result ? receipt(JSON.parse(r.result)) : null }
        : null;
    },
    intent(id, binding) {
      db.prepare(
        "INSERT INTO delegation_effects VALUES(?,?,'intent',NULL)",
      ).run(id, binding);
    },
    complete(id, result) {
      const retained = receipt(result);
      if (result !== null && !retained)
        throw Error("delegation_receipt_invalid");
      const update = db
        .prepare(
          "UPDATE delegation_effects SET state='complete',result=? WHERE job_id=? AND state='intent'",
        )
        .run(retained ? JSON.stringify(retained) : null, id);
      if (update.changes !== 1) throw Error("delegation_intent_missing");
    },
    close() {
      db.close();
    },
  };
}
module.exports = { createDelegationJournal };
