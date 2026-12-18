/**
 * `pd_submit_pain` contract tests — SPEC-PD-AGENT-PAIN-INGRESS-001 v0.8 §5,
 * acceptance matrix T01–T14b (adapter/protocol slice).
 *
 * Pins the OG-4 registration gate, strict input schema, no-write-on-rejection,
 * identity generation before the write, receipt passthrough, the §5.7 timeout
 * path (bounded read-back; never "not created", never auto-resubmit), and the
 * §5.4.3 transport-budget degradation order.
 *
 * The real persistence path (SQLite, anchor ledger, duplicate semantics) is
 * covered by the Core capability tests; this file proves the MCP surface does
 * not invent a second behaviour on top of it.
 */
import { describe, it, expect, vi } from 'vitest';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Client } from '@modelcontextprotocol/client';
import { InMemoryTransport } from '@modelcontextprotocol/server';
import type { CallToolResult } from '@modelcontextprotocol/client';
import {
  createPdMcpServer,
  createMcpPainId,
  SUBMIT_TOOL_NAME,
  SUBMIT_RECHECK_DEADLINE_MS,
  type SubmitCapabilityCall,
  type SubmitRecheckCall,
  type SubmitToolInput,
} from '../server.js';
import { assembleSubmitResult } from '../envelope.js';
import { assembleSubmitCapability } from '../submit-assembly.js';
import type { PdMcpHost } from '../workspace.js';
import { bootstrapTestWorkspaceDatabases } from './test-workspace-bootstrap.js';
import { ingestGovernanceObservations } from '@principles/host-runtime';
import { recordConversationIngestionConsent } from '@principles/host-runtime';

/** PRI-1283 R2 fixture: grant codex conversation-ingestion consent. */
function recordCodexConsent(workspaceDir: string, decision: 'granted' | 'revoked' = 'granted'): void {
  const recorded = recordConversationIngestionConsent(workspaceDir, 'codex', {
    decision,
    decidedVia: 'pd_codex_setup',
    decidedAt: new Date().toISOString(),
    disclosureVersion: 'g2b-2026-11-12',
  });
  if (!recorded.ok) throw new Error(recorded.reason);
}
import { evaluateAdmission, getDefaultPdConfig, pickDiagnosticianCandidate, recoverTaskIdentityFromReceipt, RuntimeStateManager, validatePainSubmitReceipt } from '@principles/core/runtime';
import {
  deriveSubmitTaskId,
  type PainSubmitReceipt,
} from '@principles/core/runtime/pain-submit-capability';

const WORKSPACE = 'C:\\pd-test-workspace';

function receipt(overrides: Partial<PainSubmitReceipt> = {}): PainSubmitReceipt {
  return {
    schemaVersion: 'pd.pain-submit-receipt.v1',
    capability: 'pd_submit_pain',
    status: 'submitted',
    painId: 'mcp_1700000000000_00000000',
    taskId: 'diagnosis_mcp_1700000000000_00000000',
    workspaceDir: WORKSPACE,
    diagnosis: { status: 'pending' },
    anchor: { type: 'established_principle', ref: 'p-1@2' },
    provenance: 'agent_reported_owner_approved',
    warnings: [],
    error: null,
    nextAction: 'Run `pd task show <taskId>` to follow the diagnosis.',
    ...overrides,
  };
}

interface SubmitHarness {
  client: Client;
  calls: { workspaceDir: string; painId: string; taskId: string; submission: SubmitToolInput }[];
  rechecks: { workspaceDir: string; painId: string; taskId: string }[];
  close: () => Promise<void>;
}

async function makeSubmitHarness(options: {
  submit?: SubmitCapabilityCall;
  recheck?: SubmitRecheckCall;
  deadlineMs?: number;
  workspaceDir?: string;
  host?: PdMcpHost;
} = {}): Promise<SubmitHarness> {
  const calls: SubmitHarness['calls'] = [];
  const rechecks: SubmitHarness['rechecks'] = [];
  const handle = createPdMcpServer({
    workspaceDir: options.workspaceDir ?? WORKSPACE,
    host: options.host ?? null,
    enableSubmitTool: true,
    deadlineMs: options.deadlineMs ?? 5000,
    callSubmitCapability:
      options.submit ??
      (async (input) => {
        calls.push(input);
        return receipt({ painId: input.painId, taskId: input.taskId });
      }),
    recheckSubmitTask:
      options.recheck ??
      (async (input) => {
        rechecks.push(input);
        return 'not_found';
      }),
    logSink: () => undefined,
  });
  const client = new Client({ name: 'submit-contract-test-client', version: '0.0.0' });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await Promise.all([client.connect(clientTransport), handle.mcpServer.connect(serverTransport)]);
  return {
    client,
    calls,
    rechecks,
    close: async () => {
      await client.close();
      await handle.mcpServer.close();
    },
  };
}

function textOf(result: CallToolResult): string {
  expect(result.content).toHaveLength(1);
  const [block] = result.content;
  if (block === undefined || block.type !== 'text') throw new Error('expected single text content block');
  return block.text;
}

function parseReceipt(result: CallToolResult): PainSubmitReceipt {
  return JSON.parse(textOf(result)) as PainSubmitReceipt;
}

const VALID_INPUT = {
  reason: 'Anchor: principle p-1@2 requires X. Observed: Y. Deviation: Y contradicts X. Why it matters: it blocks a task the Owner asked for.',
  anchorType: 'established_principle',
  anchorRef: 'p-1@2',
  painType: 'principle_deviation',
} as const;

// Synthetic server-side witnesses, independent of the MCP client.
function codexWitness(sessionId: string, submissionTurnId: string, ...targets: string[]) {
  return () => {
    const targetTurnId = targets.shift();
    return targetTurnId === undefined ? undefined : {
      host: 'codex', sessionId, submissionTurnId, toolCallId: 'fixture-call-' + targetTurnId, targetTurnId,
    };
  };
}

describe('OG-4 registration gate (§5.1.1, T43)', () => {
  it('the default server exposes the recall tool only — no pd_submit_pain', async () => {
    const handle = createPdMcpServer({
      workspaceDir: WORKSPACE,
      callCapability: async () => {
        throw new Error('not called');
      },
      logSink: () => undefined,
    });
    const client = new Client({ name: 'gate-test-client', version: '0.0.0' });
    const [ct, st] = InMemoryTransport.createLinkedPair();
    await Promise.all([client.connect(ct), handle.mcpServer.connect(st)]);
    const tools = await client.listTools();
    expect(tools.tools).toHaveLength(1);
    expect(tools.tools[0]?.name).not.toBe(SUBMIT_TOOL_NAME);
    await client.close();
    await handle.mcpServer.close();
  });

  it('opting in exposes both tools with the submit tool NOT marked read-only', async () => {
    const h = await makeSubmitHarness();
    const tools = await h.client.listTools();
    expect(tools.tools.map((tool) => tool.name).sort()).toEqual(
      ['pd_recall_principle_pains', SUBMIT_TOOL_NAME].sort()
    );
    const submit = tools.tools.find((tool) => tool.name === SUBMIT_TOOL_NAME) as
      | { annotations?: { readOnlyHint?: boolean; destructiveHint?: boolean }; inputSchema?: Record<string, unknown> }
      | undefined;
    expect(submit).toBeDefined();
    expect(submit?.annotations?.readOnlyHint).toBe(false);
    expect(submit?.annotations?.destructiveHint).toBe(false);

    const schema = submit?.inputSchema as Record<string, unknown>;
    expect(schema.type).toBe('object');
    expect(schema.additionalProperties).toBe(false);
    expect(schema.required).toEqual(['reason', 'anchorType', 'anchorRef', 'painType']);
    const props = schema.properties as Record<string, { enum?: string[]; maxLength?: number; minLength?: number }>;
    expect(props.reason?.maxLength).toBe(2000);
    expect(props.reason?.minLength).toBe(1);
    expect(props.anchorRef?.maxLength).toBe(300);
    expect(props.anchorType?.enum).toEqual(['owner_expectation', 'established_principle', 'agent_instruction']);
    expect(props.painType?.enum).toEqual([
      'principle_deviation',
      'tool_failure',
      'subagent_error',
      'user_frustration',
      'unclassified',
    ]);
    await h.close();
  });

  it('exposes the current host native structured-confirmation tool in the submit description', async () => {
    const expected: Record<PdMcpHost, string> = {
      openclaw: 'ask_user',
      codex: 'request_user_input',
      workbuddy: 'AskUserQuestion',
    };
    for (const host of ['openclaw', 'codex', 'workbuddy'] as const) {
      const h = await makeSubmitHarness({ host });
      const tools = await h.client.listTools();
      const submit = tools.tools.find((tool) => tool.name === SUBMIT_TOOL_NAME);
      expect(submit?.description).toContain(expected[host]);
      expect(submit?.description).toContain('painType');
      expect(submit?.description).toContain('established_principle 锚点只能与 principle_deviation 一起提交');
      if (host === 'codex') expect(submit?.description).toContain('宿主协作模式规则');
      await h.close();
    }
  });

  it('opting in without an injected capability fails closed (no deprecated config fallback)', () => {
    expect(() =>
      createPdMcpServer({
        workspaceDir: WORKSPACE,
        enableSubmitTool: true,
        callCapability: async () => {
          throw new Error('not called');
        },
        logSink: () => undefined,
      })
    ).toThrow(/callSubmitCapability/);
  });
});

describe('input contract (§5.3) — rejected before any write', () => {
  it('rejects undeclared parameters (score/severity/sessionId) without calling the capability', async () => {
    const h = await makeSubmitHarness();
    const result = await h.client.callTool({
      name: SUBMIT_TOOL_NAME,
      arguments: { ...VALID_INPUT, score: 90, severity: 'critical', sessionId: 's-1' },
    });
    expect(result.isError).toBe(true);
    expect(h.calls).toHaveLength(0);
    expect(h.rechecks).toHaveLength(0);
    await h.close();
  });

  it('rejects a missing anchorRef without calling the capability', async () => {
    const h = await makeSubmitHarness();
    const result = await h.client.callTool({
      name: SUBMIT_TOOL_NAME,
      arguments: { reason: VALID_INPUT.reason, anchorType: VALID_INPUT.anchorType },
    });
    expect(result.isError).toBe(true);
    expect(h.calls).toHaveLength(0);
    await h.close();
  });

  it('rejects a missing painType without calling the capability', async () => {
    const h = await makeSubmitHarness();
    const { painType: _painType, ...withoutPainType } = VALID_INPUT;
    const result = await h.client.callTool({
      name: SUBMIT_TOOL_NAME,
      arguments: withoutPainType,
    });
    expect(result.isError).toBe(true);
    expect(h.calls).toHaveLength(0);
    await h.close();
  });

  it('rejects an over-long reason without calling the capability', async () => {
    const h = await makeSubmitHarness();
    const result = await h.client.callTool({
      name: SUBMIT_TOOL_NAME,
      arguments: { ...VALID_INPUT, reason: 'x'.repeat(2001) },
    });
    expect(result.isError).toBe(true);
    expect(h.calls).toHaveLength(0);
    await h.close();
  });

  // ── PRI-1260 → PRI-1274: the hostSession claim block and the B1 prebind ──

  /** B1 fixture workspace: real state.db + a config that grants the minimal
   * identity-metadata authorization (the new Workspace-level gate). Since
   * SPEC-PD-ZERO-CONFIG-LEARNING-001 the flag defaults ON, so both directions
   * are written explicitly — the false case exercises the supported Owner
   * override path rather than relying on omission. */
  async function b1Workspace(flags: { readonly minimalMetadata: boolean }): Promise<string> {
    const workspaceDir = await mkdtemp(join(tmpdir(), 'pd-b1-prebind-'));
    const config = getDefaultPdConfig();
    config.features.host_identity_minimal_metadata.enabled = flags.minimalMetadata;
    await mkdir(join(workspaceDir, '.pd'), { recursive: true });
    await writeFile(join(workspaceDir, '.pd', 'config.yaml'), JSON.stringify(config));
    await bootstrapTestWorkspaceDatabases(workspaceDir);
    return workspaceDir;
  }

  describe.each(['codex', 'openclaw', 'workbuddy'] as const)('P0 T05/T21 · %s', (host) => {
    const sessionId = 'same-session';
    const submissionTurnId = 'C';
    const toolCallId = 'physical-call';
    const hostMeta = host === 'codex'
      ? { threadId: sessionId, 'x-codex-turn-metadata': { turn_id: submissionTurnId } }
      : { 'pd.host-context.v1': { sessionId, submissionTurnId, toolCallId } };
    const proof = { host, sessionId, submissionTurnId, toolCallId, targetTurnId: 'A' };

    async function replay(meta: Record<string, unknown> | undefined, args: Record<string, unknown> = {}, witness?: unknown,
      verifyPersisted?: (workspaceDir: string, result: PainSubmitReceipt) => Promise<void>) {
      const workspaceDir = await b1Workspace({ minimalMetadata: true });
      const state = new RuntimeStateManager({ workspaceDir });
      await state.initialize();
      try {
        const recorded = recordConversationIngestionConsent(workspaceDir, host, {
          decision: 'granted', decidedVia: 'pd_codex_setup',
          decidedAt: new Date().toISOString(), disclosureVersion: 'g2b-2026-11-12',
        });
        if (!recorded.ok) throw new Error(recorded.reason);
        const ingested = ingestGovernanceObservations({
          workspaceDir,
          observations: ['A', 'B', 'C'].map((turn) => ({
            hostKind: host, rolloutIdentity: sessionId, rootSessionId: sessionId, hostTurnId: turn,
            kind: 'user_turn', logicalObservationKey: host === 'workbuddy' ? `wb|${sessionId}|record-${turn}` : `${host}|${sessionId}|${turn}|user`,
            visibleText: 'original-' + turn, source: 'live_hook', completeness: 'complete',
            observedAt: new Date().toISOString(),
          })),
        });
        if (!ingested.ok) throw new Error(ingested.reason);
        const assembly = assembleSubmitCapability(workspaceDir, host, {}, () => witness);
        if (!assembly.call) throw new Error('submit capability unavailable');
        const h = await makeSubmitHarness({ submit: assembly.call, workspaceDir, host });
        try {
          const result = parseReceipt(await h.client.callTool({
            name: SUBMIT_TOOL_NAME,
            arguments: {
              reason: 'Owner asked to verify the original action. An interjection is not that action.',
              anchorType: 'agent_instruction', anchorRef: 'AGENTS.md#verification', painType: 'tool_failure',
              ...args,
            },
            ...(meta === undefined ? {} : { _meta: meta }),
          }));
          expect(result.status, JSON.stringify(result.error)).toBe('submitted');
          if (!result.taskId) throw new Error('missing task id');
          const row = await state.getTask(result.taskId);
          await verifyPersisted?.(workspaceDir, result);
          return { result, data: JSON.parse(row?.diagnosticJson ?? '{}') };
        } finally {
          await h.close();
        }
      } finally {
        await state.close();
        await rm(workspaceDir, { recursive: true, force: true });
      }
    }

    it('does not authenticate a model claim by finding real historical turns', async () => {
      const { result, data } = await replay(undefined, { hostSession: { sessionId } });
      expect(result.sessionAssociation).toMatchObject({ status: 'unverified' });
      expect(data.sessionIdHint).toBeNull();
      expect(data.evidence).toEqual([]);
    });

    it.each([undefined, 'B'])('C is the report, neither C nor a model hint (%s) proves the action', async (hint) => {
      const { result, data } = await replay(hostMeta, hint ? { targetTurnId: hint } : {});
      expect(result.sessionAssociation).toEqual({ status: 'verified', sessionId, submissionTurnId });
      expect(data.painIngress.verifiedHostSession.targetTurnId).toBeUndefined();
      expect(data.painIngress.requestedTargetTurnId).toBe(hint);
      expect(data.evidence).toEqual([]);
      expect(data.recovery).toMatchObject({ state: 'waiting_for_receipt', reasonCode: 'target_turn_identity_unavailable' });
    });

    it('P0-hold: a session conflict and missing identity must stay distinct after persistence', async () => {
      const missing = await replay(undefined, {}, undefined, async (workspaceDir, result) => {
        const ordinary = validatePainSubmitReceipt(result, { workspaceDir });
        if (!ordinary.ok) throw new Error(ordinary.reasonCode);
        const sourceRef = host === 'workbuddy' ? `governance_observation:wb|${sessionId}|record-A`
          : `governance_observation:${host}|${sessionId}|A|user`;
        const read = vi.fn(() => ({ status: 'available' as const, entries: [{ sourceRef, note: 'A independently proven after ordinary absence' }] }));
        expect(await recoverTaskIdentityFromReceipt({
          workspaceDir, hostKind: host, receipt: ordinary.receipt,
          identity: { sessionId, submissionTurnId, toolCallId, targetTurnId: 'A' },
          authorization: { minimalMetadataGranted: true }, readTargetTurnEvidence: read,
          sourceMaterialAuthorization: { isHostSourceMaterialAuthorized: () => ({ authorized: true }) },
        })).toMatchObject({ status: 'recovered', disposition: { state: 'ready_for_diagnosis' } });
        expect(read.mock.calls).toEqual([[sessionId, 'A']]);
      });
      expect(missing.data.painIngress.correlation).toMatchObject({ status: 'unbound', reason: 'missing_host_session' });
      expect(missing.data.recovery?.reasonCode).not.toBe('host_context_conflict');
      const mismatch = await replay(hostMeta, { hostSession: { sessionId: 'different' } }, undefined, async (workspaceDir, result) => {
        const restarted = new RuntimeStateManager({ workspaceDir });
        await restarted.initialize();
        try {
          if (!result.taskId) throw new Error('missing task id');
          const persisted = await restarted.getTask(result.taskId);
          expect(JSON.parse(persisted?.diagnosticJson ?? '{}')).toMatchObject({
            sessionIdHint: null, evidence: [], recovery: { state: 'ambiguous_receipt', reasonCode: 'host_context_conflict' },
          });
          // A later delivery without the original association details must
          // obey the persisted conflict, not turn it into ordinary absence.
          const delayed = validatePainSubmitReceipt({
            ...result, sessionAssociation: { status: 'unverified', detail: host === 'codex'
              ? 'codex_host_metadata_missing' : 'host_session_claim_empty' },
          }, { workspaceDir });
          if (!delayed.ok) throw new Error(delayed.reasonCode);
          const read = vi.fn();
          expect(await recoverTaskIdentityFromReceipt({
            workspaceDir, hostKind: host, receipt: delayed.receipt,
            identity: { sessionId, submissionTurnId, toolCallId, targetTurnId: 'A' },
            authorization: { minimalMetadataGranted: true },
            sourceMaterialAuthorization: { isHostSourceMaterialAuthorized: () => ({ authorized: true }) },
            readTargetTurnEvidence: read,
          })).toMatchObject({ status: 'rejected', reasonCode: 'host_context_conflict' });
          expect(read).not.toHaveBeenCalled();
          expect(await restarted.getTask(result.taskId)).toEqual(persisted);
          expect(await pickDiagnosticianCandidate(restarted, 1, new Date().toISOString())).toBeNull();
        } finally {
          await restarted.close();
        }
      });
      expect(mismatch.result.sessionAssociation).toMatchObject({ status: 'unverified', detail: 'host_context_conflict' });
      expect(mismatch.data.painIngress.verifiedHostSession).toBeUndefined();
    });

    const nativeRefusalCases: { label: string; meta: Record<string, unknown>; witness?: unknown; reason: string; code: string }[] =
      host === 'codex' ? [
        { label: 'malformed turn metadata', meta: { threadId: sessionId, 'x-codex-turn-metadata': 'invalid' },
          reason: 'codex_turn_metadata_invalid', code: 'target_turn_identity_invalid' },
        { label: 'unusable native turn', meta: { threadId: sessionId, 'x-codex-turn-metadata': { turn_id: 'unknown' } },
          reason: 'codex_submission_turn_invalid', code: 'target_turn_identity_invalid' },
      ] : host === 'workbuddy' ? [
        { label: 'disagreeing native entries', meta: { baggage: `codebuddy.session_id=${sessionId},codebuddy.session_id=other` },
          reason: 'workbuddy_baggage_session_conflict', code: 'host_context_conflict' },
        { label: 'native and named sessions disagree', meta: { ...hostMeta, baggage: 'codebuddy.session_id=other' },
          reason: 'workbuddy_context_conflict', code: 'host_context_conflict' },
      ] : [
        { label: 'independent proof disagrees with scope', meta: hostMeta, witness: { ...proof, sessionId: 'other' },
          reason: 'behavior_target_scope_conflict', code: 'target_turn_identity_conflict' },
      ];

    it.each(nativeRefusalCases)('11 Ingress: $label stays distinct from ordinary absence after restart', async ({ meta, witness, reason, code }) => {
      const { result, data } = await replay(meta, {}, witness, async (workspaceDir, receipt) => {
        const restarted = new RuntimeStateManager({ workspaceDir });
        await restarted.initialize();
        try {
          expect(receipt.taskId).not.toBeNull();
          const before = await restarted.getTask(receipt.taskId!);
          expect(JSON.parse(before?.diagnosticJson ?? '{}')).toMatchObject({
            recovery: { state: 'ambiguous_receipt', reasonCode: code }, evidence: [], sessionIdHint: null,
          });
          const late = validatePainSubmitReceipt({
            ...receipt, sessionAssociation: { status: 'unverified', detail: host === 'codex'
              ? 'codex_host_metadata_missing' : 'host_session_claim_empty' },
          }, { workspaceDir });
          if (!late.ok) throw new Error(late.reasonCode);
          const read = vi.fn();
          expect(await recoverTaskIdentityFromReceipt({
            workspaceDir, hostKind: host, receipt: late.receipt, identity: { ...proof },
            authorization: { minimalMetadataGranted: true }, readTargetTurnEvidence: read,
            sourceMaterialAuthorization: { isHostSourceMaterialAuthorized: () => ({ authorized: true }) },
          })).toMatchObject({ status: 'rejected', reasonCode: code });
          expect(read).not.toHaveBeenCalled();
          expect(await restarted.getTask(receipt.taskId!)).toEqual(before);
        } finally {
          await restarted.close();
        }
      });
      expect(result.sessionAssociation).toEqual({ status: 'unverified', detail: 'host_context_invalid:' + reason });
      expect(data.painIngress.verifiedHostSession).toBeUndefined();
    });

    it('10 Consumer: rejection of the host link does not erase an independent Owner statement', async () => {
      const { data } = await replay(hostMeta, {
        hostSession: { sessionId: 'different' },
        anchorType: 'owner_expectation', anchorRef: 'The Owner explicitly requests independent review.',
      }, undefined, async (workspaceDir, result) => {
        const restarted = new RuntimeStateManager({ workspaceDir });
        await restarted.initialize();
        try {
          expect(await pickDiagnosticianCandidate(restarted, 1, new Date().toISOString())).toMatchObject({
            taskId: result.taskId,
          });
        } finally {
          await restarted.close();
        }
      });
      expect(data.anchor).toMatchObject({ type: 'owner_expectation', ref: 'The Owner explicitly requests independent review.' });
      expect(data.sessionIdHint).toBeNull();
      expect(data.evidence).toEqual([]);
    });

    it('P0-review: a client cannot authenticate its own action via tools/call metadata', async () => {
      const { result, data } = await replay({ ...hostMeta, 'pd.behavior-target.v1': proof });
      expect(data.evidence).toEqual([]);
      expect(result.sessionAssociation).not.toHaveProperty('targetTurnId');
      expect(data.recovery).not.toMatchObject({ state: 'ready_for_diagnosis' });
    });

    it('independent explicit host proof joins A; C remains the submitter', async () => {
      const { result, data } = await replay(hostMeta, {}, proof);
      expect(result.sessionAssociation).toEqual({ status: 'verified', sessionId, submissionTurnId, targetTurnId: 'A' });
      const key = host === 'workbuddy' ? `wb|${sessionId}|record-A` : `${host}|${sessionId}|A|user`;
      expect(data.evidence).toEqual([{ sourceRef: 'governance_observation:' + key, note: 'original-A' }]);
      expect(data.painIngress.verifiedHostSession.toolCallId).toBe(toolCallId);
    });

    it('competing B does not overwrite A or fall back to C', async () => {
      const { data } = await replay(hostMeta, { targetTurnId: 'B' }, proof);
      expect(data.painIngress.verifiedHostSession).toMatchObject({ sessionId, submissionTurnId });
      expect(data.painIngress.verifiedHostSession.targetTurnId).toBeUndefined();
      expect(data.evidence).toEqual([]);
      expect(data.recovery).toMatchObject({ state: 'waiting_for_receipt', reasonCode: 'target_turn_identity_conflict' });
    });

    it('a proof for another session never authorizes even an existing local target', async () => {
      const { result, data } = await replay(hostMeta, {}, { ...proof, sessionId: 'other' });
      expect(result.sessionAssociation).toMatchObject({ status: 'unverified', detail: 'host_context_invalid:behavior_target_scope_conflict' });
      expect(data.evidence).toEqual([]);
    });
  });

  it('the production assembly reports the exact per-request association verdict to the timeout wrapper', async () => {
    const workspaceDir = await b1Workspace({ minimalMetadata: true });
    try {
      const assembly = assembleSubmitCapability(workspaceDir, 'openclaw', {});
      if (!assembly.ok || assembly.call === undefined) throw new Error('submit capability unavailable');
      const observed: unknown[] = [];
      const painId = 'mcp_1700000000123_abcdef12';
      const result = await assembly.call({
        workspaceDir,
        painId,
        taskId: deriveSubmitTaskId(painId),
        submission: {
          reason: 'Anchor: owner asked for verification. Observed: verification was skipped. Deviation: the request was not followed.',
          anchorType: 'owner_expectation',
          anchorRef: 'Owner request in this conversation',
          painType: 'user_frustration',
        },
        observeSessionAssociation: (association) => {
          observed.push(association);
        },
      });
      expect(result.status, JSON.stringify(result.error)).toBe('submitted');
      expect(observed).toEqual([{ status: 'unverified', detail: 'host_session_claim_empty' }]);
    } finally {
      await rm(workspaceDir, { recursive: true, force: true });
    }
  });

  it('uses Codex request metadata and stores evidence only from the targeted turn in that session', async () => {
    const workspaceDir = await b1Workspace({ minimalMetadata: true });
    const state = new RuntimeStateManager({ workspaceDir });
    await state.initialize();
    try {
      await mkdir(join(workspaceDir, '.state'), { recursive: true });
      // PRI-1283 R2: target-turn evidence reads require granted consent.
      recordCodexConsent(workspaceDir);
      for (const { session, turn, text } of [
        { session: 'thread-a', turn: 'target', text: 'Exact preceding evidence' },
        { session: 'thread-a', turn: 'submit', text: 'Submitting the report' },
        { session: 'thread-b', turn: 'other', text: 'Unrelated session text' },
      ]) {
        const ingested = ingestGovernanceObservations({
          workspaceDir,
          observations: [{
            hostKind: 'codex',
            rolloutIdentity: session,
            rootSessionId: session,
            hostTurnId: turn,
            kind: 'user_turn',
            logicalObservationKey: `codex|${session}|${turn}|user`,
            visibleText: text,
            source: 'live_hook',
            completeness: 'complete',
            observedAt: new Date().toISOString(),
          }],
        });
        if (!ingested.ok) throw new Error(ingested.reason);
      }
      const assembly = assembleSubmitCapability(workspaceDir, 'codex', {}, codexWitness('thread-a', 'submit', 'target', 'other'));
      if (!assembly.ok || assembly.call === undefined) throw new Error('submit capability unavailable');
      const h = await makeSubmitHarness({ submit: assembly.call, workspaceDir });
      try {
        const args = {
          reason: 'The previous turn did not fulfill the request.',
          anchorType: 'owner_expectation',
          anchorRef: 'Owner request in the preceding turn',
          painType: 'user_frustration',
        };
        const result = parseReceipt(await h.client.callTool({
          name: SUBMIT_TOOL_NAME,
          arguments: { ...args, targetTurnId: 'target' },
          _meta: { threadId: 'thread-a', 'x-codex-turn-metadata': { turn_id: 'submit' } },
        }));
        expect(result.status, JSON.stringify(result.error)).toBe('submitted');
        expect(result.sessionAssociation).toEqual({
          status: 'verified', sessionId: 'thread-a', submissionTurnId: 'submit', targetTurnId: 'target',
        });
        if (result.taskId === null) throw new Error('submitted receipt is missing its task ID');
        const task = await state.getTask(result.taskId);
        const diagnostic = JSON.parse(task?.diagnosticJson ?? '{}');
        expect(diagnostic).toMatchObject({
          sessionIdHint: 'thread-a',
          evidence: [{ sourceRef: 'governance_observation:codex|thread-a|target|user', note: 'Exact preceding evidence' }],
        });
        expect(evaluateAdmission({
          recommendationKind: 'principle',
          provenance: 'agent_reported_owner_approved',
          confidence: 0.9,
          evidenceCount: 1,
          inputEvidenceCount: diagnostic.evidence.length,
        }).decision).toBe('admitted');

        // PRI-1274 (B1) contract change, explicit and Owner-visible: a
        // missing TARGET TURN TEXT no longer negates the trusted session —
        // the old `codex_target_evidence_unavailable` coupling is gone; the
        // task binds the session and simply carries no turn evidence.
        const decoupled = parseReceipt(await h.client.callTool({
          name: SUBMIT_TOOL_NAME,
          arguments: { ...args, targetTurnId: 'other' },
          _meta: { threadId: 'thread-a', 'x-codex-turn-metadata': { turn_id: 'submit' } },
        }));
        expect(decoupled.status, JSON.stringify(decoupled.error)).toBe('submitted');
        expect(decoupled.sessionAssociation).toEqual({
          status: 'verified', sessionId: 'thread-a', submissionTurnId: 'submit', targetTurnId: 'other',
        });
        if (decoupled.taskId === null) throw new Error('decoupled receipt is missing its task ID');
        const decoupledTask = await state.getTask(decoupled.taskId);
        expect(JSON.parse(decoupledTask?.diagnosticJson ?? '{}')).toMatchObject({
          sessionIdHint: 'thread-a',
          evidence: [],
        });

        // No request metadata at all → the legal unbound save with the
        // explicit cause (the receipt-fallback territory).
        const unbound = parseReceipt(await h.client.callTool({
          name: SUBMIT_TOOL_NAME, arguments: { ...args, targetTurnId: 'target' },
        }));
        expect(unbound.sessionAssociation).toEqual({ status: 'unverified', detail: 'codex_host_metadata_missing' });
        if (unbound.taskId === null) throw new Error('unbound receipt is missing its task ID');
        const unboundTask = await state.getTask(unbound.taskId);
        expect(JSON.parse(unboundTask?.diagnosticJson ?? '{}')).toMatchObject({ sessionIdHint: null, evidence: [] });
      } finally {
        await h.close();
      }
    } finally {
      await state.close();
      await rm(workspaceDir, { recursive: true, force: true });
    }
  });

  // ── PRI-1274 (B1): trusted _meta prebind — the T1 main-path contract ─────

  it('B1/T1: pre-binds the session at the initial write even with NO turn id and NO collected target text', async () => {
    const workspaceDir = await b1Workspace({ minimalMetadata: true });
    const state = new RuntimeStateManager({ workspaceDir });
    await state.initialize();
    try {
      await mkdir(join(workspaceDir, '.state'), { recursive: true });
      const assembly = assembleSubmitCapability(workspaceDir, 'codex', {});
      if (!assembly.ok || assembly.call === undefined) throw new Error('submit capability unavailable');
      const h = await makeSubmitHarness({ submit: assembly.call, workspaceDir });
      try {
        const result = parseReceipt(await h.client.callTool({
          name: SUBMIT_TOOL_NAME,
          arguments: {
            reason: 'Anchor: owner asked to verify before shipping. Observed: shipped unverified. Deviation: skipped verification.',
            anchorType: 'owner_expectation',
            anchorRef: 'Owner request earlier in this conversation',
            painType: 'user_frustration',
          },
          // threadId ONLY — the exact Codex _meta shape when turn metadata
          // is unavailable; the target text has never entered PD's trajectory.
          _meta: { threadId: 'thread-t1' },
        }));
        expect(result.status, JSON.stringify(result.error)).toBe('submitted');
        expect(result.sessionAssociation).toEqual({ status: 'verified', sessionId: 'thread-t1' });
        expect(result.warnings).not.toContain('host_session_unverified:codex_host_metadata_missing');
        if (result.taskId === null) throw new Error('receipt missing task id');
        const task = await state.getTask(result.taskId);
        const diagnostic = JSON.parse(task?.diagnosticJson ?? '{}');
        expect(diagnostic.sessionIdHint).toBe('thread-t1');
        expect(diagnostic.evidence).toEqual([]);
        const painIngress = diagnostic.painIngress as Record<string, unknown>;
        expect(painIngress.verifiedHostSession).toEqual({ status: 'verified', sessionId: 'thread-t1' });
        // The receipt identity is the business anchor — unchanged by binding.
        expect(task?.inputRef).toBe(result.painId);
      } finally {
        await h.close();
      }
    } finally {
      await state.close();
      await rm(workspaceDir, { recursive: true, force: true });
    }
  });

  it('B1/T3: authorization off keeps the trusted-meta submission legally unbound with blocked_by_consent', async () => {
    const workspaceDir = await b1Workspace({ minimalMetadata: false });
    const state = new RuntimeStateManager({ workspaceDir });
    await state.initialize();
    try {
      const assembly = assembleSubmitCapability(workspaceDir, 'codex', {});
      if (!assembly.ok || assembly.call === undefined) throw new Error('submit capability unavailable');
      const h = await makeSubmitHarness({ submit: assembly.call, workspaceDir });
      try {
        const result = parseReceipt(await h.client.callTool({
          name: SUBMIT_TOOL_NAME,
          arguments: {
            reason: 'Anchor: owner expectation. Observed: behavior. Deviation: mismatch.',
            anchorType: 'owner_expectation',
            anchorRef: 'Owner statement',
            painType: 'user_frustration',
          },
          _meta: { threadId: 'thread-consent-off' },
        }));
        expect(result.status, JSON.stringify(result.error)).toBe('submitted');
        expect(result.sessionAssociation).toEqual({ status: 'unverified', detail: 'blocked_by_consent' });
        expect(result.warnings).toContain('host_session_unverified:blocked_by_consent');
        if (result.taskId === null) throw new Error('receipt missing task id');
        const task = await state.getTask(result.taskId);
        expect(JSON.parse(task?.diagnosticJson ?? '{}').sessionIdHint).toBeNull();
      } finally {
        await h.close();
      }
    } finally {
      await state.close();
      await rm(workspaceDir, { recursive: true, force: true });
    }
  });

  it('B1/T3: a model-supplied hostSession conflicting with trusted _meta fails closed (no binding from either)', async () => {
    const workspaceDir = await b1Workspace({ minimalMetadata: true });
    const state = new RuntimeStateManager({ workspaceDir });
    await state.initialize();
    try {
      const assembly = assembleSubmitCapability(workspaceDir, 'codex', {});
      if (!assembly.ok || assembly.call === undefined) throw new Error('submit capability unavailable');
      const h = await makeSubmitHarness({ submit: assembly.call, workspaceDir });
      try {
        const result = parseReceipt(await h.client.callTool({
          name: SUBMIT_TOOL_NAME,
          arguments: {
            reason: 'Anchor: owner expectation. Observed: behavior. Deviation: mismatch.',
            anchorType: 'owner_expectation',
            anchorRef: 'Owner statement',
            painType: 'user_frustration',
            hostSession: { threadId: 'forged-by-model' },
          },
          _meta: { threadId: 'thread-trusted' },
        }));
        expect(result.status, JSON.stringify(result.error)).toBe('submitted');
        expect(result.sessionAssociation).toEqual({ status: 'unverified', detail: 'host_context_conflict' });
        expect(result.warnings).toContain('host_session_unverified:host_context_conflict');
        if (result.taskId === null) throw new Error('receipt missing task id');
        const task = await state.getTask(result.taskId);
        expect(JSON.parse(task?.diagnosticJson ?? '{}').sessionIdHint).toBeNull();
      } finally {
        await h.close();
      }
    } finally {
      await state.close();
      await rm(workspaceDir, { recursive: true, force: true });
    }
  });

  it('B1/T3: sentinel and malformed host metadata never degrade into a trusted identity', async () => {
    const workspaceDir = await b1Workspace({ minimalMetadata: true });
    const state = new RuntimeStateManager({ workspaceDir });
    await state.initialize();
    try {
      const assembly = assembleSubmitCapability(workspaceDir, 'codex', {});
      if (!assembly.ok || assembly.call === undefined) throw new Error('submit capability unavailable');
      const h = await makeSubmitHarness({ submit: assembly.call, workspaceDir });
      try {
        for (const [meta, detail] of [
          // P2 review round: a present-but-sentinel threadId carries its OWN
          // invalid code now — it never falls back to sessionId and never
          // reads as "no metadata".
          [{ threadId: 'cli' }, 'host_context_invalid:codex_thread_id_invalid'],
          [{ threadId: 'thread-s', 'x-codex-turn-metadata': 'garbage' }, 'host_context_invalid:codex_turn_metadata_invalid'],
        ] as const) {
          const result = parseReceipt(await h.client.callTool({
            name: SUBMIT_TOOL_NAME,
            arguments: {
              reason: 'Anchor: owner expectation. Observed: behavior. Deviation: mismatch.',
              anchorType: 'owner_expectation',
              anchorRef: 'Owner statement',
              painType: 'user_frustration',
            },
            _meta: meta,
          }));
          expect(result.status, JSON.stringify(result.error)).toBe('submitted');
          expect(result.sessionAssociation).toEqual({ status: 'unverified', detail });
          if (result.taskId === null) throw new Error('receipt missing task id');
          const task = await state.getTask(result.taskId);
          expect(JSON.parse(task?.diagnosticJson ?? '{}').sessionIdHint).toBeNull();
        }
      } finally {
        await h.close();
      }
    } finally {
      await state.close();
      await rm(workspaceDir, { recursive: true, force: true });
    }
  });

  it('B2: a model claim carrying ONLY sentinel/blank spellings gets its OWN unusable cause — never the recoverable missing-metadata cause', async () => {
    // Review round: `host_session_claim_empty` must mean exactly "no claim
    // supplied" (the WorkBuddy receipt-fallback territory). A claim the model
    // DID supply and this gate rejected (`cli` / `unknown` / blank) records a
    // REFUSAL, so it carries a distinct cause that stays outside the P1-2
    // recoverable whitelist — the PostToolUse event may not overturn it.
    const workspaceDir = await b1Workspace({ minimalMetadata: true });
    const state = new RuntimeStateManager({ workspaceDir });
    await state.initialize();
    try {
      const assembly = assembleSubmitCapability(workspaceDir, 'workbuddy', {});
      if (!assembly.ok || assembly.call === undefined) throw new Error('submit capability unavailable');
      const h = await makeSubmitHarness({ submit: assembly.call, workspaceDir });
      try {
        for (const hostSession of [{ sessionId: 'cli' }, { threadId: 'unknown' }, { sessionId: '   ' }]) {
          const result = parseReceipt(await h.client.callTool({
            name: SUBMIT_TOOL_NAME,
            arguments: {
              reason: 'Anchor: owner expectation. Observed: behavior. Deviation: mismatch.',
              anchorType: 'owner_expectation',
              anchorRef: 'Owner statement',
              painType: 'user_frustration',
              hostSession,
            },
          }));
          expect(result.status, JSON.stringify(result.error)).toBe('submitted');
          expect(result.sessionAssociation).toEqual({ status: 'unverified', detail: 'host_session_claim_unusable' });
          expect(result.warnings).toContain('host_session_unverified:host_session_claim_unusable');
          if (result.taskId === null) throw new Error('receipt missing task id');
          const task = await state.getTask(result.taskId);
          expect(JSON.parse(task?.diagnosticJson ?? '{}').sessionIdHint).toBeNull();
        }
      } finally {
        await h.close();
      }
    } finally {
      await state.close();
      await rm(workspaceDir, { recursive: true, force: true });
    }
  });

  it('B1: non-Codex hosts consume the namespaced pd.host-context.v1 _meta (unified consumer contract)', async () => {
    const workspaceDir = await b1Workspace({ minimalMetadata: true });
    const state = new RuntimeStateManager({ workspaceDir });
    await state.initialize();
    try {
      const assembly = assembleSubmitCapability(workspaceDir, 'workbuddy', {});
      if (!assembly.ok || assembly.call === undefined) throw new Error('submit capability unavailable');
      const h = await makeSubmitHarness({ submit: assembly.call, workspaceDir });
      try {
        const result = parseReceipt(await h.client.callTool({
          name: SUBMIT_TOOL_NAME,
          arguments: {
            reason: 'Anchor: owner expectation. Observed: behavior. Deviation: mismatch.',
            anchorType: 'owner_expectation',
            anchorRef: 'Owner statement',
            painType: 'user_frustration',
          },
          _meta: { 'pd.host-context.v1': { sessionId: 'wb-session-1', toolCallId: 'wb-call-9' } },
        }));
        expect(result.status, JSON.stringify(result.error)).toBe('submitted');
        expect(result.sessionAssociation).toEqual({ status: 'verified', sessionId: 'wb-session-1' });
        if (result.taskId === null) throw new Error('receipt missing task id');
        const task = await state.getTask(result.taskId);
        expect(JSON.parse(task?.diagnosticJson ?? '{}').sessionIdHint).toBe('wb-session-1');
      } finally {
        await h.close();
      }
    } finally {
      await state.close();
      await rm(workspaceDir, { recursive: true, force: true });
    }
  });

  it('keeps the LAST 12 turn texts when a turn exceeds the evidence cap', async () => {
    // Review finding: observations come back in capture order; slice(0,12)
    // kept the earliest messages and dropped the turn's final answer.
    const workspaceDir = await b1Workspace({ minimalMetadata: true });
    const state = new RuntimeStateManager({ workspaceDir });
    await state.initialize();
    try {
      await mkdir(join(workspaceDir, '.state'), { recursive: true });
      // PRI-1283 R2: target-turn evidence reads require granted consent.
      recordCodexConsent(workspaceDir);
      const ingested = ingestGovernanceObservations({
        workspaceDir,
        observations: Array.from({ length: 14 }, (_, i) => ({
          hostKind: 'codex',
          rolloutIdentity: 'thread-cap',
          rootSessionId: 'thread-cap',
          hostTurnId: 'big',
          kind: i % 2 === 0 ? 'user_turn' : 'assistant_turn',
          logicalObservationKey: `codex|thread-cap|big|${i}`,
          visibleText: `msg-${String(i + 1).padStart(2, '0')}`,
          source: 'live_hook',
          completeness: 'complete',
          observedAt: new Date().toISOString(),
        })),
      });
      if (!ingested.ok) throw new Error(ingested.reason);
      const assembly = assembleSubmitCapability(workspaceDir, 'codex', {}, codexWitness('thread-cap', 'big', 'big'));
      if (!assembly.ok || assembly.call === undefined) throw new Error('submit capability unavailable');
      const h = await makeSubmitHarness({ submit: assembly.call, workspaceDir });
      try {
        const result = parseReceipt(await h.client.callTool({
          name: SUBMIT_TOOL_NAME,
          arguments: {
            reason: 'Late messages were lost from the evidence snapshot.',
            anchorType: 'owner_expectation',
            anchorRef: 'final answer',
            painType: 'user_frustration',
          },
          _meta: { threadId: 'thread-cap', 'x-codex-turn-metadata': { turn_id: 'big' } },
        }));
        expect(result.status, JSON.stringify(result.error)).toBe('submitted');
        if (result.taskId === null) throw new Error('submitted receipt is missing its task ID');
        const task = await state.getTask(result.taskId);
        const evidence = (JSON.parse(task?.diagnosticJson ?? '{}').evidence ?? []) as { note: string }[];
        expect(evidence).toHaveLength(12);
        expect(evidence.map((e) => e.note)).not.toContain('msg-01');
        expect(evidence.map((e) => e.note)).not.toContain('msg-02');
        expect(evidence.at(-1)?.note).toBe('msg-14');
      } finally {
        await h.close();
      }
    } finally {
      await state.close();
      await rm(workspaceDir, { recursive: true, force: true });
    }
  });

  it('PRI-1260: accepts a well-formed hostSession claim and passes it through to the capability', async () => {
    const h = await makeSubmitHarness();
    const hostSession = { threadId: 'thread-abc', sessionId: 'sess-abc', itemId: 'item-9' };
    const result = await h.client.callTool({
      name: SUBMIT_TOOL_NAME,
      arguments: { ...VALID_INPUT, hostSession },
    });
    expect(result.isError).toBeFalsy();
    expect(h.calls).toHaveLength(1);
    expect(h.calls[0]?.submission).toEqual({ ...VALID_INPUT, hostSession });
    await h.close();
  });

  it('PRI-1260: rejects unknown fields INSIDE hostSession (strict block) without calling the capability', async () => {
    const h = await makeSubmitHarness();
    const result = await h.client.callTool({
      name: SUBMIT_TOOL_NAME,
      arguments: { ...VALID_INPUT, hostSession: { threadId: 't', ownerApproved: true } },
    });
    expect(result.isError).toBe(true);
    expect(h.calls).toHaveLength(0);
    await h.close();
  });

  it('PRI-1260: rejects an empty hostSession object (at least one identifier required)', async () => {
    const h = await makeSubmitHarness();
    const result = await h.client.callTool({
      name: SUBMIT_TOOL_NAME,
      arguments: { ...VALID_INPUT, hostSession: {} },
    });
    expect(result.isError).toBe(true);
    expect(h.calls).toHaveLength(0);
    await h.close();
  });
});

describe('identity + receipt passthrough (§5.4, T10/T11)', () => {
  it('generates the painId and derives taskId BEFORE the capability call', async () => {
    const h = await makeSubmitHarness();
    await h.client.callTool({ name: SUBMIT_TOOL_NAME, arguments: VALID_INPUT });
    expect(h.calls).toHaveLength(1);
    const [call] = h.calls;
    expect(call?.workspaceDir).toBe(WORKSPACE);
    expect(call?.painId).toMatch(/^mcp_\d+_[0-9a-f]{8}$/u);
    expect(call?.taskId).toBe(deriveSubmitTaskId(call?.painId ?? ''));
    expect(call?.submission).toEqual(VALID_INPUT);
    await h.close();
  });

  it('passes a submitted receipt through verbatim without isError', async () => {
    const h = await makeSubmitHarness();
    const result = await h.client.callTool({ name: SUBMIT_TOOL_NAME, arguments: VALID_INPUT });
    expect(result.isError).toBeFalsy();
    const parsed = parseReceipt(result);
    expect(parsed.status).toBe('submitted');
    expect(parsed.provenance).toBe('agent_reported_owner_approved');
    expect(parsed.diagnosis).toEqual({ status: 'pending' });
    expect(parsed).not.toHaveProperty('mode');
    await h.close();
  });

  it('passes a refused receipt through without isError (structured reason preserved)', async () => {
    const h = await makeSubmitHarness({
      submit: async (input) =>
        receipt({
          status: 'refused',
          painId: input.painId,
          taskId: input.taskId,
          diagnosis: null,
          error: { code: 'anchor_not_found', message: 'principle not found in the ledger' },
          nextAction: 'Do not submit; clarify with the Owner.',
        }),
    });
    const result = await h.client.callTool({ name: SUBMIT_TOOL_NAME, arguments: VALID_INPUT });
    expect(result.isError).toBeFalsy();
    const parsed = parseReceipt(result);
    expect(parsed.status).toBe('refused');
    expect(parsed.error?.code).toBe('anchor_not_found');
    expect(parsed.painId).toMatch(/^mcp_/u);
    await h.close();
  });

  it('maps a failed receipt to isError:true with the structured reason', async () => {
    const h = await makeSubmitHarness({
      submit: async (input) =>
        receipt({
          status: 'failed',
          painId: input.painId,
          taskId: input.taskId,
          diagnosis: null,
          error: { code: 'config_missing', message: 'no runtime profile' },
        }),
    });
    const result = await h.client.callTool({ name: SUBMIT_TOOL_NAME, arguments: VALID_INPUT });
    expect(result.isError).toBe(true);
    expect(parseReceipt(result).error?.code).toBe('config_missing');
    await h.close();
  });
});

describe('timeout reconciliation (§5.7, T14/T14a/T14b)', () => {
  it('a write that outlives the deadline but is found by read-back is reported as submitted', async () => {
    const rechecks: SubmitHarness['rechecks'] = [];
    const submitted: SubmitHarness['calls'] = [];
    const h = await makeSubmitHarness({
      deadlineMs: 30,
      submit: (input) => {
        submitted.push(input);
        input.observeSessionAssociation?.({ status: 'unverified', detail: 'host_session_claim_empty' });
        return new Promise<PainSubmitReceipt>(() => undefined);
      },
      recheck: async (input) => {
        rechecks.push(input);
        return 'found';
      },
    });
    const result = await h.client.callTool({ name: SUBMIT_TOOL_NAME, arguments: VALID_INPUT });
    expect(result.isError).toBeFalsy();
    const parsed = parseReceipt(result);
    expect(parsed.status).toBe('submitted');
    expect(parsed.warnings.join(' ')).toContain('reconciled_after_timeout');
    expect(parsed.sessionAssociation).toEqual({ status: 'unverified', detail: 'host_session_claim_empty' });
    // Same identity on both sides — the reconciliation could not have guessed.
    expect(rechecks).toHaveLength(1);
    expect(rechecks[0]?.painId).toBe(submitted[0]?.painId);
    expect(rechecks[0]?.taskId).toBe(submitted[0]?.taskId);
    await h.close();
  });

  it('a timed-out write with no visible row is submit_unconfirmed — never "not created"', async () => {
    const h = await makeSubmitHarness({
      deadlineMs: 30,
      submit: (input) => {
        input.observeSessionAssociation?.({ status: 'unverified', detail: 'host_session_claim_empty' });
        return new Promise<PainSubmitReceipt>(() => undefined);
      },
      recheck: async () => 'not_found',
    });
    const result = await h.client.callTool({ name: SUBMIT_TOOL_NAME, arguments: VALID_INPUT });
    expect(result.isError).toBeFalsy();
    const parsed = parseReceipt(result);
    expect(parsed.status).toBe('submit_unconfirmed');
    expect(parsed.sessionAssociation).toEqual({ status: 'unverified', detail: 'host_session_claim_empty' });
    expect(parsed.painId).toMatch(/^mcp_/u);
    expect(parsed.taskId).toMatch(/^diagnosis_/u);
    expect(parsed.nextAction).toContain('pd task show');
    const text = textOf(result);
    expect(text).not.toContain('was not created');
    expect(text).not.toContain('no task was created');
    await h.close();
  });

  it('an unreadable read-back is still unknown, not a failure', async () => {
    const h = await makeSubmitHarness({
      deadlineMs: 30,
      submit: () => new Promise<PainSubmitReceipt>(() => undefined),
      recheck: async () => 'unreadable',
    });
    const result = await h.client.callTool({ name: SUBMIT_TOOL_NAME, arguments: VALID_INPUT });
    expect(result.isError).toBeFalsy();
    expect(parseReceipt(result).status).toBe('submit_unconfirmed');
    await h.close();
  });

  it('the read-back itself is bounded (never blocks the tool call)', async () => {
    const h = await makeSubmitHarness({
      deadlineMs: 20,
      submit: () => new Promise<PainSubmitReceipt>(() => undefined),
      recheck: () => new Promise<never>(() => undefined),
    });
    const startedAt = Date.now();
    const result = await h.client.callTool({ name: SUBMIT_TOOL_NAME, arguments: VALID_INPUT });
    const elapsed = Date.now() - startedAt;
    expect(parseReceipt(result).status).toBe('submit_unconfirmed');
    expect(elapsed).toBeLessThan(SUBMIT_RECHECK_DEADLINE_MS + 1500);
    await h.close();
  }, 10000);

  it('never resubmits after a timeout (T41 ⑩)', async () => {
    let submitCalls = 0;
    let recheckCalls = 0;
    const h = await makeSubmitHarness({
      deadlineMs: 30,
      submit: () => {
        submitCalls += 1;
        return new Promise<PainSubmitReceipt>(() => undefined);
      },
      recheck: async () => {
        recheckCalls += 1;
        return 'not_found';
      },
    });
    await h.client.callTool({ name: SUBMIT_TOOL_NAME, arguments: VALID_INPUT });
    expect(submitCalls).toBe(1);
    expect(recheckCalls).toBe(1);
    await h.close();
  });

  it('keeps the unconfirmed identity usable for a later reconciliation (T41 ⑧)', async () => {
    let written = false;
    const recheck: SubmitRecheckCall = async (input) => {
      expect(input.workspaceDir).toBe(WORKSPACE);
      return written ? 'found' : 'not_found';
    };
    const h = await makeSubmitHarness({
      deadlineMs: 30,
      submit: (input) => new Promise<PainSubmitReceipt>((resolve) => {
        // The underlying write finishes AFTER the deadline: the receipt must
        // still be unconfirmed, and the task then becomes visible.
        setTimeout(() => {
          written = true;
          resolve(receipt({ painId: input.painId, taskId: input.taskId }));
        }, 200);
      }),
      recheck,
    });
    const result = await h.client.callTool({ name: SUBMIT_TOOL_NAME, arguments: VALID_INPUT });
    const parsed = parseReceipt(result);
    expect(parsed.status).toBe('submit_unconfirmed');
    const { painId, taskId } = parsed;
    if (painId === null || taskId === null) throw new Error('an unconfirmed receipt must still carry its identity');

    await new Promise((resolve) => setTimeout(resolve, 250));
    // The exact ids the receipt carried now resolve: the write was late, not lost.
    expect(await recheck({ workspaceDir: WORKSPACE, painId, taskId })).toBe('found');
    await h.close();
  });

  it('gives concurrent submissions distinct identities (T41 ⑨, T15/T16)', async () => {
    const seen: string[] = [];
    const h = await makeSubmitHarness({
      submit: (input) =>
        new Promise<PainSubmitReceipt>((resolve) => {
          seen.push(input.painId);
          setTimeout(() => resolve(receipt({ painId: input.painId, taskId: input.taskId })), 20);
        }),
    });
    const [a, b] = await Promise.all([
      h.client.callTool({ name: SUBMIT_TOOL_NAME, arguments: VALID_INPUT }),
      h.client.callTool({ name: SUBMIT_TOOL_NAME, arguments: VALID_INPUT }),
    ]);
    expect(parseReceipt(a).status).toBe('submitted');
    expect(parseReceipt(b).status).toBe('submitted');
    expect(new Set(seen).size).toBe(2);
    expect(parseReceipt(a).painId).not.toBe(parseReceipt(b).painId);
    await h.close();
  });

  it('an unexpected throw after identity assignment is unknown, never failed', async () => {
    const h = await makeSubmitHarness({
      submit: async () => {
        throw new Error('database is locked at C:\\secret\\state.db');
      },
    });
    const result = await h.client.callTool({ name: SUBMIT_TOOL_NAME, arguments: VALID_INPUT });
    expect(result.isError).toBeFalsy();
    const parsed = parseReceipt(result);
    expect(parsed.status).toBe('submit_unconfirmed');
    const text = textOf(result);
    expect(text).not.toContain('C:\\secret');
    await h.close();
  });
});

describe('createMcpPainId (§5.4.1)', () => {
  it('formats mcp_<epoch_ms>_<8-hex> from its own inputs only', () => {
    expect(createMcpPainId(1700000000000, () => 'deadbeef')).toBe('mcp_1700000000000_deadbeef');
  });

  it('uses 4 random bytes (8 hex chars) by default', () => {
    expect(createMcpPainId()).toMatch(/^mcp_\d+_[0-9a-f]{8}$/u);
  });
});

describe('transport budget degradation (§5.4.3, T14b)', () => {
  it('keeps the full receipt when it fits', () => {
    const { result, degraded } = assembleSubmitResult(receipt(), 4096);
    expect(degraded).toBe('none');
    expect(result.isError).toBeFalsy();
    expect(JSON.parse(textOf(result)).status).toBe('submitted');
  });

  it('falls back to the minimal receipt before losing status/taskId', () => {
    const longWarnings = Array.from({ length: 60 }, () => 'w'.repeat(80));
    const big = receipt({ warnings: longWarnings });
    const { result, degraded } = assembleSubmitResult(big, 300);
    expect(degraded).toBe('minimal');
    const parsed = JSON.parse(textOf(result)) as Record<string, unknown>;
    expect(parsed.status).toBe('submitted');
    expect(parsed.taskId).toBe(big.taskId);
    expect(parsed.workspaceDir).toBe(WORKSPACE);
    expect(parsed).not.toHaveProperty('warnings');
    expect(result.isError).toBeFalsy();
  });

  it('keeps a written + taskId statement even when even the minimal receipt is too large', () => {
    const big = receipt({ workspaceDir: `C:\\${'x'.repeat(500)}` });
    // Minimal JSON carries the huge workspaceDir (>300 B); the short statement
    // (status + taskId) still fits, so the caller is not told isError.
    const { result, degraded } = assembleSubmitResult(big, 300);
    expect(degraded).toBe('untransportable');
    expect(result.isError).toBeFalsy();
    expect(textOf(result)).toContain(big.taskId ?? '');
  });

  it('is explicit (and isError) only when nothing can be expressed', () => {
    const big = receipt({ workspaceDir: `C:\\${'x'.repeat(5000)}` });
    const { result, degraded } = assembleSubmitResult(big, 10);
    expect(degraded).toBe('untransportable');
    expect(result.isError).toBe(true);
    const parsed = JSON.parse(textOf(result)) as { status: string; error?: { code?: string } };
    expect(parsed.status).toBe('unavailable');
    expect(parsed.error?.code).toBe('response_budget_exceeded');
  });
});

// ── PRI-1274 review round 2 (directive K3): structured target-turn evidence degradation ──

describe('target-turn evidence read classification (K)', () => {
  async function kWorkspace(flags: { readonly minimalMetadata: boolean }, withObservation: boolean, corruptDb = false): Promise<string> {
    const workspaceDir = await mkdtemp(join(tmpdir(), 'pd-k3-'));
    const config = getDefaultPdConfig();
    // Unconditional assignment: the flag now defaults to enabled, so a
    // conditional `if (true) ... = true` would make a future
    // `minimalMetadata: false` case silently test the wrong configuration.
    config.features.host_identity_minimal_metadata.enabled = flags.minimalMetadata;
    await mkdir(join(workspaceDir, '.pd'), { recursive: true });
    await writeFile(join(workspaceDir, '.pd', 'config.yaml'), JSON.stringify(config));
    await mkdir(join(workspaceDir, '.state'), { recursive: true });
    await bootstrapTestWorkspaceDatabases(workspaceDir);
    recordCodexConsent(workspaceDir);
    if (corruptDb) {
      // Not a database: the store open fails — the read_failed classification.
      await writeFile(join(workspaceDir, '.state', 'trajectory.db'), 'definitely not sqlite');
      return workspaceDir;
    }
    if (withObservation) {
      const ingested = ingestGovernanceObservations({
        workspaceDir,
        observations: [{
          hostKind: 'codex',
          rolloutIdentity: 'thread-k',
          rootSessionId: 'thread-k',
          hostTurnId: 'turn-target',
          kind: 'user_turn',
          logicalObservationKey: 'codex|thread-k|turn-target|user',
          visibleText: 'The exact target turn text',
          source: 'live_hook',
          completeness: 'complete',
          observedAt: new Date().toISOString(),
        }],
      });
      if (!ingested.ok) throw new Error(ingested.reason);
    }
    return workspaceDir;
  }

  const K_ARGS = {
    reason: 'The target turn was never fulfilled.',
    anchorType: 'owner_expectation',
    anchorRef: 'Owner request in the preceding turn',
    painType: 'user_frustration',
  };

  it('available: an existing target turn feeds evidence into the verified submission', async () => {
    const workspaceDir = await kWorkspace({ minimalMetadata: true }, true);
    const state = new RuntimeStateManager({ workspaceDir });
    await state.initialize();
    try {
      const assembly = assembleSubmitCapability(workspaceDir, 'codex', {}, codexWitness('thread-k', 'turn-submit', 'turn-target'));
      if (!assembly.ok || assembly.call === undefined) throw new Error('capability unavailable');
      const h = await makeSubmitHarness({ submit: assembly.call, workspaceDir });
      try {
        const result = parseReceipt(await h.client.callTool({
          name: SUBMIT_TOOL_NAME,
          arguments: { ...K_ARGS, targetTurnId: 'turn-target' },
          _meta: { threadId: 'thread-k', 'x-codex-turn-metadata': { turn_id: 'turn-submit' } },
        }));
        expect(result.status, JSON.stringify(result.error)).toBe('submitted');
        expect(result.sessionAssociation).toMatchObject({ status: 'verified', targetTurnId: 'turn-target' });
        if (result.taskId === null) throw new Error('missing task id');
        const task = await state.getTask(result.taskId);
        const diagnostic = JSON.parse(task?.diagnosticJson ?? '{}');
        expect(diagnostic.evidence).toEqual([
          { sourceRef: 'governance_observation:codex|thread-k|turn-target|user', note: 'The exact target turn text' },
        ]);
      } finally {
        await h.close();
      }
    } finally {
      await state.close();
      await rm(workspaceDir, { recursive: true, force: true });
    }
  });

  it('not_found: a missing target turn keeps the submission legal with EMPTY evidence (no fabrication, no session loss)', async () => {
    const workspaceDir = await kWorkspace({ minimalMetadata: true }, false);
    const state = new RuntimeStateManager({ workspaceDir });
    await state.initialize();
    try {
      const assembly = assembleSubmitCapability(workspaceDir, 'codex', {}, codexWitness('thread-k', 'turn-submit', 'turn-nowhere'));
      if (!assembly.ok || assembly.call === undefined) throw new Error('capability unavailable');
      const h = await makeSubmitHarness({ submit: assembly.call, workspaceDir });
      try {
        const result = parseReceipt(await h.client.callTool({
          name: SUBMIT_TOOL_NAME,
          arguments: { ...K_ARGS, targetTurnId: 'turn-nowhere' },
          _meta: { threadId: 'thread-k', 'x-codex-turn-metadata': { turn_id: 'turn-submit' } },
        }));
        expect(result.status, JSON.stringify(result.error)).toBe('submitted');
        // Session binding survives; evidence is honestly EMPTY.
        expect(result.sessionAssociation).toMatchObject({ status: 'verified', sessionId: 'thread-k', targetTurnId: 'turn-nowhere' });
        if (result.taskId === null) throw new Error('missing task id');
        const task = await state.getTask(result.taskId);
        const diagnostic = JSON.parse(task?.diagnosticJson ?? '{}');
        expect(diagnostic.sessionIdHint).toBe('thread-k');
        expect(diagnostic.evidence).toEqual([]);
        // The waiting semantics own completion — no fabricated evidence.
        expect(diagnostic.painIngress.evidenceClass.status).toBe('unavailable');
      } finally {
        await h.close();
      }
    } finally {
      await state.close();
      await rm(workspaceDir, { recursive: true, force: true });
    }
  });

  it('read_failed: a broken store degrades the ENRICHMENT only — submission still succeeds, degradation observable', async () => {
    const workspaceDir = await kWorkspace({ minimalMetadata: true }, false, true);
    const state = new RuntimeStateManager({ workspaceDir });
    await state.initialize();
    try {
      const errors: string[] = [];
      const originalError = console.error;
      console.error = (...args: unknown[]) => {
        errors.push(args.map((a) => (typeof a === 'string' ? a : String(a))).join(' '));
      };
      let assembly;
      try {
        assembly = assembleSubmitCapability(workspaceDir, 'codex', {}, codexWitness('thread-k', 'turn-submit', 'turn-target'));
      } finally {
        console.error = originalError;
      }
      if (!assembly.ok || assembly.call === undefined) throw new Error('capability unavailable');
      const h = await makeSubmitHarness({ submit: assembly.call, workspaceDir });
      try {
        console.error = (...args: unknown[]) => {
          errors.push(args.map((a) => (typeof a === 'string' ? a : String(a))).join(' '));
        };
        let result: PainSubmitReceipt;
        try {
          result = parseReceipt(await h.client.callTool({
            name: SUBMIT_TOOL_NAME,
            arguments: { ...K_ARGS, targetTurnId: 'turn-target' },
            _meta: { threadId: 'thread-k', 'x-codex-turn-metadata': { turn_id: 'turn-submit' } },
          }));
        } finally {
          console.error = originalError;
        }
        // K2: the ORIGINAL pain/task submission is never aborted by the
        // optional read; the session binding and the task survive intact.
        expect(result.status, JSON.stringify(result.error)).toBe('submitted');
        expect(result.sessionAssociation).toMatchObject({ status: 'verified', sessionId: 'thread-k' });
        if (result.taskId === null) throw new Error('missing task id');
        const task = await state.getTask(result.taskId);
        expect(task).not.toBeNull();
        const diagnostic = JSON.parse(task?.diagnosticJson ?? '{}');
        expect(diagnostic.evidence).toEqual([]);
        // K1: the degraded read is OBSERVABLE (structured stderr note), never
        // a silent empty success.
        expect(errors.some((line) => line.includes('target-turn evidence read degraded') && line.includes('read_failed'))).toBe(true);
      } finally {
        console.error = originalError;
        await h.close();
      }
    } finally {
      await state.close();
      // A failed SQLite open on the corrupt db can hold the file briefly on
      // Windows — retry the temp cleanup (the dir is disposable either way).
      await rm(workspaceDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }).catch(() => undefined);
    }
  }, 60_000);
  it('consent_missing: preserves minimal identity but blocks target evidence reads and diagnosis', async () => {
    const workspaceDir = await kWorkspace({ minimalMetadata: true }, true);
    await rm(join(workspaceDir, '.state', 'conversation-ingestion-consent.json'), { force: true });
    const state = new RuntimeStateManager({ workspaceDir });
    await state.initialize();
    try {
      const assembly = assembleSubmitCapability(workspaceDir, 'codex', {}, codexWitness('thread-k', 'turn-submit', 'turn-target'));
      if (!assembly.ok || assembly.call === undefined) throw new Error('capability unavailable');
      const h = await makeSubmitHarness({ submit: assembly.call, workspaceDir });
      const errors: string[] = [];
      const originalError = console.error;
      try {
        console.error = (...args: unknown[]) => {
          errors.push(args.map((a) => (typeof a === 'string' ? a : String(a))).join(' '));
        };
        const result = parseReceipt(await h.client.callTool({
          name: SUBMIT_TOOL_NAME,
          arguments: {
            reason: 'The target turn exists but no source-material consent record exists.',
            anchorType: 'agent_instruction',
            anchorRef: 'AGENTS.md#safety',
            painType: 'user_frustration',
            targetTurnId: 'turn-target',
          },
          _meta: { threadId: 'thread-k', 'x-codex-turn-metadata': { turn_id: 'turn-submit' } },
        }));
        expect(result.status, JSON.stringify(result.error)).toBe('submitted');
        expect(result.sessionAssociation).toMatchObject({
          status: 'verified',
          sessionId: 'thread-k',
          targetTurnId: 'turn-target',
        });
        expect(result.warnings, JSON.stringify(result)).toContain('target_evidence_blocked:consent_missing');
        expect(result.warnings.some((warning) => warning.startsWith('target_evidence_pending'))).toBe(false);
        expect(result.nextAction).toContain('newly authorized target turn');
        expect(errors.some((line) => line.includes('target-turn evidence read blocked') && line.includes('consent_missing'))).toBe(true);
        if (result.taskId === null) throw new Error('missing task id');
        const task = await state.getTask(result.taskId);
        const diagnostic = JSON.parse(task?.diagnosticJson ?? '{}');
        expect(diagnostic.evidence).toEqual([]);
        expect(diagnostic.recovery).toMatchObject({
          state: 'blocked_by_source_material_consent',
          reasonCode: 'target_turn_source_material_consent_missing',
        });
        expect(task?.diagnosticJson).not.toContain('The exact target turn text');
      } finally {
        console.error = originalError;
        await h.close();
      }
    } finally {
      await state.close();
      await rm(workspaceDir, { recursive: true, force: true });
    }
  });

  it('consent_revoked: preserves authorized session identity but blocks diagnosis instead of waiting for redacted target text', async () => {
    const workspaceDir = await kWorkspace({ minimalMetadata: true }, true);
    recordCodexConsent(workspaceDir, 'revoked');
    const state = new RuntimeStateManager({ workspaceDir });
    await state.initialize();
    try {
      const assembly = assembleSubmitCapability(workspaceDir, 'codex', {}, codexWitness('thread-k', 'turn-submit', 'turn-target'));
      if (!assembly.ok || assembly.call === undefined) throw new Error('capability unavailable');
      const h = await makeSubmitHarness({ submit: assembly.call, workspaceDir });
      const errors: string[] = [];
      const originalError = console.error;
      try {
        console.error = (...args: unknown[]) => {
          errors.push(args.map((a) => (typeof a === 'string' ? a : String(a))).join(' '));
        };
        const result = parseReceipt(await h.client.callTool({
          name: SUBMIT_TOOL_NAME,
          arguments: {
            reason: 'The named target turn cannot be used after source revocation.',
            anchorType: 'agent_instruction',
            anchorRef: 'AGENTS.md#safety',
            painType: 'user_frustration',
            targetTurnId: 'turn-target',
          },
          _meta: { threadId: 'thread-k', 'x-codex-turn-metadata': { turn_id: 'turn-submit' } },
        }));
        expect(result.status, JSON.stringify(result.error)).toBe('submitted');
        expect(result.sessionAssociation).toMatchObject({
          status: 'verified',
          sessionId: 'thread-k',
          targetTurnId: 'turn-target',
        });
        expect(result.warnings, JSON.stringify(result)).toContain('target_evidence_blocked:consent_revoked');
        expect(result.warnings.some((warning) => warning.startsWith('target_evidence_pending'))).toBe(false);
        expect(result.nextAction).toContain('newly authorized target turn');
        expect(errors.some((line) => line.includes('target-turn evidence read blocked') && line.includes('consent_revoked'))).toBe(true);
        if (result.taskId === null) throw new Error('missing task id');
        const task = await state.getTask(result.taskId);
        const diagnostic = JSON.parse(task?.diagnosticJson ?? '{}');
        expect(diagnostic.sessionIdHint).toBe('thread-k');
        expect(diagnostic.painIngress.verifiedHostSession).toMatchObject({
          status: 'verified',
          sessionId: 'thread-k',
          targetTurnId: 'turn-target',
        });
        expect(diagnostic.evidence).toEqual([]);
        expect(diagnostic.recovery).toMatchObject({
          state: 'blocked_by_source_material_consent',
          reasonCode: 'target_turn_source_material_consent_revoked',
        });
        expect(task?.diagnosticJson).not.toContain('The exact target turn text');
      } finally {
        console.error = originalError;
        await h.close();
      }
    } finally {
      await state.close();
      await rm(workspaceDir, { recursive: true, force: true });
    }
  });

});
