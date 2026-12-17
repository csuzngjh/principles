import { describe, expect, it } from 'vitest';
import type { GovernanceCheckpointRecord, TranscriptLocator } from '@principles/host-runtime';
import { CODEX_VERSION_NEXT_ACTION } from '../../src/ingestion/codex-version.js';
import { createCodexTranscriptSource } from '../../src/ingestion/transcript-source.js';

const now = new Date('2026-01-01T00:00:00Z');
const locator: TranscriptLocator & { status: 'ok' } = {
  status: 'ok',
  filePath: '/synthetic/never-opened.jsonl',
  expectedIdentity: { dev: 0, ino: 0, size: 0, mtimeMs: 0 },
  sessionIdentity: 'synthetic-rollout',
};
const checkpoint: GovernanceCheckpointRecord = {
  hostKind: 'codex', rolloutIdentity: locator.sessionIdentity, byteOffset: 100, lastOrdinal: 1, cliVersion: '0.168.0',
  rootSessionId: 'synthetic-session', incompleteTail: false, lastDegradationReason: null, lastDegradationOrdinal: null,
  updatedAt: now.toISOString(),
};
const nextAction = 'PD could not process this transcript and will not retry it in the background. Once PD supports this format, it can check a new authenticated Codex event.'
  + ` For adapter maintainers: ${CODEX_VERSION_NEXT_ACTION}.`;

function decode(version: string | undefined, state: GovernanceCheckpointRecord | null) {
  const bytes = Buffer.from(JSON.stringify({ type: 'session_meta', ordinal: 2, payload: { cli_version: version } }) + '\n');
  // Decode only a hand-written fixture. No path is opened or enumerated.
  return createCodexTranscriptSource({ env: {}, fallbackRootSessionId: checkpoint.rootSessionId, now }).decodeWindow(
    locator, { bytes, fileSize: (state?.byteOffset ?? 0) + bytes.length, fileOffset: state?.byteOffset ?? 0, byteBoundReached: false }, state,
  );
}

describe('Codex first unsupported source guidance', () => {
  it.each([
    ['0.147.0', 'unsupported_codex_version:0.147.0'],
    ['0.168.0', 'codex_version_unverified:0.168.0'],
    [undefined, 'codex_version_unverified:unknown'],
  ])('keeps the reason and explains that %s is not queued for background retry', (version, reason) => {
    expect(decode(version, null).guard).toEqual({ reason, nextAction });
    // A second attempt without a checkpoint still isn't a stored retry.
    expect(decode(version, null).guard).toEqual({ reason, nextAction });
  });

  it('does not change the known-checkpoint support guidance', () => {
    expect(decode(undefined, checkpoint).guard).toEqual({
      reason: 'codex_version_unverified:0.168.0',
      nextAction: CODEX_VERSION_NEXT_ACTION,
    });
  });

  it('has no version-refusal guidance when the selected source is supported', () => {
    expect(decode('0.167.0', null).guard).toBeNull();
  });

  it('does not make an absent source eligible for selection', () => {
    const source = createCodexTranscriptSource({ env: { CODEX_HOME: import.meta.dirname }, fallbackRootSessionId: checkpoint.rootSessionId, now });
    expect(source.locate({ sessionId: checkpoint.rootSessionId }, {}, {})).toEqual({
      status: 'degraded',
      reason: 'transcript_unavailable',
      nextAction: 'Codex supplied no transcript for this event; nothing is read or fabricated.',
    });
  });
});
