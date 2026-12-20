"use strict";
const fs = require("node:fs");
const path = require("node:path");
const { DatabaseSync } = require("node:sqlite");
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
      st.isSymbolicLink() ||
      (process.getuid && st.uid !== process.getuid())
    )
      throw Error("delegation_journal_file_unsafe");
    fs.chmodSync(filename, 0o600);
  }
  const db = new DatabaseSync(filename);
  db.exec(
    "PRAGMA busy_timeout=5000;CREATE TABLE IF NOT EXISTS delegation_effects(job_id TEXT PRIMARY KEY, binding TEXT NOT NULL,state TEXT NOT NULL,result TEXT)",
  );
  return {
    read(id) {
      const r = db
        .prepare("SELECT * FROM delegation_effects WHERE job_id=?")
        .get(id);
      return r
        ? { ...r, result: r.result ? JSON.parse(r.result) : null }
        : null;
    },
    intent(id, binding) {
      db.prepare(
        "INSERT INTO delegation_effects VALUES(?,?,'intent',NULL)",
      ).run(id, binding);
    },
    complete(id, result) {
      db.prepare(
        "UPDATE delegation_effects SET state='complete',result=? WHERE job_id=?",
      ).run(JSON.stringify(result), id);
    },
    close() {
      db.close();
    },
  };
}
module.exports = { createDelegationJournal };
