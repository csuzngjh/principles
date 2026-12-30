import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
const ADMISSION_PROBE_CLI = path.join(REPO_ROOT, "scripts", "dev", "pd-lab", "admission-probe.mjs");
import {
  deterministicControlSelected,
  exportEventSlice,
} from "../dev/pd-lab/event-slice-export.mjs";

const require = createRequire(import.meta.url);
const Database = require("better-sqlite3");

const FIXED_NOW = new Date("2026-12-29T06:00:00.000Z");
const D6_EXPIRES = "2027-03-01T00:00:00.000Z";
const RAW_SECRET_TEXT = "RAW_OWNER_CORRECTION_NEVER_EXPOSE_987654";

function createFixtureWorkspace(rootDir: string) {
  const workspaceDir = path.join(rootDir, "workspace");
  const stateDir = path.join(workspaceDir, ".state");
  fs.mkdirSync(stateDir, { recursive: true });
  const dbPath = path.join(stateDir, "trajectory.db");
  const db = new Database(dbPath);
  try {
    db.exec(`
      CREATE TABLE sessions (session_id TEXT PRIMARY KEY, started_at TEXT NOT NULL, updated_at TEXT NOT NULL);
      CREATE TABLE user_turns (id INTEGER PRIMARY KEY, session_id TEXT NOT NULL, turn_index INTEGER NOT NULL, raw_text TEXT, blob_ref TEXT, raw_excerpt TEXT, correction_detected INTEGER NOT NULL DEFAULT 0, correction_cue TEXT, references_assistant_turn_id INTEGER, created_at TEXT NOT NULL);
      CREATE TABLE assistant_turns (id INTEGER PRIMARY KEY, session_id TEXT NOT NULL, run_id TEXT NOT NULL, provider TEXT NOT NULL, model TEXT NOT NULL, raw_text TEXT, sanitized_text TEXT NOT NULL, usage_json TEXT NOT NULL, empathy_signal_json TEXT NOT NULL, blob_ref TEXT, raw_excerpt TEXT, stop_reason TEXT, thinking_blocks_count INTEGER, created_at TEXT NOT NULL);
      CREATE TABLE tool_calls (id INTEGER PRIMARY KEY, session_id TEXT NOT NULL, tool_name TEXT NOT NULL, outcome TEXT NOT NULL, duration_ms INTEGER, exit_code INTEGER, error_type TEXT, error_message TEXT, params_json TEXT NOT NULL, result_preview TEXT, created_at TEXT NOT NULL, project_dir TEXT, host_kind TEXT, tool_use_id TEXT, turn_id TEXT);
      CREATE TABLE pain_events (id INTEGER PRIMARY KEY, session_id TEXT NOT NULL, source TEXT NOT NULL, score REAL NOT NULL, reason TEXT, severity TEXT, origin TEXT, confidence REAL, text TEXT, canonical_pain_id TEXT, runtime_task_id TEXT, host_kind TEXT, created_at TEXT NOT NULL);
      CREATE TABLE observation_opportunities (opportunity_id TEXT PRIMARY KEY, opportunity_schema_version TEXT NOT NULL, identity_key TEXT, host_kind TEXT NOT NULL, host_session_id TEXT, turn_id TEXT, native_tool_call_id TEXT, identity_status TEXT NOT NULL, identity_reason TEXT, tool_name TEXT NOT NULL, pre_received_at TEXT NOT NULL, pd_action TEXT NOT NULL, execution_state TEXT NOT NULL, execution_result TEXT NOT NULL, tool_call_rowid INTEGER, correlation_rule_version TEXT NOT NULL, correlation_status TEXT NOT NULL, pain_state TEXT NOT NULL, pain_reference TEXT, close_state TEXT NOT NULL, close_evidence_kind TEXT, close_reason TEXT, behavior_classification TEXT NOT NULL, invalid_reason TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL);
    `);

    const insertSession = db.prepare(
      "INSERT INTO sessions (session_id, started_at, updated_at) VALUES (?, ?, ?)",
    );
    insertSession.run("sess_repeat_1", "2026-12-20T00:00:00Z", "2026-12-20T00:30:00Z");
    insertSession.run("sess_control_1", "2026-12-21T00:00:00Z", "2026-12-21T00:30:00Z");

    db.prepare(
      "INSERT INTO user_turns (id, session_id, turn_index, raw_text, correction_detected, correction_cue, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)",
    ).run(1, "sess_repeat_1", 0, RAW_SECRET_TEXT, 1, "no, fix it", "2026-12-20T00:01:00Z");

    db.prepare(
      "INSERT INTO assistant_turns (id, session_id, run_id, provider, model, raw_text, sanitized_text, usage_json, empathy_signal_json, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
    ).run(
      1,
      "sess_repeat_1",
      "run_1",
      "synthetic",
      "synth-1",
      RAW_SECRET_TEXT,
      "sanitized",
      "{}",
      "{}",
      "2026-12-20T00:02:00Z",
    );

    db.prepare(
      "INSERT INTO tool_calls (id, session_id, tool_name, outcome, params_json, created_at, host_kind) VALUES (?, ?, ?, ?, ?, ?, ?)",
    ).run(1, "sess_repeat_1", "edit_file", "ok", "{}", "2026-12-20T00:03:00Z", "claude");

    const insertPain = db.prepare(
      "INSERT INTO pain_events (id, session_id, source, score, reason, severity, origin, confidence, text, canonical_pain_id, host_kind, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
    );
    for (let i = 1; i <= 20; i += 1) {
      const sec = String(i).padStart(2, "0");
      insertPain.run(
        i,
        "sess_repeat_1",
        "user_correction",
        0.9,
        "repeat correction",
        "high",
        "user",
        0.95,
        `${RAW_SECRET_TEXT}_${i}`,
        `cp_${i}`,
        "claude",
        `2026-12-20T00:05:${sec}Z`,
      );
    }

    const insertOpp = db.prepare(
      "INSERT INTO observation_opportunities (opportunity_id, opportunity_schema_version, identity_key, host_kind, host_session_id, identity_status, tool_name, pre_received_at, pd_action, execution_state, execution_result, correlation_rule_version, correlation_status, pain_state, close_state, behavior_classification, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
    );
    for (let i = 1; i <= 10; i += 1) {
      const sec = String(i).padStart(2, "0");
      insertOpp.run(
        `opp_ctrl_${i}`,
        "v1",
        `id_ctrl_${i}`,
        "claude",
        "sess_control_1",
        "RESOLVED",
        "read_file",
        `2026-12-21T00:01:${sec}Z`,
        "ALLOW",
        "EXECUTED",
        "OK",
        "v1",
        "CORRELATED",
        "NONE",
        "CLOSED",
        "BENIGN",
        `2026-12-21T00:01:${sec}Z`,
        `2026-12-21T00:01:${sec}Z`,
      );
    }
  } finally {
    db.close();
  }

  // Deliberately omit .state/principle_training_state.json to verify ABSENT_AT_SOURCE.

  const d6DecisionPath = path.join(rootDir, "d6-decision.json");
  fs.writeFileSync(
    d6DecisionPath,
    JSON.stringify({
      kind: "owner-decision",
      scope: "d6",
      approved: true,
      withdrawn: false,
      decisionId: "d6-test-20261229",
      decidedBy: "owner-test",
      decidedAt: "2026-12-29T00:00:00.000Z",
      effectiveAt: "2026-12-29T00:00:00.000Z",
      expiresAt: D6_EXPIRES,
    }),
    "utf8",
  );

  const revocationsPath = path.join(rootDir, "revocations.json");
  fs.writeFileSync(
    revocationsPath,
    JSON.stringify({
      schemaVersion: "pd-lab-decision-revocations.v1",
      entries: [],
    }),
    "utf8",
  );

  const outRoot = path.join(rootDir, "slices");
  return { workspaceDir, outRoot, d6DecisionPath, revocationsPath, minFreeBytes: 0 };
}

describe("pd-lab event-slice-export (TC-06 / TC-07)", () => {
  let tempDir: string;

  beforeEach(() => {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "pd-lab-slice-export-"));
  });

  afterEach(() => {
    fs.rmSync(tempDir, { recursive: true, force: true });
  });

  it('uses one read snapshot for the export and handoff while the host commits a new pain', () => {
    const fx = createFixtureWorkspace(tempDir);
    const writer = new Database(path.join(fx.workspaceDir, '.state', 'trajectory.db'));
    writer.pragma('journal_mode = WAL');
    writer.exec("ALTER TABLE observation_opportunities ADD COLUMN winning_activation_id TEXT; DELETE FROM pain_events WHERE id<>1");
    const { SqliteConnection } = require('@principles/core/runtime');
    const state = new SqliteConnection({ workspaceDir: fx.workspaceDir, bootstrapIfMissing: true });
    state.getDb();
    state.close();

    const prepare = Database.prototype.prepare;
    let inserted = false;
    const hook = vi.spyOn(Database.prototype, 'prepare').mockImplementation(function (this: typeof writer, sql: string) {
      // This query immediately follows the initial pain_events read. Simulate
      // a normal new committed pain on a separate host writer connection.
      if (!inserted && sql.includes("name='observation_opportunities'")) {
        inserted = true;
        writer.exec("INSERT INTO pain_events (id,session_id,source,score,canonical_pain_id,host_kind,created_at) VALUES (2,'sess_repeat_1','user_correction',1,'cp_2','claude','2026-12-20T00:05:02Z')");
      }
      return prepare.call(this, sql);
    });
    try {
      exportEventSlice({ ...fx, datasetVersion: 'before-add', controlRate: 0, now: FIXED_NOW });
      expect(inserted).toBe(true);
    } finally {
      hook.mockRestore();
      writer.close();
    }
    exportEventSlice({ ...fx, datasetVersion: 'after-add', controlRate: 0, now: FIXED_NOW });
    for (const [version, expected] of [['before-add', ['cp_1']], ['after-add', ['cp_1', 'cp_2']]] as const) {
      const dataset = JSON.parse(fs.readFileSync(path.join(fx.outRoot, 'versions', version, 'dataset.json'), 'utf8'));
      expect(dataset.samples.map((s: { painEvent: { canonical_pain_id: string } }) => s.painEvent.canonical_pain_id).sort()).toEqual(expected);
      expect(dataset.handoff.map((r: { canonicalPainId: string }) => r.canonicalPainId).sort()).toEqual(expected);
    }
  });

  it.each(['codex','workbuddy'])('exports %s observations and replays the same session with the built CLI', async (host) => {
    const fx = createFixtureWorkspace(tempDir);
    const db = new Database(path.join(fx.workspaceDir,'.state','trajectory.db'));
    const sid = 'sess_repeat_1';
    const rollout = host === 'codex' ? 'roll-1' : sid;
    const key = host === 'codex' ? 'codex|roll-1|turn3|user' : 'wb|sess_repeat_1|msg3';
    try {
      db.exec(`ALTER TABLE observation_opportunities ADD COLUMN winning_activation_id TEXT; DELETE FROM pain_events WHERE id<>1;
        DELETE FROM user_turns; DELETE FROM assistant_turns; DELETE FROM tool_calls;
        CREATE TABLE governance_signal_admissions(host_kind,rollout_identity,root_session_id,logical_observation_key,canonical_pain_id,decision,created_at,updated_at);
        CREATE TABLE governance_observations(id INTEGER PRIMARY KEY,host_kind,rollout_identity,root_session_id,logical_key,host_turn_id,kind,retention_class,source_order,visible_text,observed_at,completeness,source,tool_use_id,transcript_tool_call_id,source_ordinal);`);
      db.prepare("UPDATE pain_events SET host_kind=?,source='manual',created_at='2026-12-20T00:05:01Z'").run(host);
      db.prepare("INSERT INTO governance_signal_admissions VALUES (?,?,?,?,'cp_1','inbox_approved','2026-12-20T00:05:01Z','2026-12-20T00:05:01Z')").run(host,rollout,sid,key);
      for (const n of [1,2,3,4]) {
        db.prepare("INSERT INTO governance_observations VALUES(?,?,?,?,?,?,?,'operational',?,?,?,'complete','transcript',null,null,null)")
          .run(n,host,rollout,sid,n===3?key:'other'+n,'turn'+n,n%2?'user_turn':'assistant_turn',n,'message'+n,'2026-12-20T00:0'+n+':00Z');
      }
    } finally { db.close(); }
    const {SqliteConnection}=require('@principles/core/runtime');
    const state = new SqliteConnection({workspaceDir:fx.workspaceDir,bootstrapIfMissing:true});
    state.getDb();
    state.close();
    exportEventSlice({...fx, datasetVersion:'v-native',seedVersion:'seed',controlRate:0,now:FIXED_NOW});
    const dir=path.join(fx.outRoot,'versions','v-native');
    const dataset=path.join(dir,'dataset.json');
    const pain=JSON.parse(fs.readFileSync(dataset,'utf8')).samples[0].painEvent;
    const {buildIngressArgs,decideHostArg}=await import('../../experiment/prompt-v2/scripts/ab/ab-lib.mjs');
    expect(decideHostArg({...pain,session_id:'other'}).decision.failClosed).toBe(true);
    expect(decideHostArg(pain).decision.failClosed).toBe(false);
    const snapshot = new Database(path.join(dir,'trajectory.db'),{readonly:true});
    try {
      expect(snapshot.prepare('SELECT raw_text FROM assistant_turns').all()).toEqual([{raw_text:'message2'}]);
    } finally { snapshot.close(); }
    const reportDir=path.join(tempDir,'probe');
    const {d6FixtureArgs,fullGrant} = await import('./fixtures/pd-lab-admission-probe-helpers.mjs');
    const auth = path.join(tempDir,'fixture-scope.json');
    fs.writeFileSync(auth, JSON.stringify({case_pain_1:fullGrant('case_pain_1')}));
    const probe=spawnSync(process.execPath,[ADMISSION_PROBE_CLI,'--fixture','--dataset',dataset,'--snapshot',dir,
      ...d6FixtureArgs({root:tempDir,datasetPath:dataset}),'--authorizations',auth,
      '--verify-source-groups',path.join(dir,'source-groups.json'),'--out',reportDir],{encoding:'utf8'});
    expect(probe.status,probe.stdout+probe.stderr).toBe(0);
    const report=JSON.parse(fs.readFileSync(path.join(reportDir,'admission-report.json'),'utf8'));
    expect(report.perSample[0].pathReadiness.PIPELINE_REPLAY, JSON.stringify(report.perSample[0].pathBlockers)).toBe('READY');
    const replay=path.join(tempDir,'replay');
    fs.mkdirSync(path.join(replay,'.state'),{recursive:true});
    const {buildTimePointDatabase}=await import('../dev/pd-lab/time-point-workspace.mjs');
    buildTimePointDatabase({source:path.join(dir,'trajectory.db'), target:path.join(replay,'.state','trajectory.db'),
      cutoff:pain.created_at, eventSession:sid});
    fs.mkdirSync(path.join(replay,'.pd'),{recursive:true});
    buildTimePointDatabase({source:path.join(dir,'state.db'),target:path.join(replay,'.pd','state.db'),
      cutoff:pain.created_at,eventSession:sid});
    const {createGovernanceTrajectoryTurnReader}=require('@principles/host-runtime');
    const reader=createGovernanceTrajectoryTurnReader({workspaceDir:replay,
      sourceMaterialAuthorization:{isHostSourceMaterialAuthorized:(kind:string)=>({authorized:kind===host})}});
    expect(reader.listAssistantTurns(sid,host).map((t:{sanitizedText:string})=>t.sanitizedText)).toEqual(['message2']);
    expect(reader.listUserTurnsForSession(sid,host)).toHaveLength(2);
    const result=spawnSync(process.execPath,[path.join(REPO_ROOT,'packages/pd-cli/dist/index.js'),
      ...buildIngressArgs(pain).argv,'--workspace',replay,'--json'],{encoding:'utf8'});
    expect(result.status,result.stderr+result.stdout).toBe(0);
    expect(JSON.parse(result.stdout).hostAttribution).toBe(host);
  },30000);

  it('excludes turns inserted after the primary pain even with early transcript timestamps', () => {
    const fx = createFixtureWorkspace(tempDir);
    const state = path.join(fx.workspaceDir, '.state');
    const db = new Database(path.join(state, 'trajectory.db'));
    const timestamp = '2026-12-20T00:01:15Z';
    try {
      db.prepare("INSERT INTO user_turns (id, session_id, turn_index, raw_text, created_at) VALUES (99, 'sess_repeat_1', 3, 'late', ?)").run(timestamp);
    } finally { db.close(); }
    const witness = { action: 'pain_evidence_recovery_backfill', source: 'openclaw_transcript',
      sessionId: 'sess_repeat_1', kind: 'user_turn_inserted', rowId: 99, timestamp, recoveredAt: '2026-12-21T01:00:00Z' };
    const file = path.join(state, 'recovery_actions.jsonl');
    fs.writeFileSync(file, JSON.stringify(witness));
    exportEventSlice({ ...fx, datasetVersion: 'late', now: FIXED_NOW });
    const slice = new Database(path.join(fx.outRoot, 'versions', 'late', 'trajectory.db'), { readonly: true });
    try {
      expect(slice.prepare('SELECT id FROM user_turns ORDER BY id').all()).toEqual([{ id: 1 }]);
      expect(slice.prepare("SELECT updated_at FROM sessions WHERE session_id='sess_repeat_1'").get())
        .toEqual({ updated_at: '2026-12-20T00:05:01Z' });
    } finally { slice.close(); }
    fs.writeFileSync(file, JSON.stringify({ ...witness, timestamp: '2026-12-20T00:02:15Z' }));
    expect(() => exportEventSlice({ ...fx, datasetVersion: 'mismatch', now: FIXED_NOW })).toThrow(/recovery/);
  });

  it("TC-06: collapses 20 same-session corrections into 1 source group / 1 primary event, yields deterministic semanticDigest, ABSENT_AT_SOURCE ledger, UNRESOLVED cards, and redacted summary", () => {
    const fx = createFixtureWorkspace(tempDir);

    const summary1 = exportEventSlice({
      ...fx,
      datasetVersion: "v-test-1",
      seedVersion: "seed-v1",
      controlRate: 0.5,
      ttlDays: 30,
      now: FIXED_NOW,
    });
    const summary2 = exportEventSlice({
      ...fx,
      datasetVersion: "v-test-2",
      seedVersion: "seed-v1",
      controlRate: 0.5,
      ttlDays: 30,
      now: FIXED_NOW,
    });

    expect(summary1.ok).toBe(true);
    expect(summary1.painEventCount).toBe(20);
    expect(summary1.sourceGroupCount).toBe(1);
    expect(summary1.ledgerStatus).toBe("ABSENT_AT_SOURCE");
    expect(summary1.semanticDigest).toBe(summary2.semanticDigest);

    // Summary must be redacted: no raw text and no workspace absolute path.
    const summaryText = JSON.stringify(summary1);
    expect(summaryText).not.toContain(RAW_SECRET_TEXT);
    expect(summaryText).not.toContain(fx.workspaceDir);
    expect(summaryText).not.toContain("sess_repeat_1");

    // Verify ledger has 20 events, all in 1 group, with exactly 1 primary event.
    const ledger = JSON.parse(
      fs.readFileSync(path.join(fx.outRoot, "versions", "v-test-1", "event-ledger.json"), "utf8"),
    );
    expect(ledger.events).toHaveLength(20);
    expect(new Set(ledger.events.map((e: { sourceGroupId: string }) => e.sourceGroupId)).size).toBe(1);
    expect(ledger.events.filter((e: { isPrimaryEvent: boolean }) => e.isPrimaryEvent)).toHaveLength(1);

    // reference-cards.json defaults to UNRESOLVED.
    const refCards = JSON.parse(
      fs.readFileSync(path.join(fx.outRoot, "versions", "v-test-1", "reference-cards.json"), "utf8"),
    );
    expect(refCards.status).toBe("UNRESOLVED");

    // Immutable version dirs: v-test-1 still exists after exporting v-test-2, current.json points to v-test-2.
    expect(fs.existsSync(path.join(fx.outRoot, "versions", "v-test-1", "slice-manifest.json"))).toBe(true);
    expect(fs.existsSync(path.join(fx.outRoot, "versions", "v-test-2", "slice-manifest.json"))).toBe(true);
    const current = JSON.parse(fs.readFileSync(path.join(fx.outRoot, "current.json"), "utf8"));
    expect(current.activeVersion).toBe("v-test-2");
    expect(current.semanticDigest).toBe(summary2.semanticDigest);
  });

  it("deterministicControlSelected is deterministic and reproducible", () => {
    const keys = Array.from({ length: 20 }, (_, i) => `opp_${i}`);
    const runA = keys.map((k) => deterministicControlSelected("seed-alpha", k, 0.3));
    const runB = keys.map((k) => deterministicControlSelected("seed-alpha", k, 0.3));
    expect(runA).toEqual(runB);
    expect(deterministicControlSelected("seed-alpha", "opp_0", 0)).toBe(false);
    expect(deterministicControlSelected("seed-alpha", "opp_0", 1)).toBe(true);
  });

  it("TC-07: revoking D6 throws d6_decision_revoked, physically deletes old version dir, and updates current.json to PRUNED_REVOKED_OR_EXPIRED", () => {
    const fx = createFixtureWorkspace(tempDir);

    exportEventSlice({
      ...fx,
      datasetVersion: "v-revoke-target",
      ttlDays: 30,
      now: FIXED_NOW,
    });
    const oldDir = path.join(fx.outRoot, "versions", "v-revoke-target");
    expect(fs.existsSync(oldDir)).toBe(true);

    fs.writeFileSync(
      fx.revocationsPath,
      JSON.stringify({
        schemaVersion: "pd-lab-decision-revocations.v1",
        entries: [
          {
            decisionId: "d6-test-20261229",
            revokedAt: "2026-12-29T05:59:00.000Z",
            reason: "owner revoked in test",
          },
        ],
      }),
      "utf8",
    );

    expect(() =>
      exportEventSlice({
        ...fx,
        datasetVersion: "v-after-revoke",
        ttlDays: 30,
        now: FIXED_NOW,
      }),
    ).toThrow(/d6_decision_revoked/);

    expect(fs.existsSync(oldDir)).toBe(false);
    const current = JSON.parse(fs.readFileSync(path.join(fx.outRoot, "current.json"), "utf8"));
    expect(current.activeVersion).toBeNull();
    expect(current.status).toBe("PRUNED_REVOKED_OR_EXPIRED");
    expect(current.previousVersion).toBe("v-revoke-target");
  });

  it("TC-07: rejects ttlDays > 90 and maxBytes quota exceeded", () => {
    const fx = createFixtureWorkspace(tempDir);

    expect(() =>
      exportEventSlice({
        ...fx,
        ttlDays: 91,
        now: FIXED_NOW,
      }),
    ).toThrow(/invalid_ttl_days/);

    // First export creates non-empty bytes in outRoot.
    exportEventSlice({
      ...fx,
      datasetVersion: "v-quota-1",
      ttlDays: 30,
      now: FIXED_NOW,
    });

    expect(() =>
      exportEventSlice({
        ...fx,
        datasetVersion: "v-quota-2",
        ttlDays: 30,
        maxBytes: 1,
        now: FIXED_NOW,
      }),
    ).toThrow(/slice_quota_exceeded/);
  });

  it("checks quota after staged writes, rejects future D6, and prunes expired versions before refusing a new export", () => {
    const fx = createFixtureWorkspace(tempDir);
    expect(() => exportEventSlice({ ...fx, maxBytes: 1, now: FIXED_NOW })).toThrow(/slice_quota_exceeded/);
    expect(fs.existsSync(path.join(fx.outRoot, "current.json"))).toBe(false);
    expect(fs.readdirSync(path.join(fx.outRoot, ".staging"))).toEqual([]);
    const d6 = JSON.parse(fs.readFileSync(fx.d6DecisionPath, "utf8"));
    fs.writeFileSync(fx.d6DecisionPath, JSON.stringify({ ...d6, effectiveAt: "2027-01-01T00:00:00Z" }));
    expect(() => exportEventSlice({ ...fx, now: FIXED_NOW })).toThrow(/d6_decision_not_effective/);
    for (const withdrawal of [{ withdrawnAt: "2026-12-29T05:00:00Z" }, { withdrawalRef: "synthetic-revocation" }]) {
      fs.writeFileSync(fx.d6DecisionPath, JSON.stringify({ ...d6, ...withdrawal }));
      expect(() => exportEventSlice({ ...fx, now: FIXED_NOW })).toThrow(/d6_decision_invalid/);
    }
    fs.writeFileSync(fx.d6DecisionPath, JSON.stringify(d6));
    const first = exportEventSlice({ ...fx, datasetVersion: "v-replay", now: FIXED_NOW });
    const replay = exportEventSlice({ ...fx, datasetVersion: "v-replay", now: new Date(FIXED_NOW.getTime() + 1000) });
    expect(replay.expiresAt).toBe(first.expiresAt);
    expect(replay.datasetSha256).toBe(first.datasetSha256);
    expect(replay.semanticDigest).toBe(first.semanticDigest);
    expect(fs.readdirSync(path.join(fx.outRoot, "versions"))).toEqual(["v-replay"]);
    expect(() => exportEventSlice({ ...fx, now: new Date("2027-03-02T00:00:00Z") })).toThrow(/d6_decision_expired/);
    expect(fs.existsSync(path.join(fx.outRoot, "versions", "v-replay"))).toBe(false);
    expect(JSON.parse(fs.readFileSync(path.join(fx.outRoot, "current.json"), "utf8")).activeVersion).toBeNull();
  });

  it("B4/B5/M6/M7: exports state.db + blobs, truncates multi-pain & control sessions, fails closed on version conflict, and binds byte-exact datasetSha256 for lab:probe", () => {
    const fx = createFixtureWorkspace(tempDir);
    const trajPath = path.join(fx.workspaceDir, ".state", "trajectory.db");
    const blobsDir = path.join(fx.workspaceDir, ".state", "blobs");
    fs.mkdirSync(blobsDir, { recursive: true });
    fs.writeFileSync(path.join(blobsDir, "turn-blob-1.txt"), "sanitized-blob-content", "utf8");

    const traj = new Database(trajPath);
    try {
      traj.prepare("UPDATE user_turns SET blob_ref = ? WHERE id = 1").run("turn-blob-1.txt");
      traj.exec("DELETE FROM pain_events WHERE id > 2");
      traj.prepare("INSERT INTO sessions VALUES (?, ?, ?)").run("sess_distinct", "2026-12-21T00:00:00Z", "2026-12-21T00:30:00Z");
      traj.prepare("INSERT INTO pain_events (id,session_id,source,score,reason,host_kind,created_at) VALUES (?,?,?,?,?,?,?)").run(3, "sess_distinct", "manual", 0.8, "independent sample", "openclaw", "2026-12-21T00:05:01.000Z");
      traj.prepare("INSERT INTO user_turns (id,session_id,turn_index,raw_text,created_at) VALUES (?,?,?,?,?)").run(102, "sess_distinct", 0, "boundary equal", "2026-12-21T00:05:01Z");
      traj.prepare("INSERT INTO user_turns (id,session_id,turn_index,raw_text,created_at) VALUES (?,?,?,?,?)").run(103, "sess_distinct", 1, "after boundary", "2026-12-21T00:05:01.001Z");
      traj.prepare(
        "INSERT INTO user_turns (id, session_id, turn_index, raw_text, created_at) VALUES (?, ?, ?, ?, ?)",
      ).run(99, "sess_repeat_1", 5, "future-between-pains", "2026-12-20T00:05:10Z");
      traj.prepare(
        "INSERT INTO user_turns (id, session_id, turn_index, raw_text, created_at) VALUES (?, ?, ?, ?, ?)",
      ).run(100, "sess_control_1", 0, "ctrl-before", "2026-12-21T00:00:30Z");
      traj.prepare(
        "INSERT INTO user_turns (id, session_id, turn_index, raw_text, created_at) VALUES (?, ?, ?, ?, ?)",
      ).run(101, "sess_control_1", 1, "ctrl-future-leak", "2026-12-21T00:25:00Z");
    } finally {
      traj.close();
    }

    const pdDir = path.join(fx.workspaceDir, ".pd");
    fs.mkdirSync(pdDir, { recursive: true });
    const stateDb = new Database(path.join(pdDir, "state.db"));
    try {
      stateDb.exec(`
        CREATE TABLE tasks (task_id TEXT PRIMARY KEY, task_kind TEXT NOT NULL, status TEXT NOT NULL, input_ref TEXT, diagnostic_json TEXT, created_at TEXT NOT NULL);
        CREATE TABLE runs (run_id TEXT PRIMARY KEY, task_id TEXT NOT NULL, status TEXT NOT NULL, input_payload TEXT, started_at TEXT NOT NULL);
        CREATE TABLE pi_artifacts (artifact_id TEXT PRIMARY KEY, source_task_id TEXT NOT NULL, artifact_kind TEXT NOT NULL, created_at TEXT NOT NULL);
      `);
      stateDb.prepare("INSERT INTO tasks VALUES (?, ?, ?, ?, ?, ?)").run(
        "task-p1", "diagnostician", "failed", "cp_1", JSON.stringify({ sessionId: "sess_repeat_1" }), "2026-12-20T00:05:02Z",
      );
      stateDb.prepare("INSERT INTO tasks VALUES (?, ?, ?, ?, ?, ?)").run(
        "task-rc1", "diag_rootcause", "failed", "task-p1", JSON.stringify({ parent: "task-p1" }), "2026-12-20T00:05:03Z",
      );
      stateDb.prepare("INSERT INTO runs VALUES (?, ?, ?, ?, ?)").run(
        "run-rc1", "task-rc1", "failed", JSON.stringify({ orderedEvidenceIds: ["ev-1"] }), "2026-12-20T00:05:04Z",
      );
      stateDb.prepare("INSERT INTO pi_artifacts VALUES (?, ?, ?, ?)").run(
        "art-rc1", "task-rc1", "diag_rootcause", "2026-12-20T00:05:05Z",
      );
    } finally {
      stateDb.close();
    }

    const summary = exportEventSlice({
      ...fx,
      datasetVersion: "v-full-check",
      controlRate: 1,
      ttlDays: 30,
      now: FIXED_NOW,
    });
    expect(summary.stateExported).toBe(true);
    expect(summary.stateCounts).toEqual({ tasks: 2, runs: 1, pi_artifacts: 1 });
    expect(summary.blobCount).toBe(1);

    const versionDir = path.join(fx.outRoot, "versions", "v-full-check");
    const datasetBytes = fs.readFileSync(path.join(versionDir, "dataset.json"));
    const actualDatasetSha = createHash("sha256").update(datasetBytes).digest("hex");
    expect(summary.datasetSha256).toBe(actualDatasetSha);
    const sourceGroups = JSON.parse(fs.readFileSync(path.join(versionDir, "source-groups.json"), "utf8"));
    expect(sourceGroups.datasetSha256).toBe(actualDatasetSha);

    const exportedTraj = new Database(path.join(versionDir, "trajectory.db"), { readonly: true });
    try {
      const uIds = (exportedTraj.prepare("SELECT id FROM user_turns ORDER BY id ASC").all() as { id: number }[]).map((r) => r.id);
      expect(uIds).toContain(1);
      expect(uIds).toContain(100);
      expect(uIds).not.toContain(99);
      expect(uIds).not.toContain(101);
      expect(uIds).toContain(102);
      expect(uIds).not.toContain(103);
      expect(exportedTraj.prepare("SELECT updated_at FROM sessions WHERE session_id='sess_control_1'").get())
        .toEqual({ updated_at: "2026-12-21T00:01:01Z" });
    } finally {
      exportedTraj.close();
    }

    const exportedState = new Database(path.join(versionDir, "state.db"), { readonly: true });
    try {
      expect((exportedState.prepare("SELECT COUNT(*) AS n FROM tasks").get() as { n: number }).n).toBe(2);
      expect((exportedState.prepare("SELECT COUNT(*) AS n FROM runs").get() as { n: number }).n).toBe(1);
      expect((exportedState.prepare("SELECT COUNT(*) AS n FROM pi_artifacts").get() as { n: number }).n).toBe(1);
    } finally {
      exportedState.close();
    }
    expect(fs.existsSync(path.join(versionDir, "blobs", "turn-blob-1.txt"))).toBe(true);

    const dataset = JSON.parse(datasetBytes.toString("utf8"));
    expect(dataset.samples.map((sample: { experimentPainId: string }) => sample.experimentPainId)).toEqual(["case_pain_1", "case_pain_2", "case_pain_3"]);
    expect(sourceGroups.groups.case_pain_1).toBe(sourceGroups.groups.case_pain_2);
    expect(sourceGroups.groups.case_pain_1).not.toBe(sourceGroups.groups.case_pain_3);
    const probe = (datasetFile: string, groupsFile: string, reportDir: string) => spawnSync(
      process.execPath,
      [ADMISSION_PROBE_CLI, "--fixture", "--dataset", datasetFile,
        "--snapshot", versionDir, "--verify-source-groups", groupsFile, "--out", reportDir],
      { encoding: "utf8" },
    );
    const datasetPath = path.join(versionDir, "dataset.json");
    const groupsPath = path.join(versionDir, "source-groups.json");
    const probeReportPath = path.join(tempDir, "probe-report");
    const probeRun = probe(datasetPath, groupsPath, probeReportPath);
    expect(probeRun.status, probeRun.stdout + probeRun.stderr).toBe(0);
    const report = JSON.parse(fs.readFileSync(path.join(probeReportPath, "admission-report.json"), "utf8"));
    const probeSummary = JSON.parse(probeRun.stdout.trim());
    expect(report.dataset.sampleCount).toBe(3);
    expect(report.perSample).toContainEqual(expect.objectContaining({
      problems: expect.arrayContaining([expect.objectContaining({
        code: 'SOURCE_GAP', impact: expect.stringContaining('earlier pain'),
      })]),
    }));
    expect(probeSummary.invalidPlanCount).toBe(0);
    expect(probeSummary.sourceGroupCount).toBe(2);
    expect(probeSummary.fidelityMode).toBe("DB_ONLY");
    expect(report.probe.fixtureMode).toBe(true);

    const badDataset = path.join(tempDir, "bad-dataset.json");
    delete dataset.samples[0].painEvent;
    fs.writeFileSync(badDataset, JSON.stringify(dataset));
    const badReportPath = path.join(tempDir, "bad-report");
    const badProbe = probe(badDataset, groupsPath, badReportPath);
    expect(badProbe.status).not.toBe(0);
    expect(badProbe.stdout + badProbe.stderr).toContain("dataset_invalid_structure");
    expect(fs.existsSync(path.join(badReportPath, "admission-report.json"))).toBe(false);

    const badGroups = path.join(tempDir, "bad-groups.json");
    delete sourceGroups.rationales[sourceGroups.groups.case_pain_1];
    fs.writeFileSync(badGroups, JSON.stringify(sourceGroups));
    const invalidGroupProbe = probe(datasetPath, badGroups, path.join(tempDir, "bad-groups-report"));
    expect(invalidGroupProbe.status, invalidGroupProbe.stdout + invalidGroupProbe.stderr).toBe(3);
    expect(JSON.parse(invalidGroupProbe.stdout.trim()).invalidPlanCount).toBeGreaterThan(0);
    expect(JSON.parse(fs.readFileSync(path.join(tempDir, "bad-groups-report", "admission-report.json"), "utf8")).invalidPlan.map((r: { code: string }) => r.code)).toContain("GROUP_WITHOUT_RATIONALE");
    delete sourceGroups.groups.case_pain_3;
    fs.writeFileSync(badGroups, JSON.stringify(sourceGroups));
    const unmappedReport = path.join(tempDir, "unmapped-report");
    expect(probe(datasetPath, badGroups, unmappedReport).status).toBe(3);
    expect(JSON.parse(fs.readFileSync(path.join(unmappedReport, "admission-report.json"), "utf8")).invalidPlan.map((r: { code: string }) => r.code)).toContain("CASE_UNMAPPED");

    const sessionMut = new Database(trajPath);
    sessionMut.prepare("UPDATE sessions SET updated_at=? WHERE session_id=?").run("2026-12-20T00:31:00Z", "sess_repeat_1");
    sessionMut.close();
    expect(() => exportEventSlice({ ...fx, datasetVersion: "v-full-check", controlRate: 1, now: FIXED_NOW })).toThrow(/immutable_version_conflict/);
    const trajMut = new Database(trajPath);
    try {
      trajMut.prepare("UPDATE user_turns SET raw_text = ? WHERE id = 1").run("mutated-turn-content");
    } finally {
      trajMut.close();
    }
    expect(() =>
      exportEventSlice({
        ...fx,
        datasetVersion: "v-full-check",
        controlRate: 1,
        ttlDays: 30,
        now: FIXED_NOW,
      }),
    ).toThrow(/immutable_version_conflict/);
  });

  it("TC-07: exports environment_snapshots, splits, parentVersion, and atomically publishes while a Windows read handle holds the prior version open", () => {
    const fx = createFixtureWorkspace(tempDir);
    const trajPath = path.join(fx.workspaceDir, ".state", "trajectory.db");
    const trajDb = new Database(trajPath);
    try {
      trajDb.exec(`
        CREATE TABLE environment_snapshots (
          snapshot_id TEXT PRIMARY KEY,
          opportunity_id TEXT,
          session_id TEXT,
          capture_schema_version TEXT NOT NULL,
          payload_json TEXT NOT NULL
        );
      `);
      trajDb.prepare(
        "INSERT INTO environment_snapshots (snapshot_id, opportunity_id, session_id, capture_schema_version, payload_json) VALUES (?, ?, ?, ?, ?)",
      ).run("env_1", "opp_ctrl_1", "sess_control_1", "pd-environment-snapshot.v2", "{}");
    } finally {
      trajDb.close();
    }

    const v1 = exportEventSlice({
      ...fx,
      datasetVersion: "v-lock-1",
      controlRate: 1,
      ttlDays: 30,
      now: FIXED_NOW,
    });
    expect(v1.ok).toBe(true);
    const v1Dir = path.join(fx.outRoot, "versions", "v-lock-1");
    const v1Manifest = JSON.parse(fs.readFileSync(path.join(v1Dir, "dataset-manifest.json"), "utf8"));
    expect(v1Manifest.parentVersion).toBeNull();
    expect(v1Manifest.environmentSnapshotCount).toBe(1);
    expect(v1Manifest.splitCounts).toEqual({ dev: 1, holdout: 0 });
    expect(v1Manifest.collectionWindow.earliestAt).toBeTruthy();

    const v1Groups = JSON.parse(fs.readFileSync(path.join(v1Dir, "source-groups.json"), "utf8"));
    expect(Object.values(v1Groups.splits)).toEqual(["dev"]);

    const sliceTraj = new Database(path.join(v1Dir, "trajectory.db"), { readonly: true });
    try {
      const envRows = sliceTraj.prepare("SELECT snapshot_id, capture_schema_version FROM environment_snapshots").all() as Array<{ snapshot_id: string; capture_schema_version: string }>;
      expect(envRows).toEqual([{ snapshot_id: "env_1", capture_schema_version: "pd-environment-snapshot.v2" }]);
    } finally {
      sliceTraj.close();
    }

    // Hold an open read file handle inside v-lock-1 while publishing v-lock-2 (Windows EPERM/EBUSY guard).
    const readFd = fs.openSync(path.join(v1Dir, "dataset-manifest.json"), "r");
    try {
      const v2 = exportEventSlice({
        ...fx,
        datasetVersion: "v-lock-2",
        controlRate: 1,
        ttlDays: 30,
        now: FIXED_NOW,
      });
      expect(v2.ok).toBe(true);
      const current = JSON.parse(fs.readFileSync(path.join(fx.outRoot, "current.json"), "utf8"));
      expect(current.activeVersion).toBe("v-lock-2");
      const v2Manifest = JSON.parse(
        fs.readFileSync(path.join(fx.outRoot, "versions", "v-lock-2", "dataset-manifest.json"), "utf8"),
      );
      expect(v2Manifest.parentVersion).toBe("v-lock-1");
    } finally {
      fs.closeSync(readFd);
    }
  });

  it("exports directly in single-owner local mode without --d6-decision and passes admission-probe without D6", () => {
    const fx = createFixtureWorkspace(tempDir);
    const res = exportEventSlice({
      workspaceDir: fx.workspaceDir,
      outRoot: fx.outRoot,
      d6DecisionPath: null,
      revocationsPath: fx.revocationsPath,
      datasetVersion: "v-local-owner-direct",
      controlRate: 1,
      ttlDays: 30,
      now: FIXED_NOW,
    });
    expect(res.ok).toBe(true);
    const verDir = path.join(fx.outRoot, "versions", "v-local-owner-direct");
    const manifest = JSON.parse(fs.readFileSync(path.join(verDir, "dataset-manifest.json"), "utf8"));
    const sliceManifest = JSON.parse(fs.readFileSync(path.join(verDir, "slice-manifest.json"), "utf8"));
    expect(manifest.d6DecisionId).toBe("local-owner-direct");
    expect(sliceManifest.d6DecisionId).toBe("local-owner-direct");
    expect(sliceManifest.d6Sha256).toBeNull();

    const probeOut = path.join(tempDir, "probe-local-direct");
    const probeRun = spawnSync(
      process.execPath,
      [
        ADMISSION_PROBE_CLI,
        "--dataset",
        path.join(verDir, "dataset.json"),
        "--snapshot",
        verDir,
        "--out",
        probeOut,
      ],
      { encoding: "utf8" },
    );
    const combined = `${probeRun.stdout}\n${probeRun.stderr}`;
    expect(combined).not.toMatch(/real_data_requires_d6_or_fixture_declaration|d6_decision_required/i);
  });
});
