/**
 * PRI-1257 / PD-Lab v0.3 T7a-Data — test fixtures and subprocess driver.
 *
 * Lives under fixtures/ as .mjs so the subprocess execution primitive keeps a
 * literal command position (argv-array form, never a composed shell string)
 * and the synthetic-world builders stay importable from the .ts suite
 * (same pattern as the T3b/T5 fixtures).
 *
 * Everything here is synthetic: REAL trajectory schema via
 * `applyTrajectorySchemaBase`, fake dataset, fake blob manifest. No real
 * full-fidelity data, no network, no model calls.
 */
import { spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const Database = require('better-sqlite3');
const { applyTrajectorySchemaBase, runTrajectoryRetentionBatches, ensureTrajectoryRetentionIndexes } = require('@principles/core/runtime');

/**
 * r6 P1-a: run the REAL production sweeper with a DETERMINISTIC injectable
 * clock. The scripted `nowValues` are returned by hooks.now() in call order
 * (call 1 = run start; then one call per remaining-budget check / batch start
 * / batch duration), which lets a test stop the sweep at an exact point —
 * e.g. right after the assistant_turns batch commits, with the user_turns
 * batch never started.
 */
export function runRealRetentionSweepWithHooks(snapshotDbPath, cutoffIso, nowValues) {
  const db = new Database(snapshotDbPath);
  try {
    ensureTrajectoryRetentionIndexes(db);
    let call = 0;
    return runTrajectoryRetentionBatches(db, {
      policy: { batchSize: 500, runBudgetMs: 1000 },
      cutoff: cutoffIso,
      hooks: {
        now: () => {
          call += 1;
          return call <= nowValues.length ? nowValues[call - 1] : nowValues[nowValues.length - 1];
        },
      },
    });
  } finally {
    db.close();
  }
}

export const TEST_DIR = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(TEST_DIR, '..', '..', '..');
export const SCRIPT = path.join(REPO_ROOT, 'scripts', 'dev', 'pd-lab', 'admission-probe.mjs');
export const SCRIPT_SOURCE = fs.readFileSync(SCRIPT, 'utf8');

/** CONTRACT §2.4 first-batch problem codes — the closed set the probe may emit.
 *  r8 adds INGRESS_HOST_UNRESOLVABLE, TOOL_RESULT_MISSING and
 *  EXPECTATION_VISIBILITY_UNPROVEN (CONTRACT §2.4 r8 amendment). */
export const CONTRACT_PROBLEM_CODES = [
  'SOURCE_GAP',
  'SOURCE_RETENTION_EXPIRED',
  'TURN_BLOB_MISSING',
  'TOOL_RESULT_PREVIEW_ONLY',
  'PAIN_ANCHOR_MISSING',
  'EXPECTATION_UNRESOLVED',
  'AUTHORIZATION_UNVERIFIED',
  'REFERENCE_UNAVAILABLE',
  'DIGEST_MISMATCH',
  'FUTURE_INFORMATION',
  'ENVIRONMENT_UNAVAILABLE',
  'INGRESS_HOST_UNRESOLVABLE',
  'TOOL_RESULT_MISSING',
  'EXPECTATION_VISIBILITY_UNPROVEN',
];

export const T0 = '2026-09-01T10:00:00.000Z'; // session start / early turns
export const T1 = '2026-09-01T10:02:00.000Z'; // later turns
export const PAIN_AT = '2026-09-01T10:05:00.000Z'; // pain trigger

export function tmpRoot() {
  const raw = process.env.TMPDIR ?? process.env.TMP ?? process.env.TEMP;
  return fs.realpathSync(typeof raw === 'string' && raw.length > 0 ? raw : os.tmpdir());
}

export function sha256File(p) {
  return createHash('sha256').update(fs.readFileSync(p)).digest('hex');
}

/** rel path -> { sha256, mtimeMs } for every file under `dir` (Dirent-safe walk). */
export function fingerprintTree(dir) {
  const out = new Map();
  const walk = (current, prefix) => {
    for (const entry of fs.readdirSync(current, { withFileTypes: true })) {
      const full = path.join(current, entry.name);
      const st = fs.lstatSync(full);
      if (st.isDirectory()) {
        walk(full, `${prefix}${entry.name}/`);
        continue;
      }
      if (st.isFile()) {
        out.set(`${prefix}${entry.name}`, { sha256: sha256File(full), mtimeMs: st.mtimeMs });
      }
    }
  };
  walk(dir, '');
  return out;
}

/**
 * Subprocess driver: the REAL CLI through `npm run lab:probe`'s script.
 * Command position is the literal interpreter; all inputs go as argv.
 * `--fixture` is appended by default: every world this helper builds is
 * synthetic (REAL schema, synthetic content), and Phase 1.5 makes the probe
 * refuse a non-redacted dataset that declares neither --fixture nor a D6
 * decision. Tests that exercise the entry refusal build argv themselves.
 */
export function runProbe(args) {
  return spawnSync(process.execPath, [SCRIPT, ...args, '--fixture'], {
    encoding: 'utf8',
    timeout: 120_000,
    cwd: REPO_ROOT,
  });
}

/**
 * Drive the npm alias itself (`npm run lab:probe -- <argv>`) so the
 * package.json wiring is under test, not just the script file.
 */
export function runNpmLabProbe(args) {
  return spawnSync('npm', ['run', 'lab:probe', '--', ...args, '--fixture'], {
    encoding: 'utf8',
    timeout: 180_000,
    cwd: REPO_ROOT,
    shell: process.platform === 'win32',
  });
}

/**
 * r3 P2-01 fault-injection driver: runs the REAL CLI with a CJS preload that
 * patches node:fs BEFORE the ESM graph loads — a preload patch is visible to
 * the CLI's `import { fstatSync } from 'node:fs'` bindings (verified
 * empirically). The preload is passed as `--require <path>` CHILD ARGV, NOT
 * through NODE_OPTIONS: Node splits NODE_OPTIONS on whitespace, so a preload
 * path containing a space would end the CLI before it starts (r4 review).
 * Extra env is additive.
 */
export function runProbeWithEnv(args, extraEnv = {}, nodeArgvPrefix = []) {
  return spawnSync(process.execPath, [...nodeArgvPrefix, SCRIPT, ...args, '--fixture'], {
    encoding: 'utf8',
    timeout: 180_000,
    cwd: REPO_ROOT,
    env: { ...process.env, ...extraEnv },
  });
}

/** r3 P1-02: bounded-time CLI run (proves the probe finishes, not hangs). */
export function runProbeWithTimeout(args, timeoutMs) {
  return spawnSync(process.execPath, [SCRIPT, ...args, '--fixture'], {
    encoding: 'utf8',
    timeout: timeoutMs,
    cwd: REPO_ROOT,
  });
}

/**
 * Phase 1.5: raw driver WITHOUT the implicit --fixture flag — the entry
 * fail-closed gate tests use this to prove a non-redacted dataset with no
 * D6 decision and no fixture declaration is refused.
 */
export function runProbeRaw(args, extraEnv = {}) {
  return spawnSync(process.execPath, [SCRIPT, ...args], {
    encoding: 'utf8',
    timeout: 120_000,
    cwd: REPO_ROOT,
    env: { ...process.env, ...extraEnv },
  });
}

/** r3 P1-02: create a POSIX FIFO at `pathStr`. Returns true on success; the
 * caller skips the FIFO case when the platform cannot create one. */
export function createFifo(pathStr) {
  const run = spawnSync('mkfifo', [pathStr], { encoding: 'utf8', timeout: 10_000 });
  return run.status === 0;
}

/**
 * r5 Case H: run the REAL production retention sweep
 * (`runTrajectoryRetentionBatches` from @principles/core/runtime — the exact
 * sweeper the host runtime and workers call) over the fixture's
 * trajectory.db with the given cutoff. Fixture rows are AGED by the test
 * (mirroring the passage of time); the DELETION itself is always performed
 * by this production logic, never by test-side DELETEs.
 */
export function runRealRetentionSweep(snapshotDbPath, cutoffIso) {
  const db = new Database(snapshotDbPath);
  try {
    ensureTrajectoryRetentionIndexes(db);
    return runTrajectoryRetentionBatches(db, {
      policy: { batchSize: 500, runBudgetMs: 10_000 },
      cutoff: cutoffIso,
      hooks: { now: () => Date.now() },
    });
  } finally {
    db.close();
  }
}

/**
 * r5 Case H1/L: plant an immortal signal_confirmations row referencing the
 * given turn rowids (production writes such rows while the referenced turns
 * exist; the table is NOT swept, so the reference survives their deletion).
 */
export function plantSignalConfirmation(snapshotDbPath, { id, sessionId, userTurnRowid, referencesAssistantTurnId, createdAt }) {
  const db = new Database(snapshotDbPath);
  try {
    db.prepare(
      'INSERT INTO signal_confirmations (id, session_id, user_turn_rowid, occurrence_id, excerpt, terms_json, suggested_type, status, attempts, created_at, references_assistant_turn_id, assistant_turn_count_known, recent_assistant_turns_json)'
        + ' VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
    ).run(
      id,
      sessionId,
      userTurnRowid,
      `occ-${id}`,
      'planted confirmation excerpt',
      JSON.stringify(['term']),
      'correction',
      'confirmed',
      1,
      createdAt,
      referencesAssistantTurnId ?? null,
      1,
      '[]',
    );
  } finally {
    db.close();
  }
}

/** Count surviving rows of a swept table for a session (post-sweep assertion). */
export function countSessionRows(snapshotDbPath, table, sessionId) {
  const db = new Database(snapshotDbPath, { readonly: true });
  try {
    return db.prepare(`SELECT COUNT(*) AS n FROM ${table} WHERE session_id = ?`).get(sessionId).n;
  } finally {
    db.close();
  }
}

// ---------------------------------------------------------------------------
// Synthetic world builder (REAL schema, synthetic content)
// ---------------------------------------------------------------------------

export function buildWorld(label, options) {
  const root = fs.mkdtempSync(path.join(tmpRoot(), `pd-lab-probe-${label}-`));
  const snapshotDir = path.join(root, 'snapshot');
  const blobsDir = path.join(snapshotDir, 'blobs');
  fs.mkdirSync(blobsDir, { recursive: true });

  const bodyMarkers = [];
  const blobFiles = new Map(); // ref -> body

  const db = new Database(path.join(snapshotDir, 'trajectory.db'));
  applyTrajectorySchemaBase(db);

  // P2-4 (active-WAL test support): keep the auto checkpoint off so committed
  // frames stay in the -wal sidecar for the probe to recover.
  if (options.journalMode === 'wal') {
    db.pragma('journal_mode = WAL');
    db.pragma('wal_autocheckpoint = 0');
  }

  const omittedSampleRows = new Set(options.omitSampleRows ?? []);
  // Extra pain rows (r4: the /pd-pain-before-first-turn scenario needs an
  // explaining pain event at the session start, alongside the sample's own
  // pain row).
  const extraPainRows = options.extraPainRows ?? [];
  options.samples.forEach((sample, sampleIndex) => {
    if (omittedSampleRows.has(sample.caseId)) {
      return; // the test inserts this sample's rows itself (active-WAL scenario)
    }
    const painCreatedAt = sample.pain?.timeOverride ?? sample.createdAt ?? PAIN_AT;
    const painSession = sample.pain?.sessionOverride ?? sample.sessionId;
    const painId = sample.pain?.idOverride ?? sample.painId ?? sampleIndex + 1;
    if (sample.pain?.omitRow !== true) {
      db.prepare('INSERT INTO pain_events (id, session_id, source, score, created_at) VALUES (?, ?, ?, ?, ?)').run(
        painId,
        painSession,
        'user_frustration',
        80,
        painCreatedAt,
      );
    }
    for (const extra of extraPainRows) {
      db.prepare('INSERT INTO pain_events (id, session_id, source, score, created_at) VALUES (?, ?, ?, ?, ?)').run(
        extra.id,
        extra.sessionId,
        extra.source ?? 'user_frustration',
        extra.score ?? 80,
        extra.createdAt,
      );
    }
    const sessionId = sample.sessionId;
    if (sessionId.length === 0) {
      return; // no session to build turns for
    }
    if (sample.noSessionRows !== true && !options.sessions.some((s) => s.sessionId === sessionId)) {
      options.sessions.push({
        sessionId,
        startedAt: T0,
        userTurns: [{ turnIndex: 0 }],
        assistantTurns: [{ createdAt: T0 }],
      });
    }
  });

  for (const session of options.sessions) {
    if (!session.omitSessionRow) {
      db.prepare('INSERT INTO sessions (session_id, started_at, updated_at) VALUES (?, ?, ?)').run(
        session.sessionId,
        session.startedAt ?? T0,
        T0,
      );
    }
    for (const turn of session.userTurns ?? []) {
      const body = `user-body-${session.sessionId}-${turn.turnIndex}-CONFIDENTIAL-MARKER`;
      bodyMarkers.push(body);
      if (turn.blobRef) {
        blobFiles.set(turn.blobRef, `blob-body-${turn.blobRef}-CONFIDENTIAL-MARKER`);
      }
      db.prepare(
        'INSERT INTO user_turns (session_id, turn_index, raw_text, blob_ref, raw_excerpt, created_at) VALUES (?, ?, ?, ?, ?, ?)',
      ).run(session.sessionId, turn.turnIndex, turn.blobRef ? null : body, turn.blobRef ?? null, 'excerpt', turn.createdAt ?? T0);
    }
    for (const turn of session.assistantTurns ?? []) {
      const body = `assistant-body-${session.sessionId}-${bodyMarkers.length}-CONFIDENTIAL-MARKER`;
      bodyMarkers.push(body);
      if (turn.blobRef) {
        blobFiles.set(turn.blobRef, `blob-body-${turn.blobRef}-CONFIDENTIAL-MARKER`);
      }
      db.prepare(
        'INSERT INTO assistant_turns (session_id, run_id, provider, model, sanitized_text, usage_json, empathy_signal_json, blob_ref, raw_excerpt, created_at)'
          + ' VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
      ).run(session.sessionId, 'run-1', 'prov', 'model', turn.blobRef ? '[blob]' : body, '{}', '{}', turn.blobRef ?? null, 'excerpt', turn.createdAt ?? T0);
    }
    let callIndex = 0;
    for (const call of session.toolCalls ?? []) {
      callIndex += 1;
      // resultPreview: null is a REAL producer state (no result → NULL preview,
      // after-tool-call-helpers.ts) and must be plantable — only an UNSET
      // field defaults to the healthy short 'ok' preview. createdAt defaults
      // to T0 (pre-trigger) and can be overridden per call.
      const preview = call.resultPreview === undefined ? 'ok' : call.resultPreview;
      if (preview !== null && preview.length > 20) {
        bodyMarkers.push(preview);
      }
      db.prepare(
        'INSERT INTO tool_calls (session_id, tool_name, outcome, params_json, result_preview, created_at) VALUES (?, ?, ?, ?, ?, ?)',
      ).run(session.sessionId, `tool-${callIndex}`, 'success', call.paramsJson ?? '{}', preview, call.createdAt ?? T0);
    }
  }
  if (options.journalMode === 'wal') {
    if (options.keepOpen !== true) {
      // Silent-WAL scenario: a clean close checkpoints and REMOVES the
      // -wal/-shm sidecars; the header keeps journal_mode=WAL.
      db.close();
    }
  } else {
    db.pragma('journal_mode = DELETE');
    db.close();
  }
  // With keepOpen the writer connection stays open so committed frames remain
  // un-checkpointed in -wal (active-WAL scenario); the caller closes it.
  // Manifest and dataset are written before any early return below.

  for (const [ref, extraBody] of options.blobBodies ?? new Map()) {
    blobFiles.set(ref, extraBody);
  }
  const dbOnly = options.fidelityMode === 'DB_ONLY';
  // Phase 1.5 snapshot contract: BOTH modes declare state.db as a captured
  // component (DB_ONLY = the two DBs without blobs). The synthetic state.db
  // is an empty (valid) SQLite file — the probe verifies presence + digest,
  // and the state→trajectory cross-check stays a documented blind spot.
  const stateDb = new Database(path.join(snapshotDir, 'state.db'));
  stateDb.close();
  const files = [];
  for (const [ref, body] of blobFiles) {
    if (dbOnly) {
      continue; // a DB_ONLY world has no blob store at all
    }
    fs.writeFileSync(path.join(blobsDir, ref), body, 'utf8');
    files.push({
      path: `blobs/${ref}`,
      ref,
      bytes: Buffer.byteLength(body, 'utf8'),
      sha256: createHash('sha256').update(body, 'utf8').digest('hex'),
      referenceCount: 1,
      referencedBy: ['assistant_turns'],
    });
  }
  if (options.corruptManifestEntry) {
    for (const entry of files) {
      options.corruptManifestEntry(entry);
    }
  }
  if (options.dropBlob) {
    fs.rmSync(path.join(blobsDir, options.dropBlob));
  }
  const filteredFiles = options.dropManifestEntry
    ? files.filter((entry) => entry.ref !== options.dropManifestEntry)
    : files;
  const manifest = {
    schema: 'pd-lab-blob-manifest.v1',
    generatedAt: '2026-11-20T00:00:00.000Z',
    sourceWorkspace: 'synthetic',
    blobDir: 'blobs',
    ok: true,
    consistencyStatus: 'CONSISTENT_WITHIN_WINDOW',
    consistencyReasons: [],
    files: filteredFiles,
    counts: { referencedDistinct: filteredFiles.length, referencedRows: filteredFiles.length, copied: filteredFiles.length, orphansNotCopied: 0 },
  };
  if (!dbOnly) {
    fs.writeFileSync(path.join(snapshotDir, 'blob-manifest.json'), JSON.stringify(manifest, null, 2), 'utf8');
  }

  // Phase 1.5: every world declares its fidelity mode via the pd-lab-snapshot.v1
  // manifest — the probe refuses a bare DB pair (snapshot_manifest_missing).
  const stateDbSha = sha256File(path.join(snapshotDir, 'state.db'));
  const trajectoryDbSha = sha256File(path.join(snapshotDir, 'trajectory.db'));
  const blobManifestSha = dbOnly ? null : sha256File(path.join(snapshotDir, 'blob-manifest.json'));
  // PD Phase 1.5 (review round 2): WAL worlds declare their sidecar state.
  // keepOpen worlds keep an ACTIVE sidecar for the probe to recover →
  // CAPTURED. A clean close checkpoints and REMOVES the sidecars (header
  // stays WAL-mode) → ABSENT. journal-delete worlds have no sidecar → no
  // declaration needed.
  const trajectoryWal = options.journalMode === 'wal'
    ? (options.keepOpen === true ? 'CAPTURED' : 'ABSENT')
    : undefined;
  const snapshotManifest = {
    schema: 'pd-lab-snapshot.v1',
    snapshotId: `synthetic-${label}`,
    fidelityMode: dbOnly ? 'DB_ONLY' : 'FULL_FIDELITY',
    capturedAt: '2026-11-20T00:00:00.000Z',
    consistencyStatus: 'CONSISTENT_WITHIN_WINDOW',
    components: {
      stateDb: { status: 'CAPTURED', path: 'state.db', sha256: stateDbSha },
      trajectoryDb: {
        status: 'CAPTURED',
        path: 'trajectory.db',
        sha256: trajectoryDbSha,
        ...(trajectoryWal !== undefined ? { wal: trajectoryWal } : {}),
      },
      blobStore: dbOnly
        ? {
            status: 'NOT_CAPTURED',
            reason: 'synthetic DB_ONLY fixture: blob store deliberately absent to exercise the DB_ONLY contract',
            affectedResearchPaths: ['PIPELINE_REPLAY', 'EXPECTATION_LABELING', 'BEHAVIOR_BRANCH'],
          }
        : {
            status: 'CAPTURED',
            manifestPath: 'blob-manifest.json',
            manifestSchema: 'pd-lab-blob-manifest.v1',
            manifestSha256: blobManifestSha,
          },
    },
    scope: { caseIds: options.samples.map((s) => s.caseId), blobSelection: 'REQUIRED_LINKED_TURNS_ONLY' },
    capture: {
      executor: 'pd-lab-probe-test-fixture',
      toolVersion: 'synthetic',
      decisionRefs: { d3: 'D3-SYNTHETIC-FIXTURE', d6: 'D6-SYNTHETIC-FIXTURE' },
    },
  };
  fs.writeFileSync(path.join(snapshotDir, 'snapshot-manifest.json'), JSON.stringify(snapshotManifest, null, 2), 'utf8');

  const dataset = {
    spec: 'PD-SPEC-001',
    frozenAt: '2026-11-15T00:00:00.000Z',
    samples: options.samples.map((sample, sampleIndex) => ({
      experimentPainId: sample.caseId,
      painEvent: {
        id: sample.pain?.idOverride ?? sample.painId ?? sampleIndex + 1,
        session_id: sample.sessionId,
        source: 'user_frustration',
        score: 80,
        reason: sample.reason ?? 'synthetic reason',
        created_at: sample.createdAt ?? PAIN_AT,
        host_kind: sample.hostKind ?? 'openclaw',
      },
      evidenceRefs: sample.evidenceRefs ?? [],
    })),
  };
  const datasetPath = path.join(root, 'dataset.json');
  fs.writeFileSync(datasetPath, JSON.stringify(dataset, null, 2), 'utf8');

  // Active-WAL scenario: the caller receives the OPEN writer connection and
  // must close it itself (world.db.close()) after inserting its own committed
  // rows; those frames stay un-checkpointed in -wal for the probe to recover.
  // Phase 1.5: after such caller-side writes the snapshot manifest's
  // trajectory digest no longer matches the checkpointed main file — the
  // caller invokes world.refreshSnapshotManifest() BEFORE running the probe.
  const writeSnapshotManifestFile = () => {
    const updated = {
      ...snapshotManifest,
      components: {
        ...snapshotManifest.components,
        stateDb: { status: 'CAPTURED', path: 'state.db', sha256: sha256File(path.join(snapshotDir, 'state.db')) },
        trajectoryDb: {
          status: 'CAPTURED',
          path: 'trajectory.db',
          sha256: sha256File(path.join(snapshotDir, 'trajectory.db')),
          // Preserve the WAL binding declaration across re-materialize.
          ...(snapshotManifest.components.trajectoryDb.wal !== undefined ? { wal: snapshotManifest.components.trajectoryDb.wal } : {}),
        },
        blobStore: dbOnly
          ? snapshotManifest.components.blobStore
          : { ...snapshotManifest.components.blobStore, manifestSha256: sha256File(path.join(snapshotDir, 'blob-manifest.json')) },
      },
    };
    fs.writeFileSync(path.join(snapshotDir, 'snapshot-manifest.json'), JSON.stringify(updated, null, 2), 'utf8');
    return updated;
  };
  return {
    root,
    datasetPath,
    snapshotDir,
    outDir: path.join(root, 'probe-out'),
    bodyMarkers,
    db: options.keepOpen === true ? db : null,
    journalMode: options.journalMode === 'wal' ? 'wal' : 'delete',
    refreshSnapshotManifest: writeSnapshotManifestFile,
  };
}

/** A fully valid single-session, single-sample world (the positive control). */
export function buildHealthyWorld(label) {
  return buildWorld(label, {
    sessions: [
      {
        sessionId: 'sess-healthy',
        startedAt: T0,
        userTurns: [{ turnIndex: 0 }, { turnIndex: 1, createdAt: T1 }],
        assistantTurns: [{ createdAt: T0 }, { createdAt: T1 }],
        toolCalls: [{ paramsJson: '{"cmd":"ls"}', resultPreview: 'ok' }],
      },
    ],
    samples: [{ caseId: 'S01', sessionId: 'sess-healthy', evidenceRefs: ['session:sess-healthy'] }],
  });
}

/** Write JSON at a fixed filename inside a test-owned directory. */
export function writeJson(root, name, value) {
  const file = path.join(root, name);
  fs.writeFileSync(file, JSON.stringify(value, null, 2), 'utf8');
  return file;
}

/**
 * Phase 1.5: argv fragment binding a run to the fixture D6 owner decision.
 * Per-case grants (healthyAuthorizations / fullGrant) carry
 * HEALTHY_D6_DECISION_ID; this writes the matching decision file (bound to
 * the world's dataset digest) and returns the argv that passes it. Without
 * a bound decision, a caller-supplied per-case grant cannot become
 * `granted` — the probe degrades it to AUTHORIZATION_UNVERIFIED.
 */
export function d6FixtureArgs(world, overrides = {}) {
  const purpose = overrides.purpose ?? 'pd-lab-admission-probe';
  const file = path.join(world.root, purpose === 'pd-lab-admission-probe' ? 'd6-fixture.json' : `d6-fixture-${purpose}.json`);
  try {
    // Read-first (CodeQL js/file-system-race, PRI-1138 single-fd precedent):
    // an existing fixture decision from an earlier call in this process is
    // reused as-is; probing by READ avoids the exists-then-write TOCTOU.
    fs.readFileSync(file, 'utf8');
  } catch (err) {
    // Review round 2: create ONLY on ENOENT — any other read failure (a
    // locked/corrupt file) must surface as itself, not be masked by an
    // EEXIST from an exclusive create.
    if (isPlainObjectErr(err) && err.code === 'ENOENT') {
      fs.writeFileSync(file, JSON.stringify(d6DecisionFixture(sha256File(world.datasetPath), { topLevel: { purpose } }), null, 2), { encoding: 'utf8', flag: 'wx' });
    } else {
      throw err;
    }
  }
  return ['--d6-decision', file];
}

function isPlainObjectErr(value) {
  return typeof value === 'object' && value !== null && Object.hasOwn(value, 'code');
}

/** Read the probe's output artifacts. */
export function readOut(outDir, verifyMode = false) {
  const report = JSON.parse(fs.readFileSync(path.join(outDir, 'admission-report.json'), 'utf8'));
  const queue = JSON.parse(fs.readFileSync(path.join(outDir, 'remediation-queue.json'), 'utf8'));
  const groups = verifyMode ? null : JSON.parse(fs.readFileSync(path.join(outDir, 'source-groups.json'), 'utf8'));
  return { report, groups, queue };
}

export function codesOf(out, caseId) {
  return out.report.perSample.find((s) => s.caseId === caseId).problems.map((p) => p.code);
}

export function healthyExpectations() {
  return { S01: { expectationId: 'exp-1', basis: 'EXPLICIT_AT_TIME', resolved: true, visibleAt: T0, dependsOnToolOutput: false } };
}

/** Phase 1.5: the decisionId every healthy per-case grant binds to. */
export const HEALTHY_D6_DECISION_ID = 'D6-TEST-FIXTURE';

/**
 * Phase 1.5 D6 owner-decision fixture: the extended record shape the probe
 * verifies (decisionId / purpose / validity window / approvalEvidence plus
 * the P1-6 frozen parameters). `datasetSha256` must be the digest of the
 * dataset the run probes; `expiresAt` defaults far enough out for any test.
 */
export function d6DecisionFixture(datasetSha256, overrides = {}) {
  return {
    kind: 'owner-decision',
    approved: true,
    decisionId: HEALTHY_D6_DECISION_ID,
    purpose: 'pd-lab-admission-probe',
    approvalEvidence: 'synthetic fixture: no external Owner approval exists for test worlds',
    effectiveAt: '2020-01-01T00:00:00.000Z',
    expiresAt: '2099-01-01T00:00:00.000Z',
    decidedBy: 'O1',
    decidedAt: '2026-11-20T00:00:00.000Z',
    scope: 'd6',
    parameters: {
      datasetSha256,
      sampleRange: 'synthetic-fixture',
      storageScope: 'artifacts/pd-lab',
      dataSource: 't1-synthetic-snapshot',
      retentionDays: 90,
      ...overrides.parameters,
    },
    ...overrides.topLevel,
  };
}

export function healthyAuthorizations() {
  // A FULLY verifiable grant (CONTRACT §2.1: scope, purpose, validity window,
  // withdrawal state) PLUS the Phase 1.5 decisionId binding: the grant
  // derives from the run's verified D6 decision, so a caller-supplied file
  // alone never dissolves AUTHORIZATION_UNVERIFIED.
  return {
    S01: {
      status: 'granted',
      scope: 'full_fidelity',
      purpose: 'pd-lab-admission-probe',
      effectiveAt: '2020-01-01T00:00:00.000Z',
      expiresAt: '2099-01-01T00:00:00.000Z',
      decisionId: HEALTHY_D6_DECISION_ID,
    },
  };
}

/** A full valid grant for an arbitrary caseId (positive control building block). */
export function fullGrant(caseId) {
  return {
    status: 'granted',
    scope: 'full_fidelity',
    purpose: 'pd-lab-admission-probe',
    effectiveAt: '2020-01-01T00:00:00.000Z',
    expiresAt: '2099-01-01T00:00:00.000Z',
    decisionId: HEALTHY_D6_DECISION_ID,
  };
}

/** Parse the last stderr line of a failed probe run into its structured reason. */
export function stderrReason(run) {
  return JSON.parse(run.stderr.trim().split('\n').pop());
}
