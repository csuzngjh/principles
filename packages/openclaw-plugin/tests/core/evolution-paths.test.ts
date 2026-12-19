import { describe, expect, it } from 'vitest';
import { PD_FILES, resolvePdPath } from '@principles/core/runtime/storage-paths';

describe('evolution path keys', () => {
  it('defines evolution stream related paths in PD_FILES', () => {
    expect(PD_FILES.EVOLUTION_STREAM).toBe('memory/evolution.jsonl');
    expect(PD_FILES.EVOLUTION_LOCK).toBe('memory/.locks/evolution');
    expect(PD_FILES.PRINCIPLE_BLACKLIST).toBe('.state/principle_blacklist.json');
  });

  it('resolves evolution paths via resolvePdPath', () => {
    const workspaceDir = '/tmp/workspace';
    expect(resolvePdPath(workspaceDir, 'EVOLUTION_STREAM')).toBe('/tmp/workspace/memory/evolution.jsonl');
    expect(resolvePdPath(workspaceDir, 'EVOLUTION_LOCK')).toBe('/tmp/workspace/memory/.locks/evolution');
    expect(resolvePdPath(workspaceDir, 'PRINCIPLE_BLACKLIST')).toBe('/tmp/workspace/.state/principle_blacklist.json');
  });
});
