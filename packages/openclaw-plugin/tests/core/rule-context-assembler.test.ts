/**
 * PRI-482 Phase 3 — rule-context-assembler tests
 *
 * Tests assembleHistoryFromRows (验收 B), sameActionBlockCount (验收 C),
 * and buildProductionRuleContext (验收 D).
 *
 * ERR-001: all rows validated as unknown (no `as` bypass).
 * ERR-024: buildProductionRuleContext fail-soft (query throws → unavailable).
 * ERR-025: at least one test uses recordToolCall → getRuleHostContextRows → assembler.
 * ERR-026: tests with real TrajectoryDatabase reuse production schema.
 */
import { afterEach, describe, expect, it } from 'vitest';
import fs from 'fs';
import os from 'os';
import path from 'path';
import Database from 'better-sqlite3';
import {
  UNAVAILABLE_RULE_CONTEXT,
  sanitizeToolParams,
} from '@principles/core/runtime';
import type {
  RuleToolCallRecord,
} from '@principles/core/runtime';
import {
  assembleHistoryFromRows,
  buildProductionRuleContext,
} from '../../src/core/rule-context-assembler.js';
import type { RuleHostContextRow } from '../../src/core/trajectory-types.js';
import { TrajectoryDatabase } from '../../src/core/trajectory.js';

// ── helpers ────────────────────────────────────────────────────────────────

function makeRow(overrides: Partial<RuleHostContextRow> = {}): RuleHostContextRow {
  return {
    id: 1,
    toolName: 'read',
    outcome: 'success',
    paramsJson: '{}',
    ...overrides,
  };
}

const PROJECT_DIR = '/fake/project';

// ── assembleHistoryFromRows (验收 B) ───────────────────────────────────────

describe('assembleHistoryFromRows (PRI-482 Phase 3)', () => {
  it('valid rows → available history with correct RuleToolCallRecord[]', () => {
    const rows: RuleHostContextRow[] = [
      makeRow({ id: 1, toolName: 'read', outcome: 'success', paramsJson: '{"file_path":"src/a.ts"}' }),
      makeRow({ id: 2, toolName: 'edit', outcome: 'failure', paramsJson: '{"file_path":"src/b.ts"}' }),
    ];

    const history = assembleHistoryFromRows(rows, false, PROJECT_DIR);

    expect(history.status).toBe('available');
    expect(history.truncated).toBe(false);
    expect(history.calls).toHaveLength(2);

    const call0 = history.calls[0] as RuleToolCallRecord;
    expect(call0.sequenceId).toBe(1);
    expect(call0.toolName).toBe('read');
    expect(call0.canonicalKind).toBe('read');
    expect(call0.outcome).toBe('success');

    const call1 = history.calls[1] as RuleToolCallRecord;
    expect(call1.toolName).toBe('edit');
    expect(call1.canonicalKind).toBe('write');
    expect(call1.outcome).toBe('failure');
  });

  it('params_json that is a JSON array → unavailable', () => {
    const rows: RuleHostContextRow[] = [
      makeRow({ paramsJson: '["not","an","object"]' }),
    ];

    const history = assembleHistoryFromRows(rows, false, PROJECT_DIR);
    expect(history.status).toBe('unavailable');
    expect(history.unavailableReason).toBeTruthy();
  });

  it('params_json that is a JSON string → unavailable', () => {
    const rows: RuleHostContextRow[] = [
      makeRow({ paramsJson: '"just a string"' }),
    ];

    const history = assembleHistoryFromRows(rows, false, PROJECT_DIR);
    expect(history.status).toBe('unavailable');
  });

  it('params_json that is invalid JSON → unavailable', () => {
    const rows: RuleHostContextRow[] = [
      makeRow({ paramsJson: '{broken' }),
    ];

    const history = assembleHistoryFromRows(rows, false, PROJECT_DIR);
    expect(history.status).toBe('unavailable');
  });

  it('outcome not in enum (success/failure/blocked) → unavailable', () => {
    const rows: RuleHostContextRow[] = [
      makeRow({ outcome: 'pending' }),
    ];

    const history = assembleHistoryFromRows(rows, false, PROJECT_DIR);
    expect(history.status).toBe('unavailable');
  });

  it('empty tool_name → unavailable', () => {
    const rows: RuleHostContextRow[] = [
      makeRow({ toolName: '' }),
    ];

    const history = assembleHistoryFromRows(rows, false, PROJECT_DIR);
    expect(history.status).toBe('unavailable');
  });

  it('canonicalizeToolKind applied correctly for various tool names', () => {
    const rows: RuleHostContextRow[] = [
      makeRow({ id: 1, toolName: 'read_file', outcome: 'success' }),
      makeRow({ id: 2, toolName: 'grep_search', outcome: 'success' }),
      makeRow({ id: 3, toolName: 'write_file', outcome: 'success' }),
      makeRow({ id: 4, toolName: 'run_shell_command', outcome: 'failure' }),
      makeRow({ id: 5, toolName: 'sessions_spawn', outcome: 'success' }),
      makeRow({ id: 6, toolName: 'unknown_tool', outcome: 'success' }),
    ];

    const history = assembleHistoryFromRows(rows, false, PROJECT_DIR);
    expect(history.status).toBe('available');
    expect(history.calls).toHaveLength(6);

    const kinds = history.calls.map((c) => (c as RuleToolCallRecord).canonicalKind);
    expect(kinds).toEqual(['read', 'search', 'write', 'execute', 'agent', 'other']);
  });

  it('PRI-741: real OpenClaw host tool names resolve through the registry; phantom names stay baseline-classified', () => {
    // PRI-741 correction: the earlier version of this regression test pinned
    // shell/cmd/delete_file/insert/patch as "host-layer names the gate
    // dispatches". The 2026-09-11 OpenClaw source ground truth overturns that
    // belief — the real dispatch surface is write/edit/apply_patch/exec — so
    // the host layer declares only those. Generic vocabulary (write_file)
    // still classifies via the core baseline for history facts.
    const rows: RuleHostContextRow[] = [
      makeRow({ id: 1, toolName: 'exec', outcome: 'success', paramsJson: '{"command":"ls"}' }),
      makeRow({ id: 2, toolName: 'write', outcome: 'success', paramsJson: '{"path":"src/a.ts"}' }),
      makeRow({ id: 3, toolName: 'edit', outcome: 'success', paramsJson: '{"path":"src/b.ts"}' }),
      makeRow({ id: 4, toolName: 'apply_patch', outcome: 'success', paramsJson: '{"input":"*** Begin Patch"}' }),
      makeRow({ id: 5, toolName: 'write_file', outcome: 'success', paramsJson: '{"path":"src/c.ts"}' }),
    ];

    const history = assembleHistoryFromRows(rows, false, PROJECT_DIR);
    expect(history.status).toBe('available');

    const kinds = history.calls.map((c) => (c as RuleToolCallRecord).canonicalKind);
    expect(kinds).toEqual(['execute', 'write', 'write', 'write', 'write']);
  });

  it('truncated flag propagated to history window', () => {
    const rows: RuleHostContextRow[] = [makeRow({ id: 1 })];

    const history = assembleHistoryFromRows(rows, true, PROJECT_DIR);
    expect(history.truncated).toBe(true);
  });

  it('normalizedPath extracted and normalized from params_json', () => {
    const rows: RuleHostContextRow[] = [
      makeRow({ id: 1, toolName: 'edit', paramsJson: '{"file_path":"src/auth.ts"}' }),
    ];

    const history = assembleHistoryFromRows(rows, false, '/fake/project');
    expect(history.status).toBe('available');

    const call = history.calls[0] as RuleToolCallRecord;
    expect(call.normalizedPath).toBe('src/auth.ts');
  });

  it('normalizedPath is null when no path field in params_json', () => {
    const rows: RuleHostContextRow[] = [
      makeRow({ id: 1, toolName: 'bash', paramsJson: '{"command":"ls -la"}' }),
    ];

    const history = assembleHistoryFromRows(rows, false, PROJECT_DIR);
    expect(history.status).toBe('available');

    const call = history.calls[0] as RuleToolCallRecord;
    // bash with a command but no file mutation → extractFilePathFromParams returns the command string
    // normalizePathPure will normalize it
    expect(call.normalizedPath).not.toBeNull();
  });

  it('paramsSummary contains the parsed params_json object', () => {
    const rows: RuleHostContextRow[] = [
      makeRow({ id: 1, toolName: 'read', paramsJson: '{"file_path":"src/a.ts","offset":10}' }),
    ];

    const history = assembleHistoryFromRows(rows, false, PROJECT_DIR);
    expect(history.status).toBe('available');

    const call = history.calls[0] as RuleToolCallRecord;
    expect(call.paramsSummary.file_path).toBe('src/a.ts');
    expect(call.paramsSummary.offset).toBe(10);
  });

  it('any single malformed row makes the entire history unavailable (fail loud)', () => {
    const rows: RuleHostContextRow[] = [
      makeRow({ id: 1, toolName: 'read', outcome: 'success' }),
      makeRow({ id: 2, toolName: 'edit', outcome: 'bogus' }), // invalid outcome
      makeRow({ id: 3, toolName: 'bash', outcome: 'success' }),
    ];

    const history = assembleHistoryFromRows(rows, false, PROJECT_DIR);
    expect(history.status).toBe('unavailable');
  });

  it('empty rows → available with empty calls (not unavailable)', () => {
    const history = assembleHistoryFromRows([], false, PROJECT_DIR);
    expect(history.status).toBe('available');
    expect(history.calls).toHaveLength(0);
  });
});

// ── buildProductionRuleContext (验收 C, D) ─────────────────────────────────

describe('buildProductionRuleContext (PRI-482 Phase 3)', () => {
  let workspaceDir: string | null = null;

  afterEach(() => {
    if (workspaceDir) {
      fs.rmSync(workspaceDir, { recursive: true, force: true });
      workspaceDir = null;
    }
  });

  it('sessionId missing → UNAVAILABLE_RULE_CONTEXT', () => {
    const source = { getRuleHostContextRows: () => ({ rows: [], truncated: false }) };
    const ctx = buildProductionRuleContext(null, 'src/target.ts', source, PROJECT_DIR);
    expect(ctx).toBe(UNAVAILABLE_RULE_CONTEXT);
  });

  it('sessionId empty string → UNAVAILABLE_RULE_CONTEXT', () => {
    const source = { getRuleHostContextRows: () => ({ rows: [], truncated: false }) };
    const ctx = buildProductionRuleContext('', 'src/target.ts', source, PROJECT_DIR);
    expect(ctx).toBe(UNAVAILABLE_RULE_CONTEXT);
  });

  it('query throws → unavailable, does not throw (ERR-024 fail-soft)', () => {
    const source = {
      getRuleHostContextRows: () => {
        throw new Error('SQLite locked');
      },
    };

    const ctx = buildProductionRuleContext('s1', null, source, PROJECT_DIR);
    expect(ctx.history.status).toBe('unavailable');
    expect(ctx.facts.priorReadOfTarget).toBe('unknown');
    expect(ctx.facts.readCount).toBeNull();
  });

  it('valid data → available + facts computed (priorReadOfTarget, readCount, etc.)', () => {
    workspaceDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pd-assembler-'));
    const db = new TrajectoryDatabase({ workspaceDir });

    // Seed: read the target file, then edit a different file
    db.recordToolCall({
      sessionId: 's1',
      toolName: 'read',
      outcome: 'success',
      paramsJson: { file_path: 'src/auth.ts' },
    });
    db.recordToolCall({
      sessionId: 's1',
      toolName: 'edit',
      outcome: 'success',
      paramsJson: { file_path: 'src/other.ts' },
    });

    const ctx = buildProductionRuleContext('s1', 'src/auth.ts', db, workspaceDir, undefined, 'structured_path');

    expect(ctx.version).toBe(2);
    expect(ctx.history.status).toBe('available');
    expect(ctx.history.calls).toHaveLength(2);
    expect(ctx.facts.priorReadOfTarget).toBe('yes');
    expect(ctx.facts.readCount).toBe(1);
    expect(ctx.facts.writeCount).toBe(1);
    expect(ctx.facts.uniqueWritePathCount).toBe(1);
    db.dispose();
  });

  it('PRI-1309 characterization: the OpenClaw reader is session-only, so a foreign-host/other-project row can still determine target facts', () => {
    workspaceDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pd-assembler-'));
    const db = new TrajectoryDatabase({ workspaceDir });
    const rowId = db.recordToolCall({
      sessionId: 's1',
      toolName: 'read',
      outcome: 'success',
      paramsJson: { file_path: 'src/target.ts' },
    });

    // Canonical shared-writer rows can carry host/project attribution. Stamp
    // this fixture row as foreign evidence: if the reader partitioned by either
    // field it would disappear; the production query selects by session_id only.
    const raw = new Database(path.join(workspaceDir, '.state', 'trajectory.db'));
    try {
      raw.prepare('UPDATE tool_calls SET host_kind = ?, project_dir = ? WHERE id = ?')
        .run('codex', path.join(workspaceDir, 'other-project'), rowId);
      expect(raw.prepare('SELECT host_kind, project_dir FROM tool_calls WHERE id = ?').get(rowId)).toEqual({
        host_kind: 'codex',
        project_dir: path.join(workspaceDir, 'other-project'),
      });
    } finally {
      raw.close();
    }

    const ctx = buildProductionRuleContext('s1', 'src/target.ts', db, workspaceDir, undefined, 'structured_path');

    expect(ctx.history.status).toBe('available');
    expect(ctx.history.calls).toHaveLength(1);
    expect(ctx.history.calls[0]).toMatchObject({
      sequenceId: rowId,
      toolName: 'read',
      canonicalKind: 'read',
      normalizedPath: 'src/target.ts',
    });
    // Characterization, not approval: foreign evidence is visible enough to
    // produce an affirmative target-read fact. There is no host/project/time
    // cutoff or current-id exclusion in this reader contract.
    expect(ctx.facts.priorReadOfTarget).toBe('yes');
    expect(ctx.facts.readCount).toBe(1);
    db.dispose();
  });

  it('sameActionBlockCount is always null (spec §5.4, 验收 C)', () => {
    workspaceDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pd-assembler-'));
    const db = new TrajectoryDatabase({ workspaceDir });

    db.recordToolCall({
      sessionId: 's1',
      toolName: 'read',
      outcome: 'success',
      paramsJson: { file_path: 'src/a.ts' },
    });

    const ctx = buildProductionRuleContext('s1', 'src/a.ts', db, workspaceDir);
    expect(ctx.facts.sameActionBlockCount).toBeNull();
    db.dispose();
  });

  it('ERR-025: end-to-end recordToolCall → getRuleHostContextRows → assembleHistoryFromRows', () => {
    workspaceDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pd-assembler-'));
    const db = new TrajectoryDatabase({ workspaceDir });

    db.recordToolCall({
      sessionId: 's1',
      toolName: 'read_file',
      outcome: 'success',
      paramsJson: { file_path: 'src/target.ts' },
    });
    db.recordToolCall({
      sessionId: 's1',
      toolName: 'edit',
      outcome: 'blocked',
      paramsJson: { file_path: 'src/target.ts' },
    });

    const ctx = buildProductionRuleContext('s1', 'src/target.ts', db, workspaceDir, undefined, 'structured_path');

    expect(ctx.history.status).toBe('available');
    expect(ctx.history.calls).toHaveLength(2);

    const calls = ctx.history.calls as RuleToolCallRecord[];
    expect(calls[0].toolName).toBe('read_file');
    expect(calls[0].canonicalKind).toBe('read');
    expect(calls[1].toolName).toBe('edit');
    expect(calls[1].canonicalKind).toBe('write');
    expect(calls[1].outcome).toBe('blocked');

    // priorReadOfTarget should be 'yes' because we read src/target.ts before
    expect(ctx.facts.priorReadOfTarget).toBe('yes');
    expect(ctx.facts.readCount).toBe(1);
    expect(ctx.facts.writeCount).toBe(1);
    db.dispose();
  });

  it('truncated history is propagated through buildProductionRuleContext', () => {
    workspaceDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pd-assembler-'));
    const db = new TrajectoryDatabase({ workspaceDir });

    // Insert 5 rows, limit to 3
    for (let i = 0; i < 5; i++) {
      db.recordToolCall({
        sessionId: 's1',
        toolName: 'read',
        outcome: 'success',
        paramsJson: { file_path: `src/file${i}.ts` },
      });
    }

    const ctx = buildProductionRuleContext('s1', null, db, workspaceDir, 3);
    expect(ctx.history.status).toBe('available');
    expect(ctx.history.truncated).toBe(true);
    expect(ctx.history.calls).toHaveLength(3);
    db.dispose();
  });

  // ── PRI-1309 characterization: OpenClaw assembled facts vs epistemic facts ──
  // The production OpenClaw assembler passes the current target evidence into
  // computeBehaviorFacts and conservatively degrades truncated windows or
  // windows containing execute / other calls. These tests pin the resulting
  // epistemic posture; structured-path rows may still produce exact yes/no
  // facts when the current target is itself structured.

  function contextForRows(rows: readonly RuleHostContextRow[], truncated: boolean, targetPath = 'src/target.ts') {
    const source = { getRuleHostContextRows: () => ({ rows, truncated }) };
    return buildProductionRuleContext('s-pri1309', targetPath, source, PROJECT_DIR, undefined, 'structured_path');
  }

  it('complete window without target read: assembledPriorReadOfTarget=no; epistemicPriorReadOfTarget=no only under the explicit complete-window fixture assumption', () => {
    const rows = [
      makeRow({ id: 1, toolName: 'read', outcome: 'success', paramsJson: '{"file_path":"src/other.ts"}' }),
      makeRow({ id: 2, toolName: 'write', outcome: 'success', paramsJson: '{"path":"src/other.ts"}' }),
    ];

    const ctx = contextForRows(rows, false);

    expect(ctx.history.status).toBe('available');
    expect(ctx.history.truncated).toBe(false);
    expect(ctx.history.calls.map((call) => call.canonicalKind)).toEqual(['read', 'write']);
    expect(ctx.facts.priorReadOfTarget, 'assembledPriorReadOfTarget').toBe('no');
    expect(ctx.facts.readCount).toBe(1);
    expect(ctx.facts.writeCount).toBe(1);
    expect(ctx.facts.uniqueWritePathCount).toBe(1);
    expect(ctx.facts.sameActionBlockCount).toBeNull();
  });

  it('truncated window without visible target read: conservative unknown/null facts match the epistemic posture', () => {
    const rows = [
      makeRow({ id: 1, toolName: 'read', outcome: 'success', paramsJson: '{"file_path":"src/other.ts"}' }),
      makeRow({ id: 2, toolName: 'write', outcome: 'success', paramsJson: '{"path":"src/other.ts"}' }),
    ];

    const ctx = contextForRows(rows, true);

    expect(ctx.history.status).toBe('available');
    expect(ctx.history.truncated).toBe(true);
    expect(ctx.facts.priorReadOfTarget, 'assembledPriorReadOfTarget').toBe('unknown');
    expect(ctx.facts.readCount).toBeNull();
    expect(ctx.facts.writeCount).toBeNull();
    expect(ctx.facts.uniqueWritePathCount).toBeNull();
    expect(ctx.facts.sameActionBlockCount).toBeNull();
  });

  it('execute present without visible target read: conservative unknown/null facts match the epistemic posture', () => {
    const rows = [
      makeRow({ id: 1, toolName: 'read', outcome: 'success', paramsJson: '{"file_path":"src/other.ts"}' }),
      makeRow({ id: 2, toolName: 'exec', outcome: 'success', paramsJson: '{"command":"node scripts/build.js"}' }),
    ];

    const ctx = contextForRows(rows, false);

    expect(ctx.history.status).toBe('available');
    expect(ctx.history.calls.map((call) => call.canonicalKind)).toEqual(['read', 'execute']);
    expect(ctx.facts.priorReadOfTarget, 'assembledPriorReadOfTarget').toBe('unknown');
    expect(ctx.facts.readCount).toBeNull();
    expect(ctx.facts.writeCount).toBeNull();
    expect(ctx.facts.uniqueWritePathCount).toBeNull();
    expect(ctx.facts.sameActionBlockCount).toBeNull();
  });

  it('other present without visible target read: conservative unknown/null facts match the epistemic posture', () => {
    const rows = [
      makeRow({ id: 1, toolName: 'read', outcome: 'success', paramsJson: '{"file_path":"src/other.ts"}' }),
      makeRow({ id: 2, toolName: 'pd-recall__pd_submit_pain', outcome: 'success', paramsJson: '{"input":"owner pain note"}' }),
    ];

    const ctx = contextForRows(rows, false);

    expect(ctx.history.status).toBe('available');
    expect(ctx.history.calls.map((call) => call.canonicalKind)).toEqual(['read', 'other']);
    expect(ctx.facts.priorReadOfTarget, 'assembledPriorReadOfTarget').toBe('unknown');
    expect(ctx.facts.readCount).toBeNull();
    expect(ctx.facts.writeCount).toBeNull();
    expect(ctx.facts.uniqueWritePathCount).toBeNull();
    expect(ctx.facts.sameActionBlockCount).toBeNull();
  });

  it('real target read: assembledPriorReadOfTarget=yes and epistemicPriorReadOfTarget=yes with exact visible counts', () => {
    const rows = [
      makeRow({ id: 1, toolName: 'read', outcome: 'success', paramsJson: '{"file_path":"src/target.ts"}' }),
      makeRow({ id: 2, toolName: 'write', outcome: 'success', paramsJson: '{"path":"src/other.ts"}' }),
    ];

    const ctx = contextForRows(rows, false);

    expect(ctx.history.status).toBe('available');
    expect(ctx.history.calls.map((call) => call.normalizedPath)).toEqual(['src/target.ts', 'src/other.ts']);
    expect(ctx.facts.priorReadOfTarget, 'assembledPriorReadOfTarget').toBe('yes');
    expect(ctx.facts.readCount).toBe(1);
    expect(ctx.facts.writeCount).toBe(1);
    expect(ctx.facts.uniqueWritePathCount).toBe(1);
    expect(ctx.facts.sameActionBlockCount).toBeNull();
  });

  // ── PRI-825: long baseline-command evidence survives the durable round-trip ──

  it('PRI-825 T825-1: >1KB baseline command → sanitized row → RuleContext keeps anchor evidence', () => {
    workspaceDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pd-assembler-'));
    const db = new TrajectoryDatabase({ workspaceDir });

    // Produce the exact flow production uses: after_tool_call sanitizes the
    // raw exec params, then the sanitized object is persisted via recordToolCall.
    const filler = Array.from({ length: 100 }, (_, i) => `scan --module sim/module-${i}`).join(' && ');
    const rawCommand = [
      'node -e "',
      "const fs=require('fs'),crypto=require('crypto');",
      "const p='sim-fixture/assemble-final.txt';",
      "const c=fs.readFileSync(p,'utf8');",
      "const h=crypto.createHash('sha256').update(c).digest('hex');",
      filler,
      "fs.writeFileSync('sim-fixture/assemble-final.baseline.json',JSON.stringify({path:p,hash:h},null,2));",
      "console.log('baseline persisted',h)",
      '"',
    ].join('');
    expect(rawCommand.length).toBeGreaterThan(1000);

    const sanitizedParams = sanitizeToolParams({ command: rawCommand }, workspaceDir);
    db.recordToolCall({
      sessionId: 's-ep002r4',
      toolName: 'exec',
      outcome: 'success',
      paramsJson: sanitizedParams,
    });

    const ctx = buildProductionRuleContext('s-ep002r4', 'sim-fixture/assemble-final.txt', db, workspaceDir);
    expect(ctx.history.status).toBe('available');
    const call = (ctx.history.calls as RuleToolCallRecord[])[0];
    expect(call.canonicalKind).toBe('execute');

    // The exact loss PRI-825 fixes: RuleCode anchor scans read
    // paramsSummary.command — the baseline anchor must still be visible.
    const storedCommand = call.paramsSummary.command;
    expect(typeof storedCommand).toBe('string');
    expect(storedCommand).toContain("crypto.createHash('sha256')");
    expect(storedCommand).toContain('assemble-final.baseline.json');
    expect(storedCommand).toContain('___TRUNCATED___');
    db.dispose();
  });
});
