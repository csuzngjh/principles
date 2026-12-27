import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import {
  attestHostDecisionInvocation,
  DECISION_ATTESTATION_VERSION,
  digestDecisionRegistrationInput,
  readHostDecisionAttestation,
} from '../src/decision-delivery/host-decision-attestation.js';

let tempRoot = '';
let governanceWorkspace = '';
let projectRoot = '';

beforeEach(() => {
  tempRoot = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'pd-decision-attestation-')));
  governanceWorkspace = path.join(tempRoot, 'gov');
  projectRoot = path.join(tempRoot, 'proj');
  fs.mkdirSync(path.join(governanceWorkspace, '.pd'), { recursive: true });
  fs.mkdirSync(projectRoot, { recursive: true });
  fs.writeFileSync(path.join(governanceWorkspace, '.pd', 'state.db'), 'stub-db');
});

afterEach(() => {
  fs.rmSync(tempRoot, { recursive: true, force: true });
});

describe('digestDecisionRegistrationInput', () => {
  it('produces identical SHA-256 hex digest regardless of object key order', () => {
    const a = digestDecisionRegistrationInput({ z: 1, nested: { b: true, a: [1, { y: 2, x: 3 }] } });
    const b = digestDecisionRegistrationInput({ nested: { a: [1, { x: 3, y: 2 }], b: true }, z: 1 });
    expect(a).toMatch(/^[a-f0-9]{64}$/);
    expect(a).toBe(b);
  });

  it('handles non-serializable inputs deterministically without throwing', () => {
    const circular: Record<string, unknown> = { ok: true };
    circular.self = circular;
    const digest = digestDecisionRegistrationInput({ big: 12n, circular });
    expect(digest).toMatch(/^[a-f0-9]{64}$/);
  });
});

describe('host-decision-attestation', () => {
  it('publishes and reads an attestation under decision-attestations/<host>', () => {
    const request = { situation: 'substantial', decision: 'Proceed with scoped edit.' };
    const nowMs = 1_700_000_000_000;
    const attested = attestHostDecisionInvocation({
      governanceWorkspace,
      host: 'codex',
      sessionId: 'session-1',
      turnId: 'turn-1',
      callId: 'call-1',
      projectRoot,
      request,
      nowMs,
    });
    expect(attested.status).toBe('attested');
    if (attested.status !== 'attested') return;
    expect(attested.attestation.version).toBe(DECISION_ATTESTATION_VERSION);
    expect(attested.attestation.host).toBe('codex');
    expect(attested.attestation.projectRoot).toBe(projectRoot);
    expect(attested.attestation.requestDigest).toBe(digestDecisionRegistrationInput(request));

    const expectedFile = path.join(governanceWorkspace, '.pd', 'decision-attestations', 'codex', `${attested.attestation.key}.json`);
    expect(fs.existsSync(expectedFile)).toBe(true);

    const read = readHostDecisionAttestation({
      governanceWorkspace,
      host: 'codex',
      sessionId: 'session-1',
      turnId: 'turn-1',
      callId: 'call-1',
      request: { decision: 'Proceed with scoped edit.', situation: 'substantial' },
      nowMs: nowMs + 5_000,
    });
    expect(read.status).toBe('attested');
  });

  it('returns attested on idempotent replay and conflict on digest or project mismatch', () => {
    const request = { situation: 'routine', decision: 'Read-only inspection.' };
    const otherProject = path.join(tempRoot, 'other-proj');
    fs.mkdirSync(otherProject, { recursive: true });
    const nowMs = 1_700_000_000_000;

    const first = attestHostDecisionInvocation({
      governanceWorkspace,
      host: 'workbuddy',
      sessionId: 'session-2',
      callId: 'call-2',
      projectRoot,
      request,
      nowMs,
    });
    expect(first.status).toBe('attested');

    const replay = attestHostDecisionInvocation({
      governanceWorkspace,
      host: 'workbuddy',
      sessionId: 'session-2',
      callId: 'call-2',
      projectRoot,
      request,
      nowMs: nowMs + 100,
    });
    expect(replay.status).toBe('attested');

    const digestConflict = attestHostDecisionInvocation({
      governanceWorkspace,
      host: 'workbuddy',
      sessionId: 'session-2',
      callId: 'call-2',
      projectRoot,
      request: { situation: 'routine', decision: 'Different decision text.' },
      nowMs,
    });
    expect(digestConflict.status).toBe('conflict');

    const projectConflict = attestHostDecisionInvocation({
      governanceWorkspace,
      host: 'workbuddy',
      sessionId: 'session-2',
      callId: 'call-2',
      projectRoot: otherProject,
      request,
      nowMs,
    });
    expect(projectConflict.status).toBe('conflict');

    const readConflict = readHostDecisionAttestation({
      governanceWorkspace,
      host: 'workbuddy',
      sessionId: 'session-2',
      callId: 'call-2',
      request: { situation: 'routine', decision: 'Tampered request.' },
      nowMs: nowMs + 100,
    });
    expect(readConflict.status).toBe('conflict');
  });

  it('returns expired past ttlMs and isolates hosts', () => {
    const request = { situation: 'substantial', decision: 'Test expiry and isolation.' };
    const nowMs = 1_700_000_000_000;
    attestHostDecisionInvocation({
      governanceWorkspace,
      host: 'codex',
      sessionId: 'session-3',
      turnId: 'turn-3',
      callId: 'call-3',
      projectRoot,
      request,
      nowMs,
    });

    const expired = readHostDecisionAttestation({
      governanceWorkspace,
      host: 'codex',
      sessionId: 'session-3',
      turnId: 'turn-3',
      callId: 'call-3',
      request,
      ttlMs: 1_000,
      nowMs: nowMs + 1_001,
    });
    expect(expired.status).toBe('expired');

    const foreignHost = readHostDecisionAttestation({
      governanceWorkspace,
      host: 'openclaw',
      sessionId: 'session-3',
      turnId: 'turn-3',
      callId: 'call-3',
      request,
      nowMs: nowMs + 100,
    });
    expect(foreignHost.status).toBe('absent');
  });

  it('returns unavailable when governance state.db is missing', () => {
    const emptyGov = path.join(tempRoot, 'empty-gov');
    fs.mkdirSync(emptyGov, { recursive: true });
    const result = attestHostDecisionInvocation({
      governanceWorkspace: emptyGov,
      host: 'codex',
      sessionId: 'session-4',
      callId: 'call-4',
      projectRoot,
      request: { situation: 'routine', decision: 'Missing db.' },
    });
    expect(result.status).toBe('unavailable');
  });
});
