/**
 * K9 / Requirement 16.3, 16.4 — trajectory writes converge paths against the
 * PROJECT directory (the same value stored in `tool_calls.project_dir`), not
 * the governance workspace. Hosts (Codex, WorkBuddy) keep PD state in a
 * governance workspace that differs from the project cwd.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';
import { afterEach, describe, expect, it } from 'vitest';
import type { HostEvent } from '@principles/core/host';
import { applyTrajectorySchemaBase } from '@principles/core/runtime';
import { createProductionHostRuntime } from '../src/index.js';
import { formatForwardObservationAuthorizationFixture } from '../../../tests/helpers/forward-authorization-fixture.js';

const nonce = process.env.PD_FORWARD_SYNTHETIC_FIXTURE_NONCE ?? 'pri1333-e0-fixture-nonce-012345';
process.env.PD_FORWARD_SYNTHETIC_FIXTURE_NONCE = nonce;

const roots: string[] = [];

function mkRoot(label: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `pd-k9-${label}-`));
  roots.push(dir);
  return dir;
}

function governanceWorkspace(): string {
  const workspaceDir = mkRoot('gov');
  const stateDir = path.join(workspaceDir, '.state');
  fs.mkdirSync(stateDir, { recursive: true });
  fs.writeFileSync(path.join(stateDir, 'forward-observation-authorization.json'), formatForwardObservationAuthorizationFixture(workspaceDir, nonce, '2099-01-01T00:00:00.000Z'));
  const db = new Database(path.join(stateDir, 'trajectory.db'));
  applyTrajectorySchemaBase(db);
  db.close();
  return workspaceDir;
}

function post(workspaceDir: string, toolName: string, toolInput: Record<string, unknown>, extra: Partial<HostEvent['context']> = {}): HostEvent {
  return {
    kind: 'after_tool_call',
    context: { workspaceDir, sessionId: 'session-k9', turnId: 'turn-k9', toolName, toolInput, toolOutput: { result: { exitCode: 0 }, durationMs: 5 }, ...extra },
    rawPayload: { host: 'fixture' },
    source: 'codex:post_tool_use',
  };
}

interface Row { project_dir: string | null; params_json: string }
function rows(workspaceDir: string): Row[] {
  const db = new Database(path.join(workspaceDir, '.state', 'trajectory.db'), { readonly: true });
  try {
    return db.prepare('SELECT project_dir, params_json FROM tool_calls ORDER BY id').all() as Row[];
  } finally {
    db.close();
  }
}

const slash = (value: unknown): string => String(value).replaceAll('\\', '/');

afterEach(() => {
  for (const dir of roots.splice(0)) fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 20 });
});

describe('K9: params_json converges paths against the project directory', () => {
  it('stores project-internal write targets project-relative and external ones as <path:basename>', async () => {
    const workspaceDir = governanceWorkspace();
    const projectDir = mkRoot('proj');
    const outside = path.join(mkRoot('other'), 'secret', 'outside.ts');
    const runtime = createProductionHostRuntime({ hostKind: 'codex', projectDir });

    await runtime.dispatch(post(workspaceDir, 'write_file', { file_path: path.join(projectDir, 'src', 'a', 'b.ts'), content: 'x' }, { toolCallId: 'c1' }));
    await runtime.dispatch(post(workspaceDir, 'write_file', { file_path: outside, content: 'x' }, { toolCallId: 'c2' }));

    const [inside, external] = rows(workspaceDir);
    expect(slash(JSON.parse(inside!.params_json).file_path)).toBe('src/a/b.ts');
    expect(JSON.parse(external!.params_json).file_path).toBe('<path:outside.ts>');
    expect(inside!.project_dir).toBe(path.resolve(projectDir));
  });

  it('converges every apply_patch file header inside the project and keeps outside headers as <path:basename>', async () => {
    const workspaceDir = governanceWorkspace();
    const projectDir = mkRoot('proj');
    const outside = path.join(mkRoot('other'), 'deep', 'leak.ts');
    const patch = [
      '*** Begin Patch',
      `*** Update File: ${path.join(projectDir, 'src', 'one.ts')}`,
      '@@',
      '-a',
      '+b',
      `*** Add File: ${path.join(projectDir, 'docs', 'two.md')}`,
      '+x',
      `*** Update File: ${outside}`,
      '*** End Patch',
    ].join('\n');
    await createProductionHostRuntime({ hostKind: 'codex', projectDir }).dispatch(post(workspaceDir, 'apply_patch', { command: patch }, { toolCallId: 'c3' }));

    const stored = slash(JSON.parse(rows(workspaceDir)[0]!.params_json).command);
    expect(stored).toContain('*** Update File: src/one.ts');
    expect(stored).toContain('*** Add File: docs/two.md');
    expect(stored).toContain('*** Update File: <path:leak.ts>');
    expect(stored).not.toContain(slash(projectDir));
  });

  it('does not treat a sibling directory sharing the project prefix as project-internal', async () => {
    const workspaceDir = governanceWorkspace();
    const projectDir = mkRoot('proj');
    const sibling = `${projectDir}-evil`;
    await createProductionHostRuntime({ hostKind: 'codex', projectDir }).dispatch(post(workspaceDir, 'write_file', { file_path: path.join(sibling, 'x.ts') }, { toolCallId: 'c4' }));
    expect(JSON.parse(rows(workspaceDir)[0]!.params_json).file_path).toBe('<path:x.ts>');
  });

  it('is idempotent: the same call redelivered yields the same event id and one row', async () => {
    const workspaceDir = governanceWorkspace();
    const projectDir = mkRoot('proj');
    const runtime = createProductionHostRuntime({ hostKind: 'codex', projectDir });
    const withId = post(workspaceDir, 'write_file', { file_path: path.join(projectDir, 'src', 'a.ts') }, { toolCallId: 'c5' });
    const noId = post(workspaceDir, 'write_file', { file_path: path.join(projectDir, 'src', 'z.ts') }, { turnId: 'turn-noid' });

    const first = await runtime.dispatch(withId);
    const again = await runtime.dispatch(withId);
    const firstNoId = await runtime.dispatch(noId);
    const againNoId = await runtime.dispatch(noId);

    expect(first.metadata).toMatchObject({ duplicate: false });
    expect(again.metadata).toMatchObject({ duplicate: true });
    expect(again.metadata?.eventId).toBe(first.metadata?.eventId);
    expect(againNoId.metadata).toMatchObject({ duplicate: true });
    expect(againNoId.metadata?.eventId).toBe(firstNoId.metadata?.eventId);
    expect(rows(workspaceDir)).toHaveLength(2);
  });

  it('keeps the Pre opportunity and Post row on the same convergence root (exact link, no contradiction)', async () => {
    const workspaceDir = governanceWorkspace();
    const projectDir = mkRoot('proj');
    const runtime = createProductionHostRuntime({ hostKind: 'codex', projectDir });
    const identity = { workspaceDir, sessionId: 'session-k9', turnId: 'turn-link', toolCallId: 'call-link' };
    const input = { file_path: path.join(projectDir, 'src', 'link.ts'), content: 'x' };
    await runtime.dispatch({ kind: 'before_tool_call', context: { ...identity, toolName: 'write_file', toolInput: input }, rawPayload: { host: 'fixture' }, source: 'codex:pre_tool_use' });
    await runtime.dispatch({ kind: 'after_tool_call', context: { ...identity, toolName: 'write_file', toolInput: input, toolOutput: { result: { exitCode: 0 }, durationMs: 5 } }, rawPayload: { host: 'fixture' }, source: 'codex:post_tool_use' });

    const db = new Database(path.join(workspaceDir, '.state', 'trajectory.db'), { readonly: true });
    try {
      const opportunity = db.prepare('SELECT params_json, correlation_status FROM observation_opportunities WHERE native_tool_call_id = ?').get('call-link') as { params_json: string; correlation_status: string };
      expect(slash(JSON.parse(opportunity.params_json).file_path)).toBe('src/link.ts');
      expect(opportunity.correlation_status).toBe('linked_exact');
    } finally {
      db.close();
    }
  });
});

describe('K9: missing projectDir is an observable degradation (rc-9)', () => {
  it('Codex/WorkBuddy hosts without projectDir fall back to the governance workspace and say so', async () => {
    for (const hostKind of ['codex', 'workbuddy'] as const) {
      const workspaceDir = governanceWorkspace();
      const result = await createProductionHostRuntime({ hostKind }).dispatch(post(workspaceDir, 'write_file', { file_path: path.join(workspaceDir, 'a.ts') }, { toolCallId: `c-${hostKind}` }));
      expect(result.warnings ?? []).toContainEqual(expect.stringMatching(/^project_dir_unavailable:/));
      expect(rows(workspaceDir)[0]!.project_dir).toBe(path.resolve(workspaceDir));
    }
  });

  it('does not warn when the host supplies projectDir, or for OpenClaw whose workspace is the project', async () => {
    const withProject = governanceWorkspace();
    const r1 = await createProductionHostRuntime({ hostKind: 'codex', projectDir: mkRoot('proj') }).dispatch(post(withProject, 'write_file', { file_path: 'a.ts' }, { toolCallId: 'p1' }));
    const openclaw = governanceWorkspace();
    const r2 = await createProductionHostRuntime({ hostKind: 'openclaw' }).dispatch(post(openclaw, 'write_file', { file_path: 'a.ts' }, { toolCallId: 'p2' }));
    expect(r1.warnings ?? []).not.toContainEqual(expect.stringMatching(/^project_dir_unavailable:/));
    expect(r2.warnings ?? []).not.toContainEqual(expect.stringMatching(/^project_dir_unavailable:/));
  });
});
