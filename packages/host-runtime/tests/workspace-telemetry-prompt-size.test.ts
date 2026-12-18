/**
 * pipeline-prompt-capacity task 6.1 (Requirement 5) — the evaluator
 * Prompt_Size_Event reaches the durable workspace sink on the consumer-cycle
 * path. An unlisted name is only forwarded (ERR-060: the allowlist entry is
 * what makes the event inspectable after the fact).
 */
import { afterEach, describe, expect, it } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { StoreEventEmitter, type TelemetryEvent } from '@principles/core/runtime';
import { WorkspaceTelemetryEmitter } from '../src/workspace-telemetry-emitter.js';

const dirs: string[] = [];

afterEach(() => {
  for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

function makeWorkspace(): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'pd-prompt-size-telemetry-'));
  dirs.push(root);
  return root;
}

function sizeEvent(payload: Record<string, unknown>): TelemetryEvent {
  return {
    eventType: 'evaluator_prompt_size',
    traceId: 'evaluator-task-001',
    timestamp: '2026-12-17T00:00:00.000Z',
    sessionId: 'owner-sink',
    payload,
  };
}

function readSink(workspaceDir: string): TelemetryEvent[] {
  const sink = path.join(workspaceDir, '.pd', 'telemetry', 'critical-events.jsonl');
  if (!fs.existsSync(sink)) return [];
  return fs.readFileSync(sink, 'utf8').trim().split('\n').map((line) => JSON.parse(line) as TelemetryEvent);
}

describe('evaluator_prompt_size persistence (pipeline-prompt-capacity)', () => {
  it('persists both the in-range and the over-ceiling payloads verbatim, and still forwards upstream', () => {
    const workspaceDir = makeWorkspace();
    const upstream = new StoreEventEmitter();
    const forwarded: TelemetryEvent[] = [];
    upstream.onTelemetry((e) => forwarded.push(e));
    const emitter = new WorkspaceTelemetryEmitter(upstream, workspaceDir, () => undefined);

    const inRange = sizeEvent({
      promptChars: 27_195,
      effectiveCapChars: 200_000,
      capSource: 'runaway_ceiling',
      contextWindowTokens: 1_000_000,
      ratio: 0.135975,
      nearLimit: false,
    });
    const overCeiling = sizeEvent({ actualChars: 250_000, limitChars: 200_000, capSource: 'runaway_ceiling', nearLimit: true });
    emitter.emitTelemetry(inRange);
    emitter.emitTelemetry(overCeiling);

    expect(readSink(workspaceDir)).toEqual([inRange, overCeiling]);
    expect(forwarded.map((e) => e.eventType)).toEqual(['evaluator_prompt_size', 'evaluator_prompt_size']);
  });

  it('negative control: a similarly named event that is not allowlisted is not persisted', () => {
    const workspaceDir = makeWorkspace();
    const emitter = new WorkspaceTelemetryEmitter(new StoreEventEmitter(), workspaceDir, () => undefined);

    emitter.emitTelemetry({ ...sizeEvent({ promptChars: 1 }), eventType: 'evaluator_prompt_size_extra' });

    expect(readSink(workspaceDir)).toEqual([]);
  });
});
