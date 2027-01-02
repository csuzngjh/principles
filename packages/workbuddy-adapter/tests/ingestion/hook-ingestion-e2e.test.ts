import { getDefaultPdConfig, invalidatePainSignalBridge, SqliteConnection } from '@principles/core/runtime';
import { runStage2CorrectionCycle } from '@principles/host-runtime';
/**
 * End-to-end wiring proof (PRI-1171 P2, tickets ⑤/⑥).
 *
 * Unlike pipeline-integration.test.ts — which drives the seam directly — this
 * suite spawns the REAL built hook entry process with a REAL governance
 * workspace, REAL flag config, REAL v3 consent ledger and a REAL WorkBuddy
 * transcript on disk, then reads trajectory.db to prove that a Stop hook
 * actually writes WorkBuddy observations for the downstream data pipeline.
 *
 * Privacy invariants are asserted at the same boundary: flag-off, missing
 * consent and revoked consent all produce ZERO transcript port calls and zero
 * rows (SPEC §8.2 / §10).
 */
import fs from 'node:fs';
import path from 'node:path';
import Database from 'better-sqlite3';
import { afterAll, describe, expect, it, vi } from 'vitest';
import { applyTrajectorySchemaBase } from '@principles/core/runtime';
import {
  listGovernanceObservations,
  readGovernanceCheckpoint,
  readConversationIngestionConsent,
  recordConversationIngestionConsent,
  type TranscriptPort,
} from '@principles/host-runtime';
import { createSpawnStartBarrier, runEntry, runEntryAsync } from '../helpers/hook-runner.js';
import { cleanupTempDirs, makeGovernance, makeHome } from '../helpers/workbench.js';
import { ingestWorkbuddyConversation, workbuddyIngestionHints } from '../../src/ingestion/ingestion.js';
import { catchUpWorkbuddyIngestion } from '../../src/ingestion/catch-up.js';

afterAll(cleanupTempDirs);

const SESSION_ID = 'a1b2c3d4-1111-4222-8333-444455556666';
const OWNER_TEXT = '请对 PR 2534 做评审，确认 WorkBuddy 对话真正落库';
const HOST_CONTEXT = [
  '<system-reminder data-role="user-context">',
  '<user_info>OS Version: win32',
  `AGENTS.md constitution ${'x'.repeat(400)}`,
  '</user_info></system-reminder>',
  '<system-reminder data-role="additional-data"><current_time>2026-11-11</current_time></system-reminder>',
].join('\n');

/** Runtime-contract guard for parsed fixture JSON (rc-1). */
function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

interface FixtureOptions {
  ingestionFlag: boolean;
  consent?: 'granted' | 'revoked';
}

interface Fixture {
  home: string;
  workspaceDir: string;
  transcriptPath: string;
  payload: Record<string, unknown>;
}

/**
 * Build one REAL on-disk fixture: WorkBuddy home + transcript, PD workspace
 * config, optional consent ledger and a Stop payload pointing at all three.
 */
function makeFixture(options: FixtureOptions): Fixture {
  const home = makeHome();
  const workspaceDir = makeGovernance(home, { workbuddyFlag: true });

  // Enable (or explicitly disable) the ingestion flag in the REAL workspace
  // config. host.workbuddy is already enabled by makeGovernance.
  const configPath = path.join(workspaceDir, '.pd', 'config.yaml');
  const parsed: unknown = JSON.parse(fs.readFileSync(configPath, 'utf8'));
  if (!isRecord(parsed) || !isRecord(parsed.features)) throw new Error('governance config has no features mapping');
  // `source` is optional in validateFeatureFlagEntry; when present it must be
  // owner|system. Omit it so the override stays a plain workspace decision.
  parsed.features['workbuddy_conversation_ingestion'] = { category: 'quiet', enabled: options.ingestionFlag };
  fs.writeFileSync(configPath, JSON.stringify(parsed));

  fs.mkdirSync(path.join(workspaceDir, '.state'), { recursive: true });
  // An INITIALIZED workspace store — the documented precondition of the
  // governance features (`pd runtime init`; `openAdmissionStore` refuses an
  // unversioned file): the versioned trajectory baseline. A bare empty file
  // would leave the admission store unopenable, and the Stop hook's wait
  // wake-up then reports that store condition instead of staying silent.
  const trajectory = new Database(path.join(workspaceDir, '.state', 'trajectory.db'));
  try {
    applyTrajectorySchemaBase(trajectory);
  } finally {
    trajectory.close();
  }

  if (options.consent !== undefined) {
    const recorded = recordConversationIngestionConsent(workspaceDir, 'workbuddy', {
      decision: options.consent,
      decidedVia: 'owner_directive',
      disclosureVersion: 'wb-2026-11-11',
      evidenceRef: 'test: explicit Owner directive for WorkBuddy ingestion',
    });
    if (!recorded.ok) throw new Error(`consent fixture write failed: ${recorded.reason}`);
  }

  // Real on-disk WorkBuddy transcript under <home>/.workbuddy/projects/<encoded-cwd>/.
  const projectDir = path.join(home, '.workbuddy', 'projects', 'd-Synth-wb');
  fs.mkdirSync(projectDir, { recursive: true });
  const transcriptPath = path.join(projectDir, `${SESSION_ID}.jsonl`);
  const now = Date.now();
  fs.writeFileSync(transcriptPath, [
    JSON.stringify({ id: '00000000-0000-4000-8000-000000000001', timestamp: now, type: 'message', role: 'user', sessionId: SESSION_ID, content: [{ type: 'input_text', text: `${HOST_CONTEXT}\n<user_query>${OWNER_TEXT}</user_query>` }] }),
    JSON.stringify({ id: '00000000-0000-4000-8000-000000000002', timestamp: now + 1, type: 'message', role: 'assistant', sessionId: SESSION_ID, content: [{ type: 'output_text', text: '已收到评审请求' }] }),
  ].join('\n') + '\n');

  const payload = {
    hook_event_name: 'Stop',
    session_id: SESSION_ID,
    transcript_path: transcriptPath,
    stop_hook_active: false,
    generation_id: 'generation-0001',
  };
  return { home, workspaceDir, transcriptPath, payload };
}

/** List the rollout's persisted observations, failing the test if the store degrades. */
function rowsOf(workspaceDir: string) {
  const listed = listGovernanceObservations({ workspaceDir, rolloutIdentity: SESSION_ID });
  expect(listed.ok).toBe(true);
  if (!listed.ok) return [];
  return listed.observations;
}

describe('real Stop hook → trajectory.db', () => {
  it('writes WorkBuddy observations with the Owner utterance when all three gates are open', () => {
    const fixture = makeFixture({ ingestionFlag: true, consent: 'granted' });
    const result = runEntry(fixture.home, JSON.stringify(fixture.payload), 'Stop');
    expect(result.status).toBe(0);
    expect(result.stdout).toBe('');
    // A decode/config failure also yields zero rows — assert a CLEAN neutral
    // result so these negative cases cannot pass as false greens.
    expect(result.stderr).toBe(''); // neutral: WorkBuddy injects any stdout into model context

    const rows = rowsOf(fixture.workspaceDir);
    expect(rows.length, `hook stderr: ${result.stderr}`).toBeGreaterThanOrEqual(2);
    const user = rows.find((row) => row.kind === 'user_turn');
    expect(user?.visibleText).toBe(OWNER_TEXT);
    expect(user?.visibleText).not.toContain('system-reminder');
    expect(user?.completeness).toBe('complete');
    expect(rows.some((row) => row.kind === 'assistant_turn')).toBe(true);

    const checkpoint = readGovernanceCheckpoint({ workspaceDir: fixture.workspaceDir, hostKind: 'workbuddy', rolloutIdentity: SESSION_ID });
    expect(checkpoint !== null && 'byteOffset' in checkpoint ? checkpoint.byteOffset : 0).toBeGreaterThan(0);
  });

  it('a successful ingestion that only SKIPPED routine records reports `skipped`, never `degraded` (review P2-9)', () => {
    const fixture = makeFixture({ ingestionFlag: true, consent: 'granted' });
    fs.appendFileSync(fixture.transcriptPath, JSON.stringify({
      id: '00000000-0000-4000-8000-000000000003',
      timestamp: Date.now() + 2,
      type: 'session-meta',
      sessionId: SESSION_ID,
    }) + '\n');

    const result = runEntry(fixture.home, JSON.stringify(fixture.payload), 'Stop');
    expect(result.status).toBe(0);
    expect(result.stdout).toBe('');
    // rc-9: the skip stays observable, but it is routine — not a degradation.
    expect(result.stderr).toContain('status=skipped');
    expect(result.stderr).toContain('wb_skipped:session-meta');
    expect(result.stderr).not.toContain('status=degraded');
    expect(rowsOf(fixture.workspaceDir).length).toBeGreaterThanOrEqual(2);
  });

  it('writes ZERO rows and stays neutral when the ingestion flag is off', () => {
    const fixture = makeFixture({ ingestionFlag: false, consent: 'granted' });
    const result = runEntry(fixture.home, JSON.stringify(fixture.payload), 'Stop');
    expect(result.status).toBe(0);
    expect(result.stdout).toBe('');
    // A decode/config failure also yields zero rows — assert a CLEAN neutral
    // result so these negative cases cannot pass as false greens.
    expect(result.stderr).toBe('');
    expect(rowsOf(fixture.workspaceDir)).toHaveLength(0);
  });

  it('self-assembles learning authorization on first active hook when no consent record exists (SPEC-PD-ZERO-CONFIG-LEARNING-001)', () => {
    // Intentional contract update: absent consent is a never-asked state, not
    // a refusal — installing/using PD IS the learning authorization, so the
    // first active hook materializes the default grant and ingestion proceeds.
    // The negative invariant survives in the REVOKED case below, which stays
    // terminal and zero-row.
    const fixture = makeFixture({ ingestionFlag: true });
    const result = runEntry(fixture.home, JSON.stringify(fixture.payload), 'Stop');
    expect(result.status).toBe(0);
    expect(rowsOf(fixture.workspaceDir).length).toBeGreaterThanOrEqual(2);
    const read = readConversationIngestionConsent(fixture.workspaceDir, 'workbuddy');
    expect(read.ok && read.record?.decision).toBe('granted');
    expect(read.ok && read.record?.decidedVia).toBe('install_default');
  });

  it('writes ZERO rows after consent is revoked', () => {
    const fixture = makeFixture({ ingestionFlag: true, consent: 'revoked' });
    const result = runEntry(fixture.home, JSON.stringify(fixture.payload), 'Stop');
    expect(result.status).toBe(0);
    expect(result.stdout).toBe('');
    expect(result.stderr).toBe('');
    expect(rowsOf(fixture.workspaceDir)).toHaveLength(0);
  });

  it('positive control: with every gate OPEN a decode failure still yields status 0 + zero rows, but a NON-empty stderr', () => {
    // This is the assertion-discrimination proof for the negative cases above:
    // the same observable "status 0 / zero rows" can come from a real failure,
    // and only the stderr/stdout assertions tell the two apart.
    const fixture = makeFixture({ ingestionFlag: true, consent: 'granted' });
    const brokenPayload = {
      hook_event_name: 'Stop',
      session_id: SESSION_ID,
      stop_hook_active: false,
      // Neither transcript_path nor agent_transcript_path: the decoder must
      // fail loud even though all consent gates are open.
    };
    const result = runEntry(fixture.home, JSON.stringify(brokenPayload), 'Stop');
    expect(result.status).toBe(0);
    expect(result.stdout).toBe('');
    expect(result.stderr).not.toBe('');
    expect(result.stderr).toContain('transcript_path');
    expect(rowsOf(fixture.workspaceDir)).toHaveLength(0);
  });
});

describe('concurrency and revocation ordering (review P2-11)', () => {
  it('two concurrent Stop hooks for the same session stay clean and write no duplicate logical keys', { timeout: 60_000 }, async () => {
    const fixture = makeFixture({ ingestionFlag: true, consent: 'granted' });
    const barrier = createSpawnStartBarrier(2);
    const payload = JSON.stringify(fixture.payload);
    const [first, second] = await Promise.all([
      runEntryAsync(fixture.home, payload, 'Stop', { startBarrier: barrier }),
      runEntryAsync(fixture.home, payload, 'Stop', { startBarrier: barrier }),
    ]);
    for (const result of [first, second]) {
      expect(result.status).toBe(0);
      expect(result.stdout).toBe('');
      expect(result.stderr).toBe('');
      expect(result.startedAt).toBeDefined();
      expect(result.endedAt).toBeDefined();
    }
    // Real interval overlap, not serialization (the start barrier is the reason).
    expect(first.startedAt ?? 0).toBeLessThan(second.endedAt ?? 0);
    expect(second.startedAt ?? 0).toBeLessThan(first.endedAt ?? 0);

    const rows = rowsOf(fixture.workspaceDir);
    const keys = rows.map((row) => row.logicalKey);
    expect(keys.every((key) => typeof key === 'string' && key.length > 0)).toBe(true);
    expect(new Set(keys).size).toBe(keys.length);
    expect(rows.find((row) => row.kind === 'user_turn')?.visibleText).toBe(OWNER_TEXT);
  });

  it('revocation takes effect between two Stop runs: later turns are NOT ingested', () => {
    const fixture = makeFixture({ ingestionFlag: true, consent: 'granted' });
    const firstRun = runEntry(fixture.home, JSON.stringify(fixture.payload), 'Stop');
    expect(firstRun.stderr).toBe('');
    const before = rowsOf(fixture.workspaceDir);
    expect(before.length).toBeGreaterThanOrEqual(2);
    const checkpointBefore = readGovernanceCheckpoint({ workspaceDir: fixture.workspaceDir, hostKind: 'workbuddy', rolloutIdentity: SESSION_ID });

    fs.appendFileSync(fixture.transcriptPath, JSON.stringify({
      id: '00000000-0000-4000-8000-000000000009',
      timestamp: Date.now() + 5,
      type: 'message',
      role: 'user',
      sessionId: SESSION_ID,
      content: [{ type: 'input_text', text: '<user_query>撤销之后新增的一轮</user_query>' }],
    }) + '\n');

    const revoked = recordConversationIngestionConsent(fixture.workspaceDir, 'workbuddy', {
      decision: 'revoked',
      decidedVia: 'owner_directive',
      disclosureVersion: 'wb-2026-11-11',
      evidenceRef: 'test: Owner revoked between runs',
    });
    expect(revoked.ok).toBe(true);

    const secondRun = runEntry(fixture.home, JSON.stringify(fixture.payload), 'Stop');
    expect(secondRun.status).toBe(0);
    expect(secondRun.stdout).toBe('');
    expect(secondRun.stderr).toBe('');

    const after = rowsOf(fixture.workspaceDir);
    expect(after).toHaveLength(before.length);
    expect(after.some((row) => row.visibleText === '撤销之后新增的一轮')).toBe(false);
    const checkpointAfter = readGovernanceCheckpoint({ workspaceDir: fixture.workspaceDir, hostKind: 'workbuddy', rolloutIdentity: SESSION_ID });
    expect(checkpointAfter !== null && 'byteOffset' in checkpointAfter ? checkpointAfter.byteOffset : 0)
      .toBe(checkpointBefore !== null && 'byteOffset' in checkpointBefore ? checkpointBefore.byteOffset : 0);
  });
});

describe('ingestion orchestrator contracts', () => {
  it('bridges snake_case hook hints to the host-neutral HookHints contract', () => {
    expect(workbuddyIngestionHints({
      transcript_path: 'C:/transcripts/a.jsonl',
      agent_transcript_path: '',
      generation_id: 'gen-1',
    })).toEqual({ transcriptPath: 'C:/transcripts/a.jsonl', generationId: 'gen-1' });
    expect(workbuddyIngestionHints({ agent_transcript_path: 'C:/transcripts/b.jsonl' })).toEqual({ agentTranscriptPath: 'C:/transcripts/b.jsonl' });
    expect(workbuddyIngestionHints(null)).toEqual({});
  });

  it('short-circuits BEFORE any transcript port call when the flag is off or consent is absent', () => {
    let calls = 0;
    const spyPort: TranscriptPort = { read: () => { calls += 1; throw new Error('transcript port must not be reached'); } };
    const base = makeFixture({ ingestionFlag: true });

    const flagOff = ingestWorkbuddyConversation({
      workspaceDir: base.workspaceDir, rawPayload: base.payload, sessionId: SESSION_ID,
      ingestionEnabled: false, port: spyPort,
    });
    expect(flagOff.status).toBe('skipped');
    expect(calls).toBe(0);

    const noConsent = ingestWorkbuddyConversation({
      workspaceDir: base.workspaceDir, rawPayload: base.payload, sessionId: SESSION_ID,
      ingestionEnabled: true, port: spyPort,
    });
    expect(noConsent.status).toBe('skipped');
    expect(noConsent).toMatchObject({ reason: 'consent_not_granted:not_present' });
    expect(calls).toBe(0);
  });
});

describe('worker catch-up (ticket ⑤)', () => {
  it('drains lag appended after a bounded window / missed Stop hook', () => {
    const fixture = makeFixture({ ingestionFlag: true, consent: 'granted' });
    // A first pass commits the durable checkpoint at the original EOF.
    const first = ingestWorkbuddyConversation({
      workspaceDir: fixture.workspaceDir,
      rawPayload: fixture.payload,
      sessionId: SESSION_ID,
      ingestionEnabled: true,
      home: fixture.home,
    });
    expect(first.status).toBe('ingested');

    // The host appends another turn after that read — this is exactly the lag
    // the worker cycle must recover without a second Stop hook.
    const appended = JSON.stringify({
      id: '00000000-0000-4000-8000-000000000003',
      timestamp: Date.now() + 2,
      type: 'message',
      role: 'user',
      sessionId: SESSION_ID,
      content: [{ type: 'input_text', text: '<user_query>追补的一轮对话</user_query>' }],
    });
    fs.appendFileSync(fixture.transcriptPath, appended + '\n');

    const caught = catchUpWorkbuddyIngestion({
      workspaceDir: fixture.workspaceDir,
      ingestionEnabled: true,
      home: fixture.home,
    });
    expect(caught.status).toBe('ok');
    expect(caught.examined).toBeGreaterThanOrEqual(1);
    expect(caught.ingested).toBeGreaterThanOrEqual(1);
    expect(rowsOf(fixture.workspaceDir).some((row) => row.visibleText === '追补的一轮对话')).toBe(true);
  });

  it('does zero work when the ingestion flag is off', () => {
    const fixture = makeFixture({ ingestionFlag: false, consent: 'granted' });
    const caught = catchUpWorkbuddyIngestion({
      workspaceDir: fixture.workspaceDir,
      ingestionEnabled: false,
      home: fixture.home,
    });
    expect(caught.status).toBe('skipped');
    expect(caught.examined).toBe(0);
    expect(rowsOf(fixture.workspaceDir)).toHaveLength(0);
  });
});

describe('native transcript to semantic correction verdict', () => {
  it.each([
    { text: 'The approved work keeps returning to my desk unstarted. Please carry out the existing decision.', positive: true },
    { text: 'Please submit this document for approval.', positive: false },
  ])('records one semantic verdict and does not duplicate it on replay: $text', async ({ text, positive }) => {
    const { home, workspaceDir, transcriptPath, payload } = makeFixture({ ingestionFlag: true, consent: 'granted' });
    const config = getDefaultPdConfig();
    config.features.automatic_pain_submission = { category: 'quiet', enabled: true };
    config.features['host.workbuddy'] = { category: 'quiet', enabled: true };
    config.features.workbuddy_live_keyword_pain = { category: 'quiet', enabled: true };
    config.features.workbuddy_conversation_ingestion = { category: 'quiet', enabled: true };
    const state = new SqliteConnection(workspaceDir);
    try { state.getDb(); } finally { state.close(); }
    config.runtimeProfiles['pd.default'] = { type: 'pi-ai', provider: 'local-test', model: 'fixture', apiKeyEnv: 'PD_NATIVE_CUE_TEST_KEY', baseUrl: 'http://127.0.0.1:1/v1' };
    config.internalAgents.defaultRuntime = 'pd.default';
    fs.writeFileSync(path.join(workspaceDir, '.pd', 'config.yaml'), JSON.stringify(config));
    vi.stubEnv('PD_NATIVE_CUE_TEST_KEY', 'fixture');
    const now = Date.now();
    const prior = 'I paused the approved task to ask for approval again.';
    const id = '00000000-0000-4000-8000-000000000007';
    const generation = '94000000-0000-4000-8000-000000000007';
    const key = `wb|${SESSION_ID}|${id}`;
    const transcript = [
      { id: '00000000-0000-4000-8000-000000000001', timestamp: now - 3000, type: 'message', sessionId: SESSION_ID, role: 'assistant', content: [{ type: 'output_text', text: prior }], providerData: { messageId: 'msg_prior' } },
      { id, timestamp: now - 2000, type: 'message', sessionId: SESSION_ID, role: 'user', content: [{ type: 'input_text', text: `<user_query>${text}</user_query>` }],
        providerData: { startsNewUserRequest: true, conversationRequestId: generation },
        _meta: { baggage: `codebuddy.session_id=${SESSION_ID},codebuddy.conversation_request_id=${generation}` } },
    ];
    fs.writeFileSync(transcriptPath, transcript.map(row => JSON.stringify(row)).join('\n') + '\n');
    const ingest = () => ingestWorkbuddyConversation({ workspaceDir, rawPayload: payload, sessionId: SESSION_ID, ingestionEnabled: true, home });
    const db = new Database(path.join(workspaceDir, '.state', 'trajectory.db'), { readonly: true });
    try {
      expect(ingest().status).toBe('ingested');
      expect(db.prepare('SELECT visible_text, completeness, native_trigger_key FROM governance_observations WHERE logical_key=?').get(key))
        .toEqual({ visible_text: text, completeness: 'complete', native_trigger_key: JSON.stringify(['workbuddy', SESSION_ID, generation]) });
      const feedback = () => db.prepare('SELECT recalled,outcome FROM governance_cue_feedback WHERE detection_key=?').all(key);
      expect(feedback()).toEqual([{ recalled: 0, outcome: 'unknown' }]);
      const classifier = vi.fn(async (utterance: string) => {
        expect(utterance).toBe(text);
        return { is_feedback: positive, type: positive ? 'correction' as const : 'none' as const, confidence: 0.98, reason: positive ? 'Approved work was left undone.' : 'Ordinary request.' };
      });
      const cycle = () => runStage2CorrectionCycle({ workspaceDir, discoveryHost: 'workbuddy', classifier, now: new Date() });
      expect((await cycle()).admitted).toBe(positive ? 1 : 0);
      ingest();
      await cycle();
      expect(classifier).toHaveBeenCalledTimes(1);
      expect(feedback()).toEqual([{ recalled: 0, outcome: positive ? 'miss' : 'tn' }]);
      const admitted = db.prepare("SELECT canonical_pain_id FROM governance_signal_admissions WHERE logical_observation_key=? AND decision='admitted'").all(key);
      expect(admitted).toEqual(positive ? [{ canonical_pain_id: expect.any(String) }] : []);
    } finally {
      db.close();
      invalidatePainSignalBridge(workspaceDir);
      vi.unstubAllEnvs();
    }
  });
});
