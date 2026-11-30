// Real-git integration tests for scripts/dev/check-dev-worktree.mjs —
// the single authority for safe-write-clone judgement (AGENTS.md §23A).
// Every case drives the real CLI against a real temporary repository.

import fs from 'node:fs';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  commitFile,
  git,
  initRepo,
  makeTempDir,
  removeFixture,
  runDevScript,
  runNode,
  DEV_SCRIPTS_DIR,
} from './dev-worktree-test-utils';
import { normalizeGitPath } from '../dev/lib/git.mjs';

let root: string;

beforeAll(() => {
  root = makeTempDir('pd-guard-test-');
});

afterAll(() => {
  removeFixture(root);
});

function jsonOut(stdout: string): { ok: boolean; violations: Array<{ rule: string }>; branch: string | null; isPrimary: boolean | null } {
  const parsed = JSON.parse(stdout) as { ok: boolean; violations: Array<{ rule: string }>; branch: string | null; isPrimary: boolean | null };
  return parsed;
}

describe('check-dev-worktree guard', () => {
  it('reports the WSL/Windows boundary when the .git pointer itself is mount-shaped', async () => {
    const broken = path.join(root, 'cross-boundary-gitdir');
    fs.mkdirSync(broken, { recursive: true });
    fs.writeFileSync(path.join(broken, '.git'), 'gitdir: /mnt/d/nonexistent/.git\n', 'utf-8');

    const r = await runDevScript('check-dev-worktree.mjs', ['--json'], {
      cwd: broken,
      env: { WSL_DISTRO_NAME: 'Ubuntu' },
    });
    expect(r.code).toBe(1);
    const out = JSON.parse(r.stdout) as {
      ok: boolean;
      violations: Array<{ rule: string; message: string; nextAction: string; detail?: string }>;
    };
    expect(out.ok).toBe(false);
    expect(out.violations.map((v) => v.rule)).toEqual(['wsl-windows-path-boundary']);
    expect(out.violations[0].message).toContain('WSL/Windows path boundary');
    expect(out.violations[0].nextAction).toContain('Windows PowerShell');
    expect(out.violations[0].detail).toContain('/mnt/d/nonexistent/.git');
  }, 60_000);

  it('fails in the primary checkout on a non-protected branch (control plane is read-only)', async () => {
    const repo = path.join(root, 'primary-branch');
    await initRepo(repo);
    await commitFile(repo, 'a.txt');
    await git(repo, 'switch', '-c', 'work/some-task');

    const r = await runDevScript('check-dev-worktree.mjs', ['--json'], { cwd: repo });
    expect(r.code).toBe(1);
    const out = jsonOut(r.stdout);
    expect(out.ok).toBe(false);
    expect(out.isPrimary).toBe(true);
    expect(out.violations.map((v) => v.rule)).toEqual(['primary-worktree']);
  }, 60_000);

  it('fails in the primary checkout on main with BOTH protected-branch and primary-worktree', async () => {
    const repo = path.join(root, 'on-main');
    await initRepo(repo);
    await commitFile(repo, 'a.txt');

    const r = await runDevScript('check-dev-worktree.mjs', ['--json'], { cwd: repo });
    expect(r.code).toBe(1);
    const rules = jsonOut(r.stdout).violations.map((v) => v.rule);
    expect(rules).toContain('protected-branch');
    expect(rules).toContain('primary-worktree');
  }, 60_000);

  it('passes in a task worktree on a feature branch', async () => {
    const repo = path.join(root, 'task-ok');
    await initRepo(repo);
    await commitFile(repo, 'a.txt');
    const wt = path.join(root, 'task-ok-wt');
    await git(repo, 'worktree', 'add', '-b', 'work/task-a', wt);

    const r = await runDevScript('check-dev-worktree.mjs', ['--json'], { cwd: wt });
    expect(r.code).toBe(0);
    const out = jsonOut(r.stdout);
    expect(out.ok).toBe(true);
    expect(out.branch).toBe('work/task-a');
    expect(out.isPrimary).toBe(false);
  }, 60_000);

  it('fails on a protected branch inside a task worktree (main checked out there)', async () => {
    const repo = path.join(root, 'protected-in-wt');
    await initRepo(repo);
    await commitFile(repo, 'a.txt');
    // Free main so a worktree can check it out.
    await git(repo, 'switch', '-c', 'work/elsewhere');
    const wt = path.join(root, 'protected-in-wt-wt');
    await git(repo, 'worktree', 'add', wt, 'main');

    const r = await runDevScript('check-dev-worktree.mjs', ['--json'], { cwd: wt });
    expect(r.code).toBe(1);
    const rules = jsonOut(r.stdout).violations.map((v) => v.rule);
    expect(rules).toEqual(['protected-branch']);
  }, 60_000);

  it('fails on a detached HEAD', async () => {
    const repo = path.join(root, 'detached');
    await initRepo(repo);
    await commitFile(repo, 'a.txt');
    const wt = path.join(root, 'detached-wt');
    await git(repo, 'worktree', 'add', '--detach', wt, 'HEAD');

    const r = await runDevScript('check-dev-worktree.mjs', ['--json'], { cwd: wt });
    expect(r.code).toBe(1);
    const rules = jsonOut(r.stdout).violations.map((v) => v.rule);
    expect(rules).toEqual(['detached-head']);
  }, 60_000);

  it('fails outside any git repository', async () => {
    const dir = path.join(root, 'not-a-repo');
    fs.mkdirSync(dir, { recursive: true });
    const r = await runDevScript('check-dev-worktree.mjs', ['--json'], { cwd: dir });
    expect(r.code).toBe(1);
    expect(jsonOut(r.stdout).violations.map((v) => v.rule)).toEqual(['not-a-repo']);
  }, 60_000);

  it('fails when a merge is in progress (unsafe state marker)', async () => {
    const repo = path.join(root, 'mid-merge');
    await initRepo(repo);
    await commitFile(repo, 'a.txt');
    const wt = path.join(root, 'mid-merge-wt');
    await git(repo, 'worktree', 'add', '-b', 'work/mid-merge', wt);
    const gitDir = (await git(wt, 'rev-parse', '--absolute-git-dir')).trim();
    fs.writeFileSync(path.join(gitDir, 'MERGE_HEAD'), '0000000000000000000000000000000000000000\n', 'utf-8');

    const r = await runDevScript('check-dev-worktree.mjs', ['--json'], { cwd: wt });
    expect(r.code).toBe(1);
    const rules = jsonOut(r.stdout).violations.map((v) => v.rule);
    expect(rules).toEqual(['unsafe-git-state']);
  }, 60_000);

  it('still passes in a dirty task worktree — dirtiness is not the guard\'s concern, and the guard must not mutate anything', async () => {
    const repo = path.join(root, 'dirty-ok');
    await initRepo(repo);
    await commitFile(repo, 'a.txt');
    const wt = path.join(root, 'dirty-ok-wt');
    await git(repo, 'worktree', 'add', '-b', 'work/dirty', wt);
    fs.writeFileSync(path.join(wt, 'uncommitted.txt'), 'wip\n', 'utf-8');

    const r = await runDevScript('check-dev-worktree.mjs', ['--json'], { cwd: wt });
    expect(r.code).toBe(0);
    // Non-destruction negative control: the dirty file survives the guard run.
    expect(fs.existsSync(path.join(wt, 'uncommitted.txt'))).toBe(true);
    const status = await git(wt, 'status', '--porcelain');
    expect(status.trim().length).toBeGreaterThan(0);
  }, 60_000);

  it('lets a human override the primary-worktree rule via PD_DEV_WORKTREE_ALLOW_PRIMARY=1 (AI agents must never set it)', async () => {
    const repo = path.join(root, 'override');
    await initRepo(repo);
    await commitFile(repo, 'a.txt');
    await git(repo, 'switch', '-c', 'work/human');

    const r = await runDevScript('check-dev-worktree.mjs', ['--json'], {
      cwd: repo,
      env: { PD_DEV_WORKTREE_ALLOW_PRIMARY: '1' },
    });
    expect(r.code).toBe(0);
    expect(jsonOut(r.stdout).ok).toBe(true);
  }, 60_000);

  it('the human override does NOT bypass the protected-branch rule', async () => {
    const repo = path.join(root, 'override-protected');
    await initRepo(repo);
    await commitFile(repo, 'a.txt');

    const r = await runDevScript('check-dev-worktree.mjs', ['--json'], {
      cwd: repo,
      env: { PD_DEV_WORKTREE_ALLOW_PRIMARY: '1' },
    });
    expect(r.code).toBe(1);
    expect(jsonOut(r.stdout).violations.map((v) => v.rule)).toEqual(['protected-branch']);
  }, 60_000);

  it('works from a subdirectory of a task worktree (git resolves upward)', async () => {
    const repo = path.join(root, 'subdir');
    await initRepo(repo);
    await commitFile(repo, 'a.txt');
    const wt = path.join(root, 'subdir-wt');
    await git(repo, 'worktree', 'add', '-b', 'work/subdir', wt);
    const sub = path.join(wt, 'nested', 'deep');
    fs.mkdirSync(sub, { recursive: true });

    const r = await runDevScript('check-dev-worktree.mjs', ['--json'], { cwd: sub });
    expect(r.code).toBe(0);
  }, 60_000);

  it('WARNs (non-blocking) when a SIBLING registered worktree is unreadable (PRI-712)', async () => {
    // A sibling worktree whose .git pointer is damaged reproduces the
    // PRI-710 metadata-loss precondition: `worktree list` still registers
    // it, but its status probe fails, so a concurrent prune could silently
    // drop its admin entry. The guard must surface this WITHOUT gating the
    // committing checkout.
    const repo = path.join(root, 'guard-warning');
    await initRepo(repo);
    await commitFile(repo, 'a.txt');
    await git(repo, 'switch', '-c', 'work/guard-warning');
    const siblingWt = path.join(root, 'guard-warning-sibling');
    await git(repo, 'worktree', 'add', '-b', 'work/sibling', siblingWt);
    const siblingGitFile = path.join(siblingWt, '.git');
    const gitPointer = fs.readFileSync(siblingGitFile, 'utf-8');
    fs.rmSync(siblingGitFile); // damage: status probe now fails in the sibling

    try {
      const r = await runDevScript('check-dev-worktree.mjs', ['--json'], { cwd: repo });
      // The committing checkout's own rules are unchanged: this repo is a
      // primary checkout on a non-protected branch → still a violation.
      expect(r.code).toBe(1);
      const out = JSON.parse(r.stdout) as {
        ok: boolean;
        violations: Array<{ rule: string }>;
        warnings: Array<{ rule: string; message: string }>;
      };
      expect(out.violations.map((v) => v.rule)).toContain('primary-worktree');
      // Fast hook mode preserves local-blocking rules but avoids expensive
      // sibling status probes. Full default mode above still reports damage.
      const fast = await runDevScript('check-dev-worktree.mjs', ['--json', '--fast'], { cwd: repo });
      expect(fast.code).toBe(1);
      const fastOut = JSON.parse(fast.stdout) as { violations: Array<{ rule: string }>; warnings: unknown[] };
      expect(fastOut.violations.map((v) => v.rule)).toContain('primary-worktree');
      expect(fastOut.warnings).toEqual([]);
      // The new warning layer reports the damaged sibling without blocking.
      const warning = out.warnings.find((w) => w.rule === 'worktree-unreadable');
      expect(warning).toBeDefined();
      // Git reports forward slashes; normalize both sides (ERR-090 class).
      expect(normalizeGitPath(warning?.message.replace('Registered worktree is currently unreadable: ', '') ?? '')).toBe(
        normalizeGitPath(siblingWt)
      );
    } finally {
      // Fixture hygiene: restore the pointer so removeFixture can clean up.
      fs.writeFileSync(siblingGitFile, gitPointer, 'utf-8');
    }
  }, 60_000);

  it('WARNs without blocking when registered worktree metadata uses a WSL Windows-drive path', async () => {
    const repo = path.join(root, 'guard-wsl-metadata');
    await initRepo(repo);
    await commitFile(repo, 'a.txt');
    const writer = path.join(root, 'guard-wsl-metadata-writer');
    await git(repo, 'worktree', 'add', '-b', 'work/guard-wsl-writer', writer);
    const siblingWt = path.join(root, 'guard-wsl-metadata-sibling');
    await git(repo, 'worktree', 'add', '-b', 'work/guard-wsl-sibling', siblingWt);

    const pointer = fs.readFileSync(path.join(siblingWt, '.git'), 'utf-8');
    const adminMatch = /^gitdir:\s*(.+)$/m.exec(pointer);
    expect(adminMatch).not.toBeNull();
    const gitdirFile = path.join(adminMatch![1].trim(), 'gitdir');
    const originalGitdir = fs.readFileSync(gitdirFile, 'utf-8');
    fs.writeFileSync(gitdirFile, '/mnt/d/Code/_worktrees/principles/wsl-polluted-sibling/.git\n', 'utf-8');

    try {
      const r = await runDevScript('check-dev-worktree.mjs', ['--json'], { cwd: writer });
      expect(r.code).toBe(0);
      const out = JSON.parse(r.stdout) as {
        violations: Array<{ rule: string }>;
        warnings: Array<{ rule: string; message: string }>;
      };
      expect(out.violations).toEqual([]);
      const warning = out.warnings.find((w) => w.rule === 'wsl-windows-path-metadata');
      expect(warning).toBeDefined();
      expect(warning?.message).toContain('/mnt/d/Code/_worktrees/principles/wsl-polluted-sibling');

      const fast = await runDevScript('check-dev-worktree.mjs', ['--json', '--fast'], { cwd: writer });
      expect(fast.code).toBe(0);
      const fastOut = JSON.parse(fast.stdout) as { warnings: Array<{ rule: string }> };
      expect(fastOut.warnings.some((w) => w.rule === 'wsl-windows-path-metadata')).toBe(true);
    } finally {
      fs.writeFileSync(gitdirFile, originalGitdir, 'utf-8');
    }
  }, 60_000);

  it('fast mode does not canonicalize sibling worktree filesystem paths', async () => {
    const repo = path.join(root, 'guard-fast-no-sibling-touch');
    await initRepo(repo);
    await commitFile(repo, 'a.txt');
    const writer = path.join(root, 'guard-fast-no-sibling-touch-writer');
    await git(repo, 'worktree', 'add', '-b', 'work/guard-fast-writer', writer);
    const siblingWt = path.join(root, 'guard-fast-no-sibling-touch-sibling');
    await git(repo, 'worktree', 'add', '-b', 'work/guard-fast-sibling', siblingWt);

    const accessLog = path.join(root, 'guard-fast-realpath-access.log');
    const instrument = path.join(root, 'guard-fast-realpath-instrument.cjs');
    fs.writeFileSync(instrument, [
      "const fs = require('node:fs');",
      'const original = fs.realpathSync.native;',
      'const normalize = (value) => String(value).split(String.fromCharCode(92)).join("/").toLowerCase();',
      'const target = normalize(process.env.PD_TEST_FAST_TARGET || "");',
      'const logPath = process.env.PD_TEST_FAST_LOG;',
      'fs.realpathSync.native = function (targetPath, ...args) {',
      '  const normalized = normalize(targetPath);',
      '  if (target && logPath && normalized.startsWith(target)) fs.appendFileSync(logPath, normalized + "\\n");',
      '  return original.call(this, targetPath, ...args);',
      '};',
    ].join('\n'), 'utf-8');

    const r = await runNode(
      ['-r', instrument, path.join(DEV_SCRIPTS_DIR, 'check-dev-worktree.mjs'), '--json', '--fast'],
      {
        cwd: writer,
        env: { PD_TEST_FAST_TARGET: siblingWt, PD_TEST_FAST_LOG: accessLog },
      }
    );
    expect(r.code, r.stdout + r.stderr).toBe(0);
    expect(fs.existsSync(accessLog)).toBe(false);
  }, 60_000);
});
