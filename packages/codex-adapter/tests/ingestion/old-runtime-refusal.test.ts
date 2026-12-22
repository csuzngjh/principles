import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

// A mixed install (new codex-adapter + older host-runtime without the atomic
// transcript handoff) must refuse before decoding or writing anything.
vi.mock('@principles/host-runtime', async (importOriginal) => ({
  ...await importOriginal<typeof import('@principles/host-runtime')>(),
  runCodexTranscriptIngestion: undefined,
  GOVERNANCE_ADMISSION_DEGRADATION_WARNING: undefined,
}));

import { ingestCodexConversation, catchUpCodexIngestion } from '../../src/index.js';
import { listGovernanceObservations, readGovernanceCheckpoint } from '@principles/host-runtime';
import { writeGrantedCodexConsent } from '../helpers/consent.js';
import { initializeCodexRuntimeBaseline } from '../helpers/runtime-baseline.js';

const FIXTURES = new URL('../fixtures/g1-contract/', import.meta.url);
const ROOT_SESSION = '01a048ae-b2a5-71a1-9faf-0226980f98ff';
const TURN_1 = '01a048ae-b344-7eb2-804b-a2fa34302fb3';
const ROLLOUT_UUID = '01a048ae-b2a5-71a1-9faf-0226980f98ff';

let workspaceDir: string;
let codexHome: string;
let transcriptPath: string;

beforeEach(() => {
  workspaceDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pd-codex-old-runtime-'));
  fs.mkdirSync(path.join(workspaceDir, '.state'), { recursive: true });
  initializeCodexRuntimeBaseline(workspaceDir);
  writeGrantedCodexConsent(workspaceDir);
  codexHome = fs.mkdtempSync(path.join(os.tmpdir(), 'pd-codex-old-home-'));
  const sessions = path.join(codexHome, 'sessions', '2026', '08', '28');
  fs.mkdirSync(sessions, { recursive: true });
  transcriptPath = path.join(sessions, `rollout-2026-08-28T22-03-23-${ROLLOUT_UUID}.jsonl`);
  fs.copyFileSync(new URL('transcripts/normal-tool-final-turn.jsonl', FIXTURES), transcriptPath);
});

afterEach(() => {
  fs.rmSync(workspaceDir, { recursive: true, force: true });
  fs.rmSync(codexHome, { recursive: true, force: true });
});

function stopPayload(): Record<string, unknown> {
  return {
    session_id: ROOT_SESSION,
    turn_id: TURN_1,
    transcript_path: transcriptPath,
    cwd: workspaceDir,
    hook_event_name: 'Stop',
    model: 'gpt-5.6-sol',
    permission_mode: 'bypassPermissions',
    stop_hook_active: false,
    last_assistant_message: 'FIXTURE-A-DONE',
  };
}

describe('Codex transcript ingestion with an older host-runtime', () => {
  it('refuses before decoding, writing observations, or advancing the checkpoint', () => {
    expect(typeof catchUpCodexIngestion).toBe('function');
    const read = vi.fn(() => { throw new Error('legacy runtime must not read transcript bytes'); });
    const result = ingestCodexConversation(stopPayload(), 'turn_complete', { workspaceDir, env: { CODEX_HOME: codexHome }, port: { read } });
    expect(read).not.toHaveBeenCalled();
    expect(result).toMatchObject({ status: 'degraded', reason: 'codex_ingestion_runtime_requires_update' });
    expect(readGovernanceCheckpoint({ workspaceDir, hostKind: 'codex', rolloutIdentity: ROLLOUT_UUID })).toBeNull();
    expect(listGovernanceObservations({ workspaceDir })).toMatchObject({ ok: true, observations: [] });
  });
});
