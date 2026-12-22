import { afterEach, describe, expect, it } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { writeGrantedCodexConsent } from './helpers/consent.js';
import * as yaml from 'js-yaml';
import { getDefaultPdConfig } from '@principles/core/runtime';
import { processHookInvocation } from '../src/pd-hook.js';
import { decodeCodexInput, CodexDecoderError } from '../src/codec/index.js';

const dirs: string[] = [];
afterEach(() => { for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true }); });

function workspace(ingestionEnabled: boolean): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'pd-codex-stop-'));
  dirs.push(root);
  fs.mkdirSync(path.join(root, '.pd'), { recursive: true });
  fs.mkdirSync(path.join(root, '.state'), { recursive: true });
  writeGrantedCodexConsent(root);
  // getDefaultPdConfig shallow-copies `features`: clone before mutating so the
  // shared module-level flag objects are not polluted across tests.
  const config = structuredClone(getDefaultPdConfig());
  config.features['host.codex'].enabled = true;
  config.features['codex_conversation_ingestion'] = { category: 'quiet', enabled: ingestionEnabled };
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
  it('Stop with flag off keeps zero reads and emits ONE structured feature_disabled fact (PR #1455 review P2)', async () => {
    const root = workspace(false);
    const result = await processHookInvocation(stopPayload(root), { CODEX_HOME: root }, root);
    expect(result.stdout).toEqual({});
    expect(result.exitCode).toBe(0);
    expect(result.stderr).toHaveLength(1);
    expect(result.stderr[0]).toContain('reason=feature_disabled');
    // PRI-1063 (review fix): `diagnostic()` collapses every whitespace run, so
    // the hint must be a single-line flow mapping AND must tell the user to
    // edit the existing `features:` block (a standalone block duplicates a key
    // that every real config already has -> YAML parse error).
    expect(result.stderr[0]).not.toContain('\n');
    expect(result.stderr[0]).toContain('codex_conversation_ingestion: {enabled: true}');
    expect(result.stderr[0]).toContain('existing "features:" block');
    expect(result.stderr[0]).toContain('one flat key');
    // The advertised snippet must really parse as ONE flat key.
    const snippet = result.stderr[0].match(/([a-z_.]+): \{enabled: true\}/);
    expect(snippet).not.toBeNull();
    const parsed = yaml.load(`features:\n  ${snippet![0]}`) as { features: Record<string, unknown> };
    expect(Object.keys(parsed.features)).toEqual(['codex_conversation_ingestion']);
    expect(parsed.features.codex_conversation_ingestion).toEqual({ enabled: true });
  });

  it('flag off on the per-tool/prompt events stays fully quiet (no per-event noise, PR #1455 review P2)', async () => {
    const root = workspace(false);
    const promptResult = await processHookInvocation(JSON.stringify({ session_id: 's', turn_id: 't', transcript_path: null, cwd: root, hook_event_name: 'UserPromptSubmit', model: 'm', permission_mode: 'default', prompt: 'hi' }), { CODEX_HOME: root }, root);
    expect(promptResult.stderr).toEqual([]);
    // PostToolUse dispatches the (unrelated) tool-evidence runtime, which may
    // warn about the bare fixture's store — the noise contract under test is
    // that ingestion adds NO diagnostics of its own.
    const toolResult = await processHookInvocation(JSON.stringify({ session_id: 's', turn_id: 't', transcript_path: null, cwd: root, hook_event_name: 'PostToolUse', model: 'm', permission_mode: 'default', tool_name: 'Bash', tool_input: {}, tool_response: {}, tool_use_id: 'c1' }), { CODEX_HOME: root }, root);
    for (const line of toolResult.stderr) {
      expect(line).not.toContain('feature_disabled');
      expect(line).not.toContain('codex_ingestion');
    }
  });

  it('Stop with flag on but transcript_path null degrades observably as transcript_unavailable', async () => {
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

  it('Stop never dispatches a runtime route — flag on + missing workspace store degrades via ingestion only', async () => {
    const root = workspace(true);
    const bogusTranscript = path.join(os.tmpdir(), 'pd-codex-stop-missing.jsonl');
    const result = await processHookInvocation(stopPayload(root, { transcript_path: bogusTranscript }), { CODEX_HOME: root }, root);
    expect(result.exitCode).toBe(0);
    expect(result.stdout).toEqual({});
    expect(result.stderr.length).toBeLessThanOrEqual(4);
    expect(result.stderr.join(' ')).toMatch(/reason=(transcript_path_invalid|codex_home)/);
  });
});
