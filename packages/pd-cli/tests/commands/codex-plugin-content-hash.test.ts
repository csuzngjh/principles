import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { codexPluginContentHash } from '../../src/commands/codex-plugin-content-hash.js';

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe('codexPluginContentHash', () => {
  it('changes when a file inside the plugin bundle changes, and ignores generated python cache', () => {
    const root = mkdtempSync(join(tmpdir(), 'pd-codex-hash-'));
    dirs.push(root);
    mkdirSync(join(root, 'hooks'));
    writeFileSync(join(root, 'hooks', 'hooks.json'), '{"hooks":{}}\n');
    const before = codexPluginContentHash(root);
    mkdirSync(join(root, '__pycache__'));
    writeFileSync(join(root, '__pycache__', 'x.pyc'), 'cache');
    expect(codexPluginContentHash(root)).toBe(before);
    writeFileSync(join(root, 'mcp-binding.json'), '{"writtenAt":"now"}\n');
    expect(codexPluginContentHash(root)).not.toBe(before);
  });
});
