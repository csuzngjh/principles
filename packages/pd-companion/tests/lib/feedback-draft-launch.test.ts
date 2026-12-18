import { describe, expect, it } from 'vitest';
import { tryParseConsoleOpenOutput } from '../../src/lib/launch-result.js';

const managed = { status: 'started', port: 3100, workspaceDir: '/synthetic', reused: false };
const path = '/synthetic/.pd/state.db';
const read = (shape: object) => tryParseConsoleOpenOutput(JSON.stringify(shape))?.companionDraftStateDbPath;

describe('private feedback workspace launch projection', () => {
  it('accepts the additive field only for newly started instances', () => {
    expect(read({ ...managed, companionDraftStateDbPath: path })).toBe(path);
    for (const status of ['reused', 'refused', 'failed']) {
      expect(read({ ...managed, status, companionDraftStateDbPath: path })).toBeUndefined();
    }
    expect(read({ ...managed, reused: true, companionDraftStateDbPath: path })).toBeUndefined();
  });

  it('does not infer it from an older or malformed launch contract', () => {
    expect(read(managed)).toBeUndefined();
    expect(read({ ...managed, companionDraftStateDbPath: {} })).toBeUndefined();
  });
});
