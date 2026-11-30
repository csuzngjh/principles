// PRI-796: the shared worktree pool and the task identity it encodes.
// Pure logic — no git, no filesystem.

import path from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  POOL_DIRNAME,
  WORKTREE_ROOT_ENV,
  findWslWindowsDriveMountPath,
  isWslWindowsDriveMountPath,
  resolveTaskIdentity,
  resolveWorktreeRoot,
  taskIdentityFromBranch,
  utcDateStamp,
  worktreePathFor,
} from '../dev/lib/worktree-root.mjs';

// PORTABILITY: this test file runs on Windows AND on the Linux CI runner. A
// literal 'D:/Code/principles' is an ABSOLUTE path on Windows but a RELATIVE one
// on POSIX, so it must not be used as a fixture here — the platform-appropriate
// absolute form is built with path.resolve, and the real Windows layout is pinned
// separately below.
const PRIMARY = path.resolve(path.sep, 'srv', 'code', 'principles');
const OTHER_PRIMARY = path.resolve(path.sep, 'elsewhere', 'other', 'principles');

describe('resolveWorktreeRoot (git-10)', () => {
  it('derives the pool from the primary checkout without any hardcoded drive', () => {
    const { root, source } = resolveWorktreeRoot({ primaryPath: PRIMARY, env: {} });
    expect(source).toBe('derived');
    expect(root).toBe(path.join(path.dirname(PRIMARY), POOL_DIRNAME, 'principles'));
    // The derivation must FOLLOW the primary rather than a literal — the repo
    // lives on a different drive in CI and on other machines.
    const other = resolveWorktreeRoot({ primaryPath: OTHER_PRIMARY, env: {} });
    expect(other.root).toBe(path.join(path.dirname(OTHER_PRIMARY), POOL_DIRNAME, 'principles'));
    expect(other.root).not.toBe(root);
  });

  it.runIf(process.platform === 'win32')('derives D:\\Code\\_worktrees\\principles for D:\\Code\\principles', () => {
    // The Owner's actual layout — pinned only where drive letters exist.
    const { root } = resolveWorktreeRoot({ primaryPath: path.join('D:', 'Code', 'principles'), env: {} });
    expect(root).toBe(path.join('D:', 'Code', '_worktrees', 'principles'));
  });

  it('refuses a path that is not absolute FOR THIS PLATFORM instead of fabricating one', () => {
    // On POSIX a Windows-shaped path is relative; resolving it would silently
    // produce '<cwd>/D:/Code/...'. Fail loud instead (found by CI).
    const notAbsoluteHere = process.platform === 'win32' ? 'relative/dir' : 'D:/Code/principles';
    expect(() => resolveWorktreeRoot({ primaryPath: notAbsoluteHere, env: {} })).toThrow(/must be an absolute path/);
  });

  it('lets PD_WORKTREE_ROOT override the pool root', () => {
    const custom = path.resolve(path.sep, 'pools', 'pd');
    const { root, source } = resolveWorktreeRoot({ primaryPath: PRIMARY, env: { [WORKTREE_ROOT_ENV]: custom } });
    expect(source).toBe('env');
    expect(root).toBe(path.resolve(custom));
  });

  it('ignores a blank PD_WORKTREE_ROOT instead of resolving to cwd', () => {
    const { source } = resolveWorktreeRoot({ primaryPath: PRIMARY, env: { [WORKTREE_ROOT_ENV]: '   ' } });
    expect(source).toBe('derived');
  });

  it('refuses a relative PD_WORKTREE_ROOT instead of resolving it against the process cwd', () => {
    // PRI-796 review: a relative pool root would resolve differently from the
    // primary checkout, a task worktree or a subdirectory — one config value
    // must name exactly one pool. Same platform-shape trap as primaryPath.
    const notAbsoluteHere = process.platform === 'win32' ? 'pools\\pd' : 'D:/pools/pd';
    expect(() => resolveWorktreeRoot({ primaryPath: PRIMARY, env: { [WORKTREE_ROOT_ENV]: notAbsoluteHere } }))
      .toThrow(/must be an absolute path/);
  });

  it('refuses WSL Windows-drive mount paths instead of reinterpreting them as local paths', () => {
    const wslEnv = { WSL_DISTRO_NAME: 'Ubuntu' };
    expect(() => resolveWorktreeRoot({ primaryPath: '/mnt/d/Code/principles', env: wslEnv }))
      .toThrow(/WSL\/Windows path boundary/);
    expect(() => resolveWorktreeRoot({
      primaryPath: PRIMARY,
      env: { ...wslEnv, [WORKTREE_ROOT_ENV]: '/mnt/d/pools/pd' },
    })).toThrow(/WSL\/Windows path boundary/);
  });

  it('refuses a WSL mount after redundant slashes are normalized away', () => {
    const wslEnv = { WSL_DISTRO_NAME: 'Ubuntu' };
    expect(() => resolveWorktreeRoot({
      primaryPath: PRIMARY,
      env: { ...wslEnv, [WORKTREE_ROOT_ENV]: '/mnt//d/pools/pd' },
    })).toThrow(/WSL\/Windows path boundary/);
    expect(() => resolveWorktreeRoot({ primaryPath: '/mnt//d/Code/principles', env: wslEnv }))
      .toThrow(/WSL\/Windows path boundary/);
  });

  it('does not reinterpret a Windows UNC pool as a WSL mount, while WSL still refuses the same spelling', () => {
    expect(findWslWindowsDriveMountPath(['//mnt/d/pools/pd'], {}, '10.0.22631', 'win32')).toBeNull();
    expect(findWslWindowsDriveMountPath(['//mnt/d/pools/pd'], { WSL_DISTRO_NAME: 'Ubuntu' }, '5.15.0-microsoft-standard-WSL2', 'linux'))
      .toBe('/mnt/d/pools/pd');
    if (process.platform === 'win32') {
      const resolved = resolveWorktreeRoot({
        primaryPath: PRIMARY,
        env: { [WORKTREE_ROOT_ENV]: '//mnt/d/pools/pd' },
      });
      expect(resolved.root).toBe(path.win32.resolve('//mnt/d/pools/pd'));
    }
  });

  it('marks an invalid override as environment configuration with an override-specific next action', () => {
    try {
      resolveWorktreeRoot({ primaryPath: PRIMARY, env: { [WORKTREE_ROOT_ENV]: 'relative-pool' } });
      expect.unreachable('relative pool must be rejected');
    } catch (err) {
      const e = err as { code?: string; nextAction?: string };
      expect(e.code).toBe('ENVIRONMENT_INVALID');
      expect(e.nextAction).toContain('Unset PD_WORKTREE_ROOT');
    }

    try {
      resolveWorktreeRoot({
        primaryPath: PRIMARY,
        env: { WSL_DISTRO_NAME: 'Ubuntu', [WORKTREE_ROOT_ENV]: '/mnt/d/pools/pd' },
      });
      expect.unreachable('boundary override must be rejected');
    } catch (err) {
      const e = err as { code?: string; nextAction?: string };
      expect(e.nextAction).toContain('Unset PD_WORKTREE_ROOT');
      expect(e.nextAction).not.toContain('rerun the repository command');
    }
  });

  it('distinguishes the Windows-drive mount from legitimate WSL-native paths', () => {
    expect(isWslWindowsDriveMountPath('/mnt/d/Code/principles')).toBe(true);
    expect(isWslWindowsDriveMountPath('/mnt/D')).toBe(true);
    expect(isWslWindowsDriveMountPath('/mnt/dd/Code/principles')).toBe(false);
    expect(isWslWindowsDriveMountPath('/home/agent/principles')).toBe(false);
    expect(isWslWindowsDriveMountPath('D:/Code/principles')).toBe(false);
    expect(findWslWindowsDriveMountPath(['/home/agent/principles'], { WSL_DISTRO_NAME: 'Ubuntu' })).toBeNull();
    expect(findWslWindowsDriveMountPath(['/mnt/d/Code/principles'], {}, '5.15.0-generic', 'linux')).toBeNull();
  });

  it('refuses mount-shaped paths on Windows even without WSL environment markers', () => {
    expect(findWslWindowsDriveMountPath(['/mnt/d/Code/principles'], {}, '10.0.22631', 'win32'))
      .toBe('/mnt/d/Code/principles');
    expect(findWslWindowsDriveMountPath(['/mnt/d/Code/principles'], {}, '5.15.0-generic', 'linux'))
      .toBeNull();
    if (process.platform === 'win32') {
      expect(() => resolveWorktreeRoot({ primaryPath: '/mnt/d/Code/principles', env: {} }))
        .toThrow(/WSL\/Windows path boundary/);
    }
  });
});

describe('resolveTaskIdentity (git-11)', () => {
  it('maps a task + slug onto one identity used by BOTH branch and directory', () => {
    const id = resolveTaskIdentity({ task: 'PRI-790', slug: 'signal-confirmations' });
    expect(id.identity).toBe('PRI-790-signal-confirmations');
    expect(id.branch).toBe('ai/PRI-790-signal-confirmations');
    expect(id.dirName).toBe('PRI-790-signal-confirmations');
    // The old sibling layout repeated the repo name; the pool path already
    // encodes the repository, so the directory must not repeat it.
    expect(id.dirName.startsWith('principles-')).toBe(false);
    expect(id.dirName.startsWith('ai-')).toBe(false);
  });

  it('gives adhoc tasks a dated, randomly suffixed identity so same-day agents cannot collide', () => {
    const now = Date.parse('2026-09-14T12:00:00Z');
    const a = resolveTaskIdentity({ task: 'adhoc', slug: 'ref-investigation', now, random: 'a31f8c' });
    const b = resolveTaskIdentity({ task: 'adhoc', slug: 'ref-investigation', now, random: 'bb12de' });
    expect(a.identity).toBe('adhoc-20260914-ref-investigation-a31f8c');
    expect(a.branch).toBe('ai/adhoc-20260914-ref-investigation-a31f8c');
    expect(utcDateStamp(now)).toBe('20260914');
    expect(a.identity).not.toBe(b.identity);
  });

  it('rejects malformed task ids and slugs before anything is created', () => {
    expect(() => resolveTaskIdentity({ task: 'bad id', slug: 'ok' })).toThrow(/invalid task id/i);
    expect(() => resolveTaskIdentity({ task: 'PRI-1', slug: 'Bad_Slug' })).toThrow(/invalid slug/i);
    expect(() => resolveTaskIdentity({ task: 'adhoc', slug: 'ok', random: 'NOTHEX' })).toThrow(/adhoc suffix/);
  });

  it('places the worktree directly under the pool root', () => {
    const { root } = resolveWorktreeRoot({ primaryPath: PRIMARY, env: {} });
    const id = resolveTaskIdentity({ task: 'PRI-790', slug: 'signal-confirmations' });
    expect(worktreePathFor({ root, dirName: id.dirName })).toBe(path.join(root, 'PRI-790-signal-confirmations'));
  });
});

describe('taskIdentityFromBranch', () => {
  it('recovers the identity from a task branch', () => {
    expect(taskIdentityFromBranch('ai/PRI-790-signal-confirmations')).toBe('PRI-790-signal-confirmations');
  });

  it('returns null outside the task namespace — the control plane is not a slot', () => {
    expect(taskIdentityFromBranch('main')).toBeNull();
    expect(taskIdentityFromBranch('work/something')).toBeNull();
    expect(taskIdentityFromBranch('ai/')).toBeNull();
    expect(taskIdentityFromBranch(null)).toBeNull();
  });
});
