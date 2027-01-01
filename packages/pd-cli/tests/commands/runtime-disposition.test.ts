import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createRuntimeStateHandle } from '@principles/core/runtime';
import { buildPdProgram } from '../../src/program.js';

const dirs: string[] = [];

afterEach(() => {
  while (dirs.length > 0) {
    const dir = dirs.pop();
    if (dir) fs.rmSync(dir, { recursive: true, force: true });
  }
  process.exitCode = 0;
});

describe('pd runtime disposition — Commander wiring (V14)', () => {
  it('parses --workspace --recovery-preview --json and outputs readOnly JSON', async () => {
    const workspaceDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pd-cli-disp-'));
    dirs.push(workspaceDir);
    const handle = await createRuntimeStateHandle({ workspaceDir, readonly: false, bootstrapIfMissing: true });
    await handle.close();

    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    try {
      const program = buildPdProgram();
      await program.parseAsync([
        'node',
        'pd',
        'runtime',
        'disposition',
        '--workspace',
        workspaceDir,
        '--recovery-preview',
        '--json',
      ]);
      expect(logSpy).toHaveBeenCalledTimes(1);
      const parsed = JSON.parse(String(logSpy.mock.calls[0]?.[0])) as {
        readOnly: boolean;
        recoveryPreviewEnabled: boolean;
        summary: { ownerActionRequired: number; systemWaiting: number; dependencyBlockedPending: number };
      };
      expect(parsed.readOnly).toBe(true);
      expect(parsed.recoveryPreviewEnabled).toBe(true);
      expect(parsed.summary.ownerActionRequired).toBe(0);
      expect(parsed.summary.systemWaiting).toBe(0);
      expect(parsed.summary.dependencyBlockedPending).toBe(0);
      expect(process.exitCode).not.toBe(1);
    } finally {
      logSpy.mockRestore();
    }
  });
});
