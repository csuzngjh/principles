import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

function sourceFiles(dir: string): string[] {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) return sourceFiles(full);
    return entry.isFile() && entry.name.endsWith('.ts') ? [full] : [];
  });
}

describe('policyObservations model boundary', () => {
  it('shadow/challenger telemetry is never referenced by host adapter model-output code', () => {
    const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
    const adapters = [
      path.join(root, 'codex-adapter', 'src'),
      path.join(root, 'workbuddy-adapter', 'src'),
      path.join(root, 'openclaw-plugin', 'src'),
    ];
    for (const adapter of adapters) {
      const offenders = sourceFiles(adapter).filter((file) => fs.readFileSync(file, 'utf8').includes('policyObservations'));
      expect(offenders, `${path.basename(adapter)} must not consume or forward policyObservations`).toEqual([]);
    }
  });
});
