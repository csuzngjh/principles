import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { resolveTrustedPdBinary } from '../src/trusted-pd-binary.js';

/**
 * The resolver answers one question only — "which absolute shim may be trusted?" — and
 * never spells shell text: how a trusted shim is written into a command is owned by
 * core's recovery-command renderer, the same code that reads it back (RulePolicy audit R1).
 */
describe('resolveTrustedPdBinary', () => {
  let home = '';
  beforeEach(() => {
    home = fs.mkdtempSync(path.join(os.tmpdir(), 'pd-home-'));
  });
  afterEach(() => {
    fs.rmSync(home, { recursive: true, force: true });
  });

  /** Writes a shim file directly under the temp home's `.pd/runtime/bin` and nothing else. */
  function install(name: string): string {
    const bin = path.resolve(home, '.pd', 'runtime', 'bin');
    fs.mkdirSync(bin, { recursive: true });
    const target = path.resolve(bin, name);
    if (path.dirname(target) !== bin || path.basename(target) !== name) throw new Error('fixture shim must sit directly in bin');
    fs.writeFileSync(target, '#!/bin/sh\n', 'utf8');
    return target;
  }

  it('returns the installed Windows shim as the only trusted path', () => {
    const shim = install('pd.cmd');
    expect(resolveTrustedPdBinary({ HOME: home }, 'win32')).toEqual({
      source: 'installed_runtime',
      trusted: [path.resolve(shim)],
    });
  });

  it('uses the extensionless shim on posix hosts', () => {
    const shim = install('pd');
    expect(resolveTrustedPdBinary({ HOME: home }, 'linux')).toEqual({
      source: 'installed_runtime',
      trusted: [path.resolve(shim)],
    });
  });

  it('returns the raw absolute path under a profile with a space, without quoting it', () => {
    const spaced = path.join(home, 'with space');
    const bin = path.resolve(spaced, '.pd', 'runtime', 'bin');
    fs.mkdirSync(bin, { recursive: true });
    const shim = path.resolve(bin, 'pd');
    fs.writeFileSync(shim, '', 'utf8');
    const resolved = resolveTrustedPdBinary({ HOME: spaced }, 'linux');
    expect(resolved.trusted).toEqual([path.resolve(shim)]);
    expect(resolved.trusted[0]).not.toMatch(/^"|"$/);
  });

  it('trusts nothing when no shim is installed, saying why', () => {
    const resolved = resolveTrustedPdBinary({ HOME: home }, 'linux');
    expect(resolved).toEqual({ trusted: [], source: 'path_lookup', reason: expect.stringContaining('shim_not_found') });
  });

  it('trusts nothing when the PD home cannot be resolved', () => {
    const resolved = resolveTrustedPdBinary({ HOME: home, PD_EXPERIMENT_ROOT: 'relative/root' }, 'linux');
    expect(resolved).toEqual({ trusted: [], source: 'path_lookup', reason: expect.stringContaining('pd_home_unresolved') });
  });

  it('does not treat a directory named like the shim as the shim and writes nothing', () => {
    fs.mkdirSync(path.join(home, '.pd', 'runtime', 'bin', 'pd'), { recursive: true });
    const before = fs.readdirSync(home, { recursive: true }).sort();
    const resolved = resolveTrustedPdBinary({ HOME: home }, 'linux');
    expect(resolved.source).toBe('path_lookup');
    expect(fs.readdirSync(home, { recursive: true }).sort()).toEqual(before);
  });
});
