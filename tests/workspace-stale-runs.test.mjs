// Focused verification for stale workspace run recovery.
// Run: node --import ./tests/ts-register.mjs --test tests/workspace-stale-runs.test.mjs
//
// The defect: a run whose executor died (isolate evicted, deploy, crash) stays
// 'running' forever, and the owner can neither send a message nor take an
// action. The reaper must interrupt only the run that stopped heartbeating.
import test from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { reapStaleRuns } from "../src/lib/workspace-conversations.ts";

function d1(db) {
  return {
    prepare(sql) {
      let args = [];
      return {
        bind(...values) { args = values; return this; },
        async first() { return db.prepare(sql).get(...args) ?? null; },
        async all() { return { results: db.prepare(sql).all(...args) }; },
        async run() { const result = db.prepare(sql).run(...args); return { meta: { changes: Number(result.changes) } }; },
      };
    },
  };
}

test("a run that stopped heartbeating is interrupted; a live one is left alone", async () => {
  const raw = new DatabaseSync(":memory:");
  raw.exec(`
    CREATE TABLE workspace_runs (
      id TEXT PRIMARY KEY, state TEXT NOT NULL, started_at INTEGER, heartbeat_at INTEGER,
      updated_at INTEGER, finished_at INTEGER, error_code TEXT);
  `);
  const now = Math.floor(Date.now() / 1000);
  const insert = raw.prepare("INSERT INTO workspace_runs(id,state,started_at,heartbeat_at,updated_at,finished_at,error_code) VALUES(?,?,?,?,?,?,?)");
  insert.run("run-stale", "running", now - 3600, now - 3600, now - 3600, null, null);
  insert.run("run-live", "running", now - 20, now - 5, now - 5, null, null);
  insert.run("run-done", "succeeded", now - 7200, now - 7200, now - 7200, now - 7200, null);
  insert.run("run-no-heartbeat", "running", now - 3600, null, now - 3600, null, null);

  const changes = await reapStaleRuns({ prepare: d1(raw).prepare }, 600);
  assert.equal(changes, 2);

  const state = id => raw.prepare("SELECT state,error_code,finished_at FROM workspace_runs WHERE id=?").get(id);
  assert.equal(state("run-stale").state, "interrupted");
  assert.equal(state("run-stale").error_code, "executor_lost");
  assert.notEqual(state("run-stale").finished_at, null);
  assert.equal(state("run-no-heartbeat").state, "interrupted", "started_at is the fallback clock");
  // A run that is still heartbeating and a finished run are untouched.
  assert.equal(state("run-live").state, "running");
  assert.equal(state("run-done").state, "succeeded");
});
