import { afterEach, describe, expect, it } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { RuntimeStateManager } from '../store/runtime-state-manager.js';
import { readActiveNativePainMetadataEpoch } from '../store/native-pain-metadata-authority.js';

const cleanup: string[] = [];
const owner = { ownerId: 'synthetic-owner', credentialId: 'synthetic-credential' };
const other = { ownerId: 'unrelated-configured-owner', credentialId: 'another-credential' };

afterEach(() => {
  for (const workspace of cleanup.splice(0)) rmSync(workspace, { recursive: true, force: true });
});

async function open() {
  const workspace = mkdtempSync(path.join(tmpdir(), 'pd-native-metadata-grant-'));
  cleanup.push(workspace);
  const state = new RuntimeStateManager({ workspaceDir: workspace });
  await state.initialize();
  return { workspace, state };
}

describe('managed native pain metadata authority', () => {
  it('never creates an authorization when an older workspace is only read', async () => {
    const { workspace, state } = await open();
    try {
      expect(state.readNativePainMetadataAuthority()).toBeNull();
      expect(readActiveNativePainMetadataEpoch(workspace, owner)).toBeNull();
      expect(() => state.recordNativePainMetadataAuthority(owner, true)).toThrow('native_pain_metadata_authority_requires_transaction');
    } finally { await state.close(); }
  });

  it('only keeps repeated current decisions stable; revoke and regrant never revive a prior epoch', async () => {
    const { workspace, state } = await open();
    try {
      const grant = await state.withWriteTransaction(async () => state.recordNativePainMetadataAuthority(owner, true));
      expect(readActiveNativePainMetadataEpoch(workspace, owner)).toBe(grant.epoch);
      expect(readActiveNativePainMetadataEpoch(workspace, other)).toBeNull();
      expect(await state.withWriteTransaction(async () => state.recordNativePainMetadataAuthority(owner, true))).toEqual(grant);
      const stopped = await state.withWriteTransaction(async () => state.recordNativePainMetadataAuthority(owner, false));
      expect(stopped.epoch).not.toBe(grant.epoch);
      expect(readActiveNativePainMetadataEpoch(workspace, owner)).toBeNull();
      const regrant = await state.withWriteTransaction(async () => state.recordNativePainMetadataAuthority(owner, true));
      expect(regrant.epoch).not.toBe(grant.epoch);
      expect(regrant.epoch).not.toBe(stopped.epoch);
      expect(readActiveNativePainMetadataEpoch(workspace, owner)).toBe(regrant.epoch);
    } finally { await state.close(); }
  });

  it('does not publish a rolled-back grant or share it with another workspace', async () => {
    const { workspace, state } = await open();
    const separate = await open();
    try {
      await expect(state.withWriteTransaction(async () => {
        state.recordNativePainMetadataAuthority(owner, true);
        throw new Error('isolated-fixture-cancel');
      })).rejects.toThrow('isolated-fixture-cancel');
      expect(readActiveNativePainMetadataEpoch(workspace, owner)).toBeNull();
      const grant = await state.withWriteTransaction(async () => state.recordNativePainMetadataAuthority(owner, true));
      expect(readActiveNativePainMetadataEpoch(workspace, owner)).toBe(grant.epoch);
      expect(readActiveNativePainMetadataEpoch(separate.workspace, owner)).toBeNull();
    } finally { await state.close(); await separate.state.close(); }
  });
});
