import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { resolveTrustedPdBinary } from '../src/trusted-pd-binary.js';

describe('resolveTrustedPdBinary', () => {
  let home = '';
  beforeEach(() => {
    home = fs.mkdtempSync(path.join(os.tmpdir(), 'pd-home-'));
  });
  afterEach(() => {
    fs.rmSync(home, { recursive: true, force: true });
  });

  function install(file: string): string {
    const bin = path.join(home, '.pd', 'runtime', 'bin');
    fs.mkdirSync(bin, { recursive: true });
    const target = path.join(bin, file);
    fs.writeFileSync(target, '#!/bin/sh\n', 'utf8');
    return target;
  }

  it('returns the installed Windows shim as the only trusted path', () => {
    const shim = install('pd.cmd');
    expect(resolveTrustedPdBinary({ HOME: home }, 'win32')).toMatchObject({
      source: 'installed_runtime',
      bin: path.resolve(shim),
      trusted: [path.resolve(shim)],
    });
  });

  it('uses the extensionless shim on posix hosts', () => {
    const shim = install('pd');
    expect(resolveTrustedPdBinary({ HOME: home }, 'linux')).toMatchObject({
      source: 'installed_runtime',
      bin: path.resolve(shim),
      trusted: [path.resolve(shim)],
    });
  });

  it('quotes a spaced path in bin but keeps the raw absolute path in trusted', () => {
    const spaced = path.join(home, 'with space');
    const shim = path.join(spaced, '.pd', 'runtime', 'bin', 'pd');
    fs.mkdirSync(path.dirname(shim), { recursive: true });
    fs.writeFileSync(shim, '', 'utf8');
    const resolved = resolveTrustedPdBinary({ HOME: spaced }, 'linux');
    expect(resolved.bin).toBe(`"${path.resolve(shim)}"`);
    expect(resolved.trusted).toEqual([path.resolve(shim)]);
  });

  it('trusts nothing when no shim is installed, saying why', () => {
    const resolved = resolveTrustedPdBinary({ HOME: home }, 'linux');
    expect(resolved).toMatchObject({ bin: 'pd', trusted: [], source: 'path_lookup' });
    expect(resolved.reason).toContain('shim_not_found');
  });

  it('trusts nothing when the PD home cannot be resolved', () => {
    const resolved = resolveTrustedPdBinary({ HOME: home, PD_EXPERIMENT_ROOT: 'relative/root' }, 'linux');
    expect(resolved).toMatchObject({ bin: 'pd', trusted: [], source: 'path_lookup' });
    expect(resolved.reason).toContain('pd_home_unresolved');
  });

  it('does not treat a directory named like the shim as the shim and writes nothing', () => {
    fs.mkdirSync(path.join(home, '.pd', 'runtime', 'bin', 'pd'), { recursive: true });
    const before = fs.readdirSync(home, { recursive: true }).sort();
    const resolved = resolveTrustedPdBinary({ HOME: home }, 'linux');
    expect(resolved.source).toBe('path_lookup');
    expect(fs.readdirSync(home, { recursive: true }).sort()).toEqual(before);
  });
});
