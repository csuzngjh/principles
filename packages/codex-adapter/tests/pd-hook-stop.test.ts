import { afterEach, describe, expect, it } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { writeCodexConsent, writeGrantedCodexConsent } from './helpers/consent.js';
import * as yaml from 'js-yaml';
import { getDefaultPdConfig } from '@principles/core/runtime';
import { processHookInvocation } from '../src/pd-hook.js';
import { decodeCodexInput, CodexDecoderError } from '../src/codec/index.js';

const dirs: string[] = [];
afterEach(() => { for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true }); });

function workspace(consentGranted = true): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'pd-codex-stop-'));
  dirs.push(root);
  fs.mkdirSync(path.join(root, '.pd'), { recursive: true });
  fs.mkdirSync(path.join(root, '.state'), { recursive: true });
  if (consentGranted) {
    writeGrantedCodexConsent(root);
  } else {
    writeCodexConsent(root, 'revoked');
  }
  // getDefaultPdConfig shallow-copies `features`: clone before mutating so the
  // shared module-level flag objects are not polluted across tests.
  const config = structuredClone(getDefaultPdConfig());
  config.features['host.codex'].enabled = true;
  fs.writeFileSync(path.join(root, '.pd', 'config.yaml'), JSON.stringify(config));
  return root;
}

function stopPayload(root: string, overrides: Record<string, unknown> = {}): string {
  return JSON.stringify({
    session_id: '01a048ae-b2a5-71a1-9faf-0226980f98ff',
    turn_id: '01a048ae-b344-7eb2-804b-a2fa34302fb3',
    transcript_path: null,
    cwd: root,
    hook_event_name: 'Stop',
    model: 'gpt-5.6-sol',
    permission_mode: 'default',
    stop_hook_active: false,
    last_assistant_message: 'done',
    ...overrides,
  });
}

describe('Stop decode contract (G1 §2: Stop is the turn-complete event)', () => {
  it('decodes Stop into turn_complete with turn lineage', () => {
    const event = decodeCodexInput(JSON.parse(stopPayload('/workspace')));
    expect(event.kind).toBe('turn_complete');
    expect(event.source).toBe('codex:stop');
    expect(event.context.turnId).toBe('01a048ae-b344-7eb2-804b-a2fa34302fb3');
  });

  it('fails loud when stop_hook_active is missing or malformed', () => {
    expect(() => decodeCodexInput(JSON.parse(stopPayload('/w', { stop_hook_active: undefined })))).toThrow(CodexDecoderError);
    expect(() => decodeCodexInput(JSON.parse(stopPayload('/w', { stop_hook_active: 'no' })))).toThrow(CodexDecoderError);
  });

  it('SessionEnd is NOT decoded as a turn-complete event (SPEC §8: never register both)', () => {
    expect(() => decodeCodexInput(JSON.parse(JSON.stringify({ session_id: 's', transcript_path: null, cwd: '/w', hook_event_name: 'SessionEnd', reason: 'other' })))).toThrow(/unknown hook_event_name "SessionEnd"/);
  });
});

describe('pd-hook Stop behavior', () => {
  it('Stop with revoked consent keeps zero reads and emits ONE structured consent_not_granted fact', async () => {
    const root = workspace(false);
    const transcript = path.join(root, 'sessions', '2026', '08', '28', 'rollout-01a048ae-b2a5-71a1-9faf-0226980f98ff.jsonl');
    const result = await processHookInvocation(stopPayload(root, { transcript_path: transcript }), { CODEX_HOME: root }, root);
    expect(result.stdout).toEqual({});
    expect(result.exitCode).toBe(0);
    expect(result.stderr).toHaveLength(1);
    expect(result.stderr[0]).toContain('reason=consent_not_granted:revoked');
    expect(result.stderr[0]).not.toContain('\n');
  });

  it('Stop with consent granted but transcript_path null degrades observably as transcript_unavailable', async () => {
    const root = workspace(true);
    const result = await processHookInvocation(stopPayload(root), { CODEX_HOME: root }, root);
    expect(result.exitCode).toBe(0);
    expect(result.stdout).toEqual({});
    expect(result.stderr[0]).toContain('reason=transcript_unavailable');
    expect(result.stderr[0]).toContain('nextAction=');
  });

  it('reports a failed degradation log without changing the neutral Stop response', async () => {
    const root = workspace(true);
    fs.writeFileSync(path.join(root, '.state', 'logs'), 'not a directory');
    const result = await processHookInvocation(stopPayload(root), { CODEX_HOME: root }, root);
    expect(result.exitCode).toBe(0);
    expect(result.stdout).toEqual({});
    expect(result.stderr.join(' ')).toContain('reason=transcript_unavailable');
    expect(result.stderr.join(' ')).toContain('reason=degradation_event_log_failed');
  });

  it('Stop never dispatches a runtime route — consent granted + missing workspace store degrades via ingestion only', async () => {
    const root = workspace(true);
    const bogusTranscript = path.join(os.tmpdir(), 'pd-codex-stop-missing.jsonl');
    const result = await processHookInvocation(stopPayload(root, { transcript_path: bogusTranscript }), { CODEX_HOME: root }, root);
    expect(result.exitCode).toBe(0);
    expect(result.stdout).toEqual({});
    expect(result.stderr.length).toBeLessThanOrEqual(4);
    expect(result.stderr.join(' ')).toMatch(/reason=(transcript_path_invalid|codex_home)/);
  });
});
