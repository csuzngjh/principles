/**
 * Test-run PD home isolation (spec rule-policy-precondition-evidence task 37).
 *
 * A vitest run in this package drives production gate code whose degraded
 * enforcement marker lands in `<pd home>/.pd/enforcement-health`. The run must
 * resolve that home inside its per-run temp root; before the fix the package
 * opted out of the injected experiment root without replacing it, so a fresh
 * workspace without a governance DB wrote a marker into the REAL `~/.pd`.
 *
 * The real home is only ever compared as a path string: the isolation
 * assertions run BEFORE the gate is dispatched, so a regression fails without
 * writing anything to the real home, and this test never reads it.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { createProductionHostRuntime, markerPathFor, readDegradedEnforcement } from '@principles/host-runtime';

const createdDirs: string[] = [];

afterEach(() => {
  for (const dir of createdDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
  }
});

function isInside(child: string, parent: string): boolean {
  // path.relative() returns an absolute path across Windows drives, so that case
  // must count as outside.
  const relative = path.relative(parent, child);
  return relative !== '' && !relative.startsWith('..') && !path.isAbsolute(relative);
}

describe('test runs never write the real PD home', () => {
  it('routes the rulehost-fault marker for a fresh workspace into the per-run temp root', async () => {
    const workspaceDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pd-rulehost-faults-'));
    createdDirs.push(workspaceDir);
    fs.mkdirSync(path.join(workspaceDir, '.pd'), { recursive: true });

    // os.userInfo() asks the OS account database, not HOME/USERPROFILE, so it
    // still names the real home when the run pins those variables elsewhere.
    const realPdHome = path.join(fs.realpathSync(os.userInfo().homedir), '.pd');
    const markerPath = path.resolve(markerPathFor(workspaceDir));

    // Isolation first: a failure here must happen before anything is written.
    expect(isInside(markerPath, fs.realpathSync(os.tmpdir())), `marker ${markerPath} must live under the run temp root ${os.tmpdir()}`).toBe(true);
    expect(isInside(markerPath, realPdHome), `marker ${markerPath} must stay outside the real PD home`).toBe(false);

    const runtime = createProductionHostRuntime({
      hostKind: 'openclaw',
      afterToolCall: async (event) => ({ decision: 'observe', source: event.source }),
    });
    await runtime.dispatch({
      kind: 'before_tool_call',
      context: { workspaceDir, sessionId: 'session-marker-isolation', toolName: 'write_file' },
      rawPayload: { toolInput: { toolName: 'write_file', params: { file_path: '/tmp/marker-isolation.txt', content: 'x' } } },
      source: 'test:marker-isolation',
    });

    expect(fs.existsSync(markerPath)).toBe(true);
    expect(readDegradedEnforcement(workspaceDir)).toMatchObject({ state: 'degraded', markerPath });
  });
});
