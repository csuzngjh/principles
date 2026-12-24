import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import * as crypto from 'node:crypto';
import {
  SqliteConnection,
  SqliteApprovalQueueStore,
  SqlitePIArtifactStore,
  ApprovalQueue,
  PrincipleTreeLedgerAdapter,
} from '@principles/core/runtime';
import { checkPromptArtifactDeliverability, resolvePromptInjectionRouteDecision, saveHostToolDeclaration } from '@principles/host-runtime';
import { Command } from 'commander';
import { registerRuntimeActivationApproveCommand, handleActivationApprove } from '../../src/commands/runtime-activation.js';

/**
 * PD_PROMPT_CAPACITY_V1 B1 / AC-07 (CLI side, real workspace, real stores):
 * the pd activation approve write gate runs the SAME host-runtime precheck as
 * the Console BEFORE any governance write. Refusal: structured reason +
 * nextAction (cli-6), exit code 1, single JSON object on stdout (cli-1), and
 * NO mutation of approvals/activations/ledger (cli-5).
 */

let tmpDir: string;
let sqliteConn: SqliteConnection;
let consoleLogSpy: ReturnType<typeof vi.spyOn>;
let consoleErrorSpy: ReturnType<typeof vi.spyOn>;

function newPrincipleId(): string {
  return crypto.randomUUID();
}

function seedLedgerPrinciple(principleId: string, text: string): void {
  const stateDir = path.join(tmpDir, '.state');
  fs.mkdirSync(stateDir, { recursive: true });
  new PrincipleTreeLedgerAdapter({ stateDir }).writeProbationEntry({
    id: principleId,
    title: `capacity test ${principleId}`,
    text,
    triggerPattern: 'before_tool_call',
    action: 'inject review note',
    status: 'probation',
    evaluability: 'weak_heuristic',
    sourceRef: `candidate://candidate-${principleId}`,
    createdAt: new Date().toISOString(),
  });
}

async function seedArtifact(artifactId: string, principleId: string, text: string): Promise<void> {
  const store = new SqlitePIArtifactStore(sqliteConn);
  const now = new Date().toISOString();
  await store.upsertArtifact({
    artifactId,
    artifactKind: 'principle',
    sourceTaskId: `task-${artifactId}`,
    sourcePrincipleId: principleId,
    sourceRuleId: undefined,
    lineageArtifactIds: [],
    validationStatus: 'validated',
    contentJson: JSON.stringify({ principleId, text }),
    createdAt: now,
    updatedAt: now,
  });
}

async function seedPendingApproval(approvalId: string, artifactId: string): Promise<void> {
  const queue = new ApprovalQueue(new SqliteApprovalQueueStore(sqliteConn));
  await queue.enqueue({
    artifactId,
    channel: 'prompt',
    riskLevel: 'low',
    confidence: 0.85,
    summary: `capacity gate ${approvalId}`,
    triggerReason: 'test',
  }, new Date().toISOString());
  const db = sqliteConn.getDb();
  db.prepare('UPDATE approvals SET approval_id = ? WHERE approval_id = ?').run(approvalId, `apr_prompt_${artifactId}`);
}

describe('pd activation approve — prompt capacity write gate (B1/AC-07, real workspace)', () => {
  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pd-cli-capacity-'));
    fs.mkdirSync(path.join(tmpDir, '.state'), { recursive: true });
    const declared = saveHostToolDeclaration(tmpDir, {
      version: 1,
      hostKind: 'openclaw',
      mappings: [{ rawToolName: 'bash', canonicalKind: 'execute' }],
      declaredAt: new Date().toISOString(),
    });
    if (!declared.ok) throw new Error(`declaration save failed: ${declared.reason}`);
    sqliteConn = new SqliteConnection({ workspaceDir: tmpDir });
    consoleLogSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    consoleErrorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
  });

  afterEach(() => {
    consoleLogSpy.mockRestore();
    consoleErrorSpy.mockRestore();
    process.exitCode = 0;
    try { sqliteConn.close(); } catch { /* ignore */ }
    try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch { /* ignore */ }
  });

  it('refuses an undeliverable statement BEFORE any write: structured JSON, exit 1, approval pending, no activation, ledger candidate', async () => {
    const principleId = newPrincipleId();
    // SPEC-PD-MODEL-AWARE-PROMPT-BUDGET-001 §6.3 (v0.2): undeliverable means
    // the entry exceeds the MAXIMUM supported budget (32000 chars) — a
    // 2100-char statement is model_dependent (see the dedicated test below),
    // so the refusal fixture must exceed the max tier on the list route
    // (34000 chars → joined-line cost ≈34041 > 32000).
    seedLedgerPrinciple(principleId, 'O'.repeat(34000));
    await seedArtifact('art-cli-oversize', principleId, 'O'.repeat(34000));
    await seedPendingApproval('apr-cli-oversize', 'art-cli-oversize');

    await handleActivationApprove({ workspace: tmpDir, approvalId: 'apr-cli-oversize', json: true });

    // cli-1: exactly one parseable JSON object on stdout.
    expect(consoleLogSpy).toHaveBeenCalledTimes(1);
    const output = JSON.parse(consoleLogSpy.mock.calls[0][0] as string) as {
      ok: boolean; reason: string; nextAction: string;
    };
    expect(output.ok).toBe(false);
    expect(output.reason).toContain('prompt_capacity_refused');
    expect(output.reason).toContain('single_item_exceeds_budget');
    expect(output.reason).toContain('16000-char maximum supported budget');
    expect(output.nextAction).toContain('modify to injectable version');
    expect(process.exitCode).toBe(1);

    // cli-5: no forbidden mutations — approval pending, zero activations.
    const approvalRow = sqliteConn.getDb()
      .prepare('SELECT status FROM approvals WHERE approval_id = ?')
      .get('apr-cli-oversize') as { status: string };
    expect(approvalRow.status).toBe('pending');
    const activationCount = sqliteConn.getDb()
      .prepare('SELECT COUNT(*) AS n FROM activations WHERE artifact_id = ?')
      .get('art-cli-oversize') as { n: number };
    expect(activationCount.n).toBe(0);
  });

  it('SPEC-PD-MODEL-AWARE-PROMPT-BUDGET-001 §6.3: a model_dependent statement (fits 1250..32000 only) PROCEEDS with an observable notice, never a refusal', async () => {
    const principleId = newPrincipleId();
    // 2100 chars on the list route ≈ 2141 serialized: > the 1250 floor, ≤ the
    // 32000 ceiling — injectability depends on the runtime model.
    seedLedgerPrinciple(principleId, 'M'.repeat(2100));
    await seedArtifact('art-cli-mid', principleId, 'M'.repeat(2100));
    await seedPendingApproval('apr-cli-mid', 'art-cli-mid');

    await handleActivationApprove({ workspace: tmpDir, approvalId: 'apr-cli-mid', json: true });

    // cli-1 intact: stdout carries exactly one JSON object — the RESULT, not
    // a notice banner. The notice is observable on stderr (rc-9).
    expect(consoleLogSpy).toHaveBeenCalledTimes(1);
    const output = JSON.parse(consoleLogSpy.mock.calls[0][0] as string) as {
      ok: boolean; activationId?: string; reason?: string;
    };
    expect(output.ok).toBe(true);
    expect(typeof output.activationId).toBe('string');
    expect(process.exitCode).toBe(0);
    const stderr = consoleErrorSpy.mock.calls.map((c) => String(c[0])).join('\n');
    expect(stderr).toContain('prompt_capacity_model_dependent');
    expect(stderr).toContain('1250..16000');
    expect(stderr).toMatch(/serialized entry is \d+ chars/);
    // The approval was NOT refused by uncertainty.
    const approvalRow = sqliteConn.getDb()
      .prepare('SELECT status FROM approvals WHERE approval_id = ?')
      .get('apr-cli-mid') as { status: string };
    expect(approvalRow.status).toBe('approved');
  });

  it('confirms the single shared route (single_route_all_hosts) when host facts are absent, without guessing a host, and still binds an explicit --target-host', async () => {
    // PRI-1137: no host attribution is NOT "route unconfirmed" any more. Every
    // standard host takes the one shared route, so approval proceeds; the host
    // stays unbound unless the request names it.
    const bareDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pd-cli-capacity-bare-'));
    try {
      fs.mkdirSync(path.join(bareDir, '.state'), { recursive: true });
      const principleId = newPrincipleId();
      const conn = new SqliteConnection({ workspaceDir: bareDir });
      new PrincipleTreeLedgerAdapter({ stateDir: path.join(bareDir, '.state') }).writeProbationEntry({
        id: principleId,
        title: 'bare principle',
        text: 'bare short text',
        triggerPattern: 'before_tool_call',
        action: 'inject review note',
        status: 'probation',
        evaluability: 'weak_heuristic',
        sourceRef: `candidate://candidate-${principleId}`,
        createdAt: new Date().toISOString(),
      });
      const store = new SqlitePIArtifactStore(conn);
      const now = new Date().toISOString();
      await store.upsertArtifact({
        artifactId: 'art-bare',
        artifactKind: 'principle',
        sourceTaskId: 'task-art-bare',
        sourcePrincipleId: principleId,
        sourceRuleId: undefined,
        lineageArtifactIds: [],
        validationStatus: 'validated',
        contentJson: JSON.stringify({ principleId, text: 'bare short text' }),
        createdAt: now,
        updatedAt: now,
      });
      const queue = new ApprovalQueue(new SqliteApprovalQueueStore(conn));
      await queue.enqueue({
        artifactId: 'art-bare', channel: 'prompt', riskLevel: 'low', confidence: 0.8,
        summary: 'bare', triggerReason: 'test',
      }, now);
      conn.getDb().prepare('UPDATE approvals SET approval_id = ? WHERE approval_id = ?').run('apr-bare', 'apr_prompt_art-bare');

      // 1) Route decision: confirmed shared route, NO guessed hostKind.
      const decision = resolvePromptInjectionRouteDecision({ workspaceDir: bareDir });
      expect(decision.status).toBe('confirmed');
      if (decision.status !== 'confirmed') throw new Error('expected confirmed route');
      expect(decision.route).toBe('shared_render');
      expect(decision.basis).toBe('single_route_all_hosts');
      expect(decision.hostKind).toBeUndefined();

      // 2) Deliverability uses the real shared full-directive serialization and
      //    the workspace's real selfReportEnabled state; short text is deliverable.
      const artifact = {
        artifactId: 'art-bare', artifactKind: 'principle',
        contentJson: JSON.stringify({ principleId, text: 'bare short text' }),
        validationStatus: 'validated',
      };
      const fit = await checkPromptArtifactDeliverability({ workspaceDir: bareDir, artifact });
      expect(fit.status).toBe('deliverable');
      if (fit.status !== 'deliverable') throw new Error('expected deliverable');
      expect(fit.route).toBe('shared_render');
      expect(fit.basis).toBe('single_route_all_hosts');
      expect(fit.hostKind).toBeUndefined();
      expect(fit.budgetScope).toBe('full_directive_context');
      expect(fit.costChars).toBeGreaterThan(0);
      conn.close();

      // 3) No --target-host: the approval is NOT refused by uncertainty.
      await handleActivationApprove({ workspace: bareDir, approvalId: 'apr-bare', json: true });
      const approved = JSON.parse(consoleLogSpy.mock.calls[0][0] as string) as { ok: boolean; activationId?: string };
      expect(approved.ok).toBe(true);
      expect(typeof approved.activationId).toBe('string');
      expect(process.exitCode).toBe(0);

      // 4) Explicit request-level host still binds attribution (and its own route).
      const bound = resolvePromptInjectionRouteDecision({ workspaceDir: bareDir, targetHost: 'codex' });
      expect(bound).toMatchObject({ status: 'confirmed', hostKind: 'codex', route: 'shared_render', basis: 'explicit_target' });
      const boundFit = await checkPromptArtifactDeliverability({ workspaceDir: bareDir, targetHost: 'codex', artifact });
      expect(boundFit).toMatchObject({
        status: 'deliverable', hostKind: 'codex', route: 'shared_render', basis: 'explicit_target',
      });
    } finally {
      try { fs.rmSync(bareDir, { recursive: true, force: true }); } catch { /* ignore */ }
    }
  });

  it('rejects an invalid --target-host value before any read or write', async () => {
    await handleActivationApprove({ workspace: tmpDir, approvalId: 'apr-any', json: true, targetHost: 'vscode' as 'openclaw' });
    const output = JSON.parse(consoleLogSpy.mock.calls[0][0] as string) as { ok: boolean; reason: string };
    expect(output.ok).toBe(false);
    expect(output.reason).toContain('invalid_target_host');
    expect(process.exitCode).toBe(1);
  });

  it('a deliverable statement passes the gate and activates (positive path through the real chain)', async () => {
    const principleId = newPrincipleId();
    seedLedgerPrinciple(principleId, 'short cli statement');
    await seedArtifact('art-cli-ok', principleId, 'short cli statement');
    await seedPendingApproval('apr-cli-ok', 'art-cli-ok');

    await handleActivationApprove({ workspace: tmpDir, approvalId: 'apr-cli-ok', json: true });

    const output = JSON.parse(consoleLogSpy.mock.calls[0][0] as string) as { ok: boolean; activationId?: string; decision?: string };
    expect(output.ok).toBe(true);
    expect(output.decision).toBe('activated');
    expect(process.exitCode).toBe(0);
  });

  // ── Post-activation ledger upgrade: the CLI entry must leave the SAME
  // governance state as the Console entry (ApprovalsConsoleModel
  // upgradeLedgerPrinciple) — a committed activation AND an 'active' ledger
  // principle. Found on a real workspace: two CLI approvals left
  // principle_training_state.json at 'candidate' while `activations` said live.
  function readLedgerEntry(principleId: string): { status: string } {
    const ledger = JSON.parse(fs.readFileSync(path.join(tmpDir, '.state', 'principle_training_state.json'), 'utf8')) as {
      _tree: { principles: Record<string, { status: string }> };
    };
    const entry = ledger._tree.principles[principleId];
    if (!entry) throw new Error(`ledger principle ${principleId} missing`);
    return entry;
  }

  function writeLedgerStatus(principleId: string, status: string): void {
    const file = path.join(tmpDir, '.state', 'principle_training_state.json');
    const ledger = JSON.parse(fs.readFileSync(file, 'utf8')) as {
      _tree: { principles: Record<string, { status: string }> };
    };
    ledger._tree.principles[principleId].status = status;
    fs.writeFileSync(file, JSON.stringify(ledger), 'utf8');
  }

  it('upgrades the ledger principle to active after a successful approval — the post-step the Console entry already performs', async () => {
    const principleId = newPrincipleId();
    seedLedgerPrinciple(principleId, 'Search available information channels before escalating.');
    await seedArtifact('art-cli-ledger', principleId, 'Search available information channels before escalating.');
    await seedPendingApproval('apr-cli-ledger', 'art-cli-ledger');
    expect(readLedgerEntry(principleId).status).toBe('candidate');

    await handleActivationApprove({ workspace: tmpDir, approvalId: 'apr-cli-ledger', json: true });

    const output = JSON.parse(consoleLogSpy.mock.calls[0][0] as string) as { ok: boolean; decision?: string; ledgerWarning?: string };
    expect(output.ok).toBe(true);
    expect(output.decision).toBe('activated');
    expect(output.ledgerWarning).toBeUndefined();
    expect(readLedgerEntry(principleId).status).toBe('active');
  });

  it('a retry on an already-approved activation repairs a ledger left behind, without a second activation', async () => {
    const principleId = newPrincipleId();
    seedLedgerPrinciple(principleId, 'Verify the capability boundary before a consequential change.');
    await seedArtifact('art-cli-repair', principleId, 'Verify the capability boundary before a consequential change.');
    await seedPendingApproval('apr-cli-repair', 'art-cli-repair');
    await handleActivationApprove({ workspace: tmpDir, approvalId: 'apr-cli-repair', json: true });
    consoleLogSpy.mockClear();
    // Reproduce the pre-fix end state: activation committed, ledger still a candidate.
    writeLedgerStatus(principleId, 'candidate');
    expect(readLedgerEntry(principleId).status).toBe('candidate');

    await parseApprove('--approval-id', 'apr-cli-repair', '--retry-activation');

    const output = JSON.parse(consoleLogSpy.mock.calls[0][0] as string) as { ok: boolean; decision?: string };
    expect(output.ok).toBe(true);
    expect(output.decision).toBe('already_activated');
    expect(readLedgerEntry(principleId).status).toBe('active');
    const activationCount = sqliteConn.getDb()
      .prepare('SELECT COUNT(*) AS n FROM activations WHERE artifact_id = ?')
      .get('art-cli-repair') as { n: number };
    expect(activationCount.n).toBe(1);
  });

  // Review finding (PR #3065): the retry path re-runs the ledger upgrade for
  // an activation committed EARLIER. If the Owner archived the principle in
  // the Console since, an unconditional upgrade silently un-archived it.
  it('a retry never overrides a later Owner decision: activate → archive → retry keeps the archive and reports ledgerWarning', async () => {
    const principleId = newPrincipleId();
    seedLedgerPrinciple(principleId, 'Read the current state before rewriting a governed file.');
    await seedArtifact('art-cli-archive', principleId, 'Read the current state before rewriting a governed file.');
    await seedPendingApproval('apr-cli-archive', 'art-cli-archive');
    await handleActivationApprove({ workspace: tmpDir, approvalId: 'apr-cli-archive', json: true });
    expect(readLedgerEntry(principleId).status).toBe('active');
    consoleLogSpy.mockClear();

    // the Owner archives the principle in the Console afterwards (that entry writes the ledger only)
    writeLedgerStatus(principleId, 'archived');
    expect(readLedgerEntry(principleId).status).toBe('archived');

    await parseApprove('--approval-id', 'apr-cli-archive', '--retry-activation');

    const output = JSON.parse(consoleLogSpy.mock.calls[0][0] as string) as { ok: boolean; decision?: string; ledgerWarning?: string };
    expect(output.ok).toBe(true);
    expect(output.decision).toBe('already_activated');
    expect(output.ledgerWarning).toContain('archived');
    expect(readLedgerEntry(principleId).status).toBe('archived');
    const activationCount = sqliteConn.getDb()
      .prepare('SELECT COUNT(*) AS n FROM activations WHERE artifact_id = ?')
      .get('art-cli-archive') as { n: number };
    expect(activationCount.n).toBe(1);
  });

  it('control: a refused approval leaves the ledger principle a candidate — the upgrade runs only after a committed activation', async () => {
    const principleId = newPrincipleId();
    seedLedgerPrinciple(principleId, 'O'.repeat(34000));
    await seedArtifact('art-cli-ledger-oversize', principleId, 'O'.repeat(34000));
    await seedPendingApproval('apr-cli-ledger-oversize', 'art-cli-ledger-oversize');

    await handleActivationApprove({ workspace: tmpDir, approvalId: 'apr-cli-ledger-oversize', json: true });

    expect(process.exitCode).toBe(1);
    expect(readLedgerEntry(principleId).status).toBe('candidate');
  });
});

async function parseApprove(...args: string[]): Promise<void> {
  const program = new Command().exitOverride();
  registerRuntimeActivationApproveCommand(program.command('activation'));
  await program.parseAsync(['node', 'pd', 'activation', 'approve', '--workspace', tmpDir, '--json', ...args]);
}

describe('real parser approved retry contract', () => {
  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pd-cli-retry-'));
    fs.mkdirSync(path.join(tmpDir, '.state'), { recursive: true });
    sqliteConn = new SqliteConnection({ workspaceDir: tmpDir });
    consoleLogSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    consoleErrorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
  });
  afterEach(() => {
    vi.restoreAllMocks(); process.exitCode = 0; sqliteConn.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });
  it('preserves Alice approval after commit failure, retries with current capacity, and attributes the decision to Alice rather than Bob', async () => {
    const principleId = newPrincipleId();
    seedLedgerPrinciple(principleId, 'Before coding, verify the production callers.');
    await seedArtifact('old', principleId, 'Before coding, verify the production callers.');
    await seedArtifact('new', principleId, 'Before edits, verify callers.');
    sqliteConn.getDb().prepare("INSERT INTO activations (activation_id,idempotency_key,artifact_id,channel,action,target_ref,activated_at) VALUES (?,?,?,'prompt','prompt_activate',?,?)").run(`act_prompt_${principleId}`, 'old::prompt', 'old', `ledger://${principleId}`, '2026-10-08T03:00:00Z');
    await seedPendingApproval('apr-new', 'new');
    await parseApprove('--approval-id', 'apr-new', '--target-host', 'codex');
    expect(JSON.parse(consoleLogSpy.mock.calls[0][0]).reason).toBe('revision_intent_review_required');
    expect(JSON.parse(consoleLogSpy.mock.calls[0][0]).nextAction).toContain('pd artifact show old');
    expect(JSON.parse(consoleLogSpy.mock.calls[0][0]).nextAction).toContain('pd artifact show new');
    expect(sqliteConn.getDb().prepare('SELECT status FROM approvals WHERE approval_id = ?').get('apr-new')).toEqual({ status: 'pending' });
    consoleLogSpy.mockClear(); process.exitCode = 0;
    sqliteConn.getDb().exec("CREATE TRIGGER fail_supersede BEFORE INSERT ON activation_decisions WHEN NEW.decision = 'supersede' BEGIN SELECT RAISE(ABORT, 'test replacement failure'); END");
    await parseApprove('--approval-id', 'apr-new', '--target-host', 'codex', '--confirm-intent', '--decided-by', 'Alice');
    expect(JSON.parse(consoleLogSpy.mock.calls[0][0]).ok).toBe(false);
    expect(process.exitCode).toBe(1);
    expect(sqliteConn.getDb().prepare('SELECT status, decided_by FROM approvals WHERE approval_id = ?').get('apr-new')).toEqual({ status: 'approved', decided_by: 'Alice' });
    expect(sqliteConn.getDb().prepare('SELECT deactivated_at FROM activations WHERE artifact_id = ?').get('old')).toEqual({ deactivated_at: null });
    sqliteConn.getDb().exec('DROP TRIGGER fail_supersede');
    consoleLogSpy.mockClear(); process.exitCode = 0;
    // A failed attempt cannot authorize stale capacity on a later retry.
    fs.writeFileSync(path.join(tmpDir, '.pd', 'config.yaml'), 'features: [');
    await parseApprove('--approval-id', 'apr-new', '--target-host', 'codex', '--retry-activation', '--decided-by', 'Bob');
    expect(JSON.parse(consoleLogSpy.mock.calls[0][0]).ok).toBe(false);
    expect(sqliteConn.getDb().prepare('SELECT status, decided_by FROM approvals WHERE approval_id = ?').get('apr-new')).toEqual({ status: 'approved', decided_by: 'Alice' });
    fs.unlinkSync(path.join(tmpDir, '.pd', 'config.yaml'));
    consoleLogSpy.mockClear(); process.exitCode = 0;
    await parseApprove('--approval-id', 'apr-new', '--target-host', 'codex', '--retry-activation', '--decided-by', 'Bob');
    expect(JSON.parse(consoleLogSpy.mock.calls[0][0]).ok).toBe(true);
    expect(sqliteConn.getDb().prepare("SELECT owner_id FROM activation_decisions WHERE decision = 'supersede'").get()).toEqual({ owner_id: 'Alice' });
    await seedArtifact('next', principleId, 'Before edits, check callers.');
    sqliteConn.getDb().prepare('UPDATE pi_artifacts SET lineage_artifact_ids = ? WHERE artifact_id = ?').run(JSON.stringify(['old', 'new']), 'next');
    await seedPendingApproval('apr-next', 'next');
    consoleLogSpy.mockClear();
    await parseApprove('--approval-id', 'apr-next', '--target-host', 'codex', '--confirm-intent', '--decided-by', 'Alice');
    expect(JSON.parse(consoleLogSpy.mock.calls[0][0]).ok).toBe(true);
    consoleLogSpy.mockClear();
    await parseApprove('--approval-id', 'apr-next', '--target-host', 'codex', '--retry-activation', '--decided-by', 'Bob');
    expect(JSON.parse(consoleLogSpy.mock.calls[0][0]).ok).toBe(true);
    expect(sqliteConn.getDb().prepare('SELECT artifact_id FROM activations WHERE deactivated_at IS NULL').all()).toEqual([{ artifact_id: 'next' }]);
    expect(sqliteConn.getDb().prepare("SELECT artifact_id FROM activation_decisions WHERE decision = 'supersede' ORDER BY artifact_id").all()).toEqual([{ artifact_id: 'new' }, { artifact_id: 'old' }]);

    expect(sqliteConn.getDb().prepare('SELECT status, decided_by FROM approvals WHERE approval_id = ?').get('apr-new')).toEqual({ status: 'approved', decided_by: 'Alice' });
  });
});
