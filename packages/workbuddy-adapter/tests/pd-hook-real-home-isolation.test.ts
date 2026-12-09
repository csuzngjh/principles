/**
 * Repository-wide test isolation contract: a vitest run of THIS repository
 * must never write the real user `~/.pd` (AGENTS §1.1 — only the installer
 * writes there), no matter which production entry a test drives.
 *
 * The incident this pins (RulePolicy audit, 2026-12-08): an audit sub-agent
 * drove the REAL gate without `PD_EXPERIMENT_ROOT`, and the production
 * `recordDegradedEnforcement` wrote a durable degraded-enforcement marker into
 * the REAL `C:\Users\<user>\.pd\enforcement-health\`. The degradation trigger
 * below is exactly that class: a governance workspace whose activation store
 * is missing (`activation_db_not_found` fail-open).
 *
 * The protection is the shared test setup (`scripts/test/temp-lifecycle.mjs`,
 * globalSetup of EVERY vitest config incl. root and scripts/): when a run does
 * not declare its own `PD_EXPERIMENT_ROOT`, the setup injects a per-run
 * absolute root, and child processes inherit it through the ambient
 * environment. This test drives the real hook dist with ONLY the home
 * authorities pinned — it must NOT set or unset `PD_EXPERIMENT_ROOT` itself,
 * otherwise it could not detect a removed injection.
 *
 * Without the injection this test is RED (the marker lands under the fake
 * home), and the same escape would have landed in the real home.
 */
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, describe, expect, it } from 'vitest';
import { getWorkbuddyWorkspaceDir } from '@principles/install-layout';

import { getDefaultPdConfig } from '@principles/core/runtime';

const PACKAGE_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const ENTRY = path.join(PACKAGE_ROOT, 'dist', 'pd-hook.js');

const tempDirs: string[] = [];
function track(dir: string): string {
  tempDirs.push(dir);
  return dir;
}

afterAll(() => {
  for (const dir of tempDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
  }
});

/** Every file/dir that exists under `root` (bounded; the fake home starts empty). */
function entriesUnder(root: string): string[] {
  const found: string[] = [];
  if (!fs.existsSync(root)) return found;
  for (const entry of fs.readdirSync(root, { withFileTypes: true })) {
    const full = path.join(root, entry.name);
    found.push(full);
    if (entry.isDirectory()) found.push(...entriesUnder(full));
  }
  return found;
}

describe('a production-entry test run never writes the real ~/.pd (shared PD_EXPERIMENT_ROOT injection)', () => {
  it('keeps the degraded-enforcement marker out of the pinned fake home', () => {
    if (!fs.existsSync(ENTRY)) throw new Error(`hook entry not found: ${ENTRY} (run npm run build in packages/workbuddy-adapter)`);

    const fakeHome = track(fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'pd-r3-home-'))));
    // The EXACT environment the child gets: ambient (which carries the shared
    // setup's injected PD_EXPERIMENT_ROOT, if any) plus the pinned fake home.
    // Never set or delete PD_EXPERIMENT_ROOT here.
    const childEnv: NodeJS.ProcessEnv = { ...process.env, HOME: fakeHome, USERPROFILE: fakeHome };
    // Initialize the WorkBuddy governance workspace exactly where the CHILD
    // will resolve it (the hook resolves through resolvePdHome with no
    // override), so the hook reaches the real gate instead of skipping.
    const governance = getWorkbuddyWorkspaceDir(fakeHome, undefined, childEnv);
    fs.mkdirSync(path.join(governance, '.pd'), { recursive: true });
    const config = getDefaultPdConfig();
    if (config.features['host.workbuddy']) config.features['host.workbuddy'].enabled = true;
    config.features.automatic_pain_submission = { category: 'quiet', enabled: true };
    fs.writeFileSync(path.join(governance, '.pd', 'config.yaml'), JSON.stringify(config));

    // A governance workspace whose activation store is missing: the real gate
    // fails open and records the durable degraded-enforcement marker.
    const workspace = track(fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'pd-r3-ws-'))));
    const payload = {
      session_id: 'r3-isolation-session',
      transcript_path: path.join(workspace, 'transcript.jsonl'),
      cwd: workspace,
      hook_event_name: 'PreToolUse',
      tool_name: 'Write',
      tool_input: { file_path: path.join(workspace, 'next.txt'), content: 'x' },
      call_id: 'toolu_r3_isolation',
      tool_use_id: 'toolu_r3_isolation',
      agent_type: 'cli',
      permission_mode: 'bypassPermissions',
      client: 'CLI',
      version: '2.161.0',
      generation_id: 'r3-isolation-generation',
      model: 'wb-probe-mock',
    };

    const result = spawnSync(process.execPath, [ENTRY, 'PreToolUse'], {
      input: JSON.stringify(payload),
      encoding: 'utf8',
      env: childEnv,
      windowsHide: true,
      timeout: 30_000,
    });
    if (result.error) throw new Error(`hook spawn failed: ${String(result.error.message)}`);
    if (result.status === null || result.signal !== null) {
      throw new Error(`hook terminated abnormally (status=${String(result.status)}, signal=${String(result.signal)})`);
    }

    // The gate must actually have run and degraded (activation_db_not_found
    // fail-open) — a skip would prove nothing about marker isolation.
    expect(result.status).toBe(0);
    expect(String(result.stderr)).toContain('activation_db_not_found');

    // The degradation marker must not land in the pinned fake home.
    const leaked = entriesUnder(path.join(fakeHome, '.pd'));
    expect(leaked, `the production entry wrote into the pinned fake home's .pd: ${leaked.join(', ')}`).toEqual([]);
    expect(entriesUnder(path.join(fakeHome, '.openclaw'))).toEqual([]);
    // The governance fixture above is expected (or the experiment-root-resolved
    // path keeps the fake home empty entirely); nothing else may appear.
    const stray = entriesUnder(fakeHome).filter((p) => p !== path.join(fakeHome, '.workbuddy') && !p.startsWith(path.join(fakeHome, '.workbuddy') + path.sep));
    expect(stray, `unexpected writes outside the initialized governance workspace: ${stray.join(', ')}`).toEqual([]);
  });
});
