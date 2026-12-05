import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { realPathForPolicyTarget } from '../src/rule-policy-paths-fs.js';

describe('realPathForPolicyTarget', () => {
  let dir: string;
  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pd-policy-paths-'));
  });
  afterEach(() => {
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it('resolves an existing path to its realpath', () => {
    const real = fs.realpathSync.native(dir);
    expect(realPathForPolicyTarget(dir)).toEqual({ ok: true, path: real });
  });

  it('resolves a not-yet-existing target via the nearest existing ancestor', () => {
    const real = fs.realpathSync.native(dir);
    expect(realPathForPolicyTarget(path.join(dir, 'new', 'deep', 'a.ts'))).toEqual({
      ok: true,
      path: path.join(real, 'new', 'deep', 'a.ts'),
    });
  });

  it('does not canonicalize from a partial prefix when realpath fails for a reason other than a missing path', () => {
    expect(realPathForPolicyTarget(path.join(dir, 'bad\0name', 'a.ts'))).toEqual({ ok: false, reason: 'target_path_unresolvable' });
  });

  it('rejects relative paths with a reason', () => {
    expect(realPathForPolicyTarget('src/a.ts')).toEqual({ ok: false, reason: 'target_path_not_absolute' });
  });
});
