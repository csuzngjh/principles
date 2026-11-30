// Worktree safety guard — the single authority for "is this checkout a safe
// place for an implementation commit/push?" (AGENTS.md §23A).
//
// This tool JUDGES, it never repairs: no reset, no clean, no stash, no
// checkout, no branch mutation. On violation it fails closed with an
// actionable next step.
//
// Rules (each violation fails the guard):
//   not-a-repo       — cwd is not inside a git repository
//   unsafe-git-state — a rebase/merge/cherry-pick/revert is in progress
//   detached-head    — HEAD is detached or the branch cannot be identified
//   protected-branch— current branch is main/master (PR-only)
//   primary-worktree — cwd is the primary checkout (control plane; AI writers
//                      implement in task worktrees). Humans may override in
//                      emergencies with PD_DEV_WORKTREE_ALLOW_PRIMARY=1 —
//                      AI agents must NEVER set that variable.
//   lease-invalid    — the workspace lease file exists but is malformed
//   lease-branch-mismatch — an ACTIVE write lease names a different branch
//                      than the one checked out (branch switched under a
//                      live writer — the PRI-663 contamination signature)
//
// Non-blocking WARNINGS (reported, never gate the commit):
//   worktree-unreadable — a SIBLING registered worktree's directory exists
//                      but cannot be probed right now; a concurrent
//                      `git worktree prune` in this window could silently
//                      drop its admin metadata (the PRI-710 incident).
//
// Usage:
//   node scripts/dev/check-dev-worktree.mjs [--json]
// Exit codes: 0 = safe, 1 = violation(s).

import fs from 'node:fs';
import path from 'node:path';
import { getGitContext, listWorktrees, runGit, sameGitPath } from './lib/git.mjs';
import { findWslWindowsDriveMountPath, isWslWindowsDriveMountPath } from './lib/worktree-root.mjs';
import { evaluateLeaseForGuard } from './lib/workspace-lease.mjs';

const PROTECTED_BRANCHES = new Set(['main', 'master']);

// Files/dirs whose presence inside the worktree git dir means an unsafe
// in-progress operation (same marker set as scripts/post-checkout-worktree.sh).
const UNSAFE_STATE_MARKERS = ['rebase-merge', 'rebase-apply', 'MERGE_HEAD', 'CHERRY_PICK_HEAD', 'REVERT_HEAD'];

function parseArgs(argv) {
  const args = { json: false, fast: false };
  for (const arg of argv.slice(2)) {
    if (arg === '--json') args.json = true;
    else if (arg === '--fast') args.fast = true;
    else if (arg === '-h' || arg === '--help') {
      console.log('Usage: node scripts/dev/check-dev-worktree.mjs [--json] [--fast]');
      process.exit(0);
    } else {
      console.error('Unknown argument: ' + arg);
      process.exit(2);
    }
  }
  return args;
}

function sameGitPathLexical(a, b) {
  if (!a || !b) return false;
  const normalize = (p) => {
    const resolved = path.resolve(p);
    return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
  };
  return normalize(a) === normalize(b);
}

function gitdirPointerTarget(cwd) {
  try {
    const text = fs.readFileSync(path.join(cwd, '.git'), 'utf-8');
    const match = /^gitdir:\s*(.+?)\s*$/im.exec(text);
    return match ? match[1] : null;
  } catch {
    return null;
  }
}

async function collectViolations({ fast = false } = {}) {
  const violations = [];
  let ctx = null;
  try {
    ctx = await getGitContext(process.cwd());
  } catch (err) {
    const gitErrorDetail = err && err.message ? err.message : '';
    const gitdirTarget = gitdirPointerTarget(process.cwd());
    const detail = (gitdirTarget ? 'gitdir pointer: ' + gitdirTarget + '\n' : '') + gitErrorDetail;
    const boundaryPath = findWslWindowsDriveMountPath(
      [process.cwd(), gitdirTarget],
      process.env
    );
    if (boundaryPath) {
      violations.push({
        rule: 'wsl-windows-path-boundary',
        message:
          'Git cannot read this checkout across the WSL/Windows path boundary: ' + boundaryPath,
        nextAction:
          'Run repository commands for this Windows checkout in Windows PowerShell with Windows Git, or use a WSL-native clone inside the WSL filesystem.',
        detail,
      });
    } else {
      violations.push({
        rule: 'not-a-repo',
        message: 'Not inside a git repository (git rev-parse failed).',
        nextAction: 'Run this guard from a PD worktree. See AGENTS.md §23A.',
        detail,
      });
    }
    return { violations, ctx: null };
  }

  const markers = UNSAFE_STATE_MARKERS.filter((m) => fs.existsSync(path.join(ctx.gitDir, m)));
  if (markers.length > 0) {
    violations.push({
      rule: 'unsafe-git-state',
      message: 'A rebase/merge/cherry-pick/revert is in progress (' + markers.join(', ') + ').',
      nextAction: 'Finish or abort the in-progress operation manually before committing or pushing.',
    });
  }

  if (ctx.detached) {
    violations.push({
      rule: 'detached-head',
      message: 'HEAD is detached or the current branch cannot be identified.',
      nextAction: 'Create/checkout a task branch: git switch -c <branch> — never commit on a detached HEAD.',
    });
  }

  if (PROTECTED_BRANCHES.has(ctx.branch)) {
    violations.push({
      rule: 'protected-branch',
      message: "Branch '" + ctx.branch + "' is protected — changes land via pull request only.",
      nextAction: 'Create a task branch (npm run dev:worktree -- <task> <slug>) and commit there.',
    });
  }

  if (ctx.isPrimary && process.env.PD_DEV_WORKTREE_ALLOW_PRIMARY !== '1') {
    violations.push({
      rule: 'primary-worktree',
      message:
        'This is the PRIMARY checkout (' +
        ctx.cwd +
        ') — the repository control plane. Implementation commits/pushes belong in a task worktree.',
      nextAction:
        'npm run dev:worktree -- <task> <slug>  (creates an isolated worktree). ' +
        'Human emergency override: PD_DEV_WORKTREE_ALLOW_PRIMARY=1 (AI agents must never set this).',
    });
  }

  const wslBoundaryPath = findWslWindowsDriveMountPath([ctx.toplevel, ctx.cwd].filter(Boolean), process.env);
  if (wslBoundaryPath) {
    violations.push({
      rule: 'wsl-windows-path-boundary',
      message: 'This checkout is being accessed through a WSL Windows-drive mount: ' + wslBoundaryPath,
      nextAction:
        'Run repository commands for this Windows checkout in Windows PowerShell with Windows Git, or use a WSL-native clone inside the WSL filesystem.',
    });
  }

  // Write-lease drift (AGENTS.md §23A git-9): the guard cannot see filesystem
  // mutation, but it CAN see the branch a live lease was taken for no longer
  // being checked out — the structural signature of a concurrent-session
  // takeover. Expired leases never block (holder is gone by definition).
  const leaseRoot = ctx.toplevel || ctx.cwd;
  const lease = evaluateLeaseForGuard(leaseRoot, ctx.branch);
  violations.push(...lease.violations);

  // PRI-712: non-blocking warnings — SIBLING worktree damage must not gate
  // this checkout's commit, but silent metadata loss (the PRI-710 incident:
  // a concurrent prune dropped a locked worktree's admin entry while it held
  // uncommitted work) must become visible FAST instead of surfacing days
  // later as an unrecoverable surprise.
  const warnings = [];
  try {
    const worktrees = await listWorktrees(ctx.cwd);
    for (const wt of worktrees) {
      if (wt.bare) continue;
      // Self comparison is lexical in fast mode: canonicalizing every sibling
      // path would touch each sibling filesystem even though their status
      // probes are deliberately skipped. Full mode keeps the canonical check.
      const isSelf = fast
        ? sameGitPathLexical(wt.path, ctx.toplevel || ctx.cwd)
        : sameGitPath(wt.path, ctx.toplevel || ctx.cwd, ctx.cwd);
      if (isSelf) continue; // self — proven working
      if (isWslWindowsDriveMountPath(wt.path)) {
        warnings.push({
          rule: 'wsl-windows-path-metadata',
          message: 'Registered worktree metadata uses a WSL Windows-drive path: ' + wt.path,
          nextAction:
            'Inspect and repair the worktree metadata from Windows PowerShell with Windows Git so every repository path is Windows-native; keep WSL work inside a WSL-native clone.',
        });
        continue;
      }
      if (fast) continue; // fast mode scans cheap metadata shapes but skips sibling status probes
      if (!fs.existsSync(wt.path)) continue; // missing dir is prune's legitimate job
      const probe = await runGit(['status', '--porcelain'], { cwd: wt.path, allowFailure: true });
      if (probe === null) {
        warnings.push({
          rule: 'worktree-unreadable',
          message: 'Registered worktree is currently unreadable: ' + wt.path,
          nextAction:
            'A concurrent `git worktree prune` could drop its admin metadata while it is in this state (Windows lock race). ' +
            'If you own it: finish/commit or close the holder process, then re-run the guard. If not: notify its owner.',
        });
      }
    }
  } catch {
    // Worktree listing failed — this checkout's own rules above already
    // cover the dangerous cases for the committing checkout.
  }

  return { violations, warnings, ctx, lease: lease.summary };
}

function reportHuman(violations, warnings, ctx, lease) {
  if (violations.length === 0) {
    let leaseNote = '';
    if (lease && lease.state === 'active') {
      leaseNote = ' (write lease: ' + lease.owner + ' until ' + lease.expiresAt + ')';
    } else if (lease && lease.state === 'expired') {
      leaseNote = ' (stale write lease ignored)';
    }
    console.log('[worktree-guard] ok: branch ' + ctx.branch + ' in task worktree ' + ctx.cwd + leaseNote);
  } else {
    console.error('[worktree-guard] FAIL — this checkout is not a safe write target:');
    for (const v of violations) {
      console.error('  ' + v.rule + ': ' + v.message);
      console.error('    next: ' + v.nextAction);
    }
    process.exitCode = 1;
  }
  for (const w of warnings) {
    console.warn('[worktree-guard] warning: ' + w.rule + ' — ' + w.message);
    console.warn('  next: ' + w.nextAction);
  }
}

function reportJson(violations, warnings, ctx, lease) {
  const payload = {
    ok: violations.length === 0,
    worktree: ctx ? ctx.cwd : process.cwd(),
    branch: ctx ? ctx.branch : null,
    isPrimary: ctx ? ctx.isPrimary : null,
    lease: lease ?? null,
    warnings,
    violations,
  };
  console.log(JSON.stringify(payload, null, 2));
  if (violations.length > 0) process.exitCode = 1;
}

async function main() {
  const args = parseArgs(process.argv);
  const { violations, warnings, ctx, lease } = await collectViolations({ fast: args.fast });
  if (args.json) reportJson(violations, warnings, ctx, lease);
  else reportHuman(violations, warnings, ctx, lease);
}

const isMain = process.argv[1] && process.argv[1].endsWith('check-dev-worktree.mjs');
if (isMain) {
  await main();
}
