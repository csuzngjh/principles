import { fromJsonSchema, type McpServer, type StandardSchemaWithJSON } from '@modelcontextprotocol/server';
import { z } from 'zod';
import { runWithDeadline, type AdmissionLimiter } from './deadline.js';
import { withinBudget } from './budget.js';
import type { PdMcpHost } from './workspace.js';

export const DECISION_TOOL_NAME = 'pd_register_decision';

const act = z.enum(['clarify', 'investigate', 'weigh', 'anticipate', 'diagnose', 'scope', 'verify', 'escalate']);
const short = z.string().min(1).max(500);
const receipt = z.discriminatedUnion('status', [
  z.strictObject({
    status: z.literal('registered'), revision: z.number().int().positive(), replayed: z.boolean(),
    recordedActs: z.array(act).min(1).max(8),
    coverage: z.strictObject({
      preset: z.enum(['plan', 'decide', 'diagnose', 'accept', 'consult']),
      covered: z.array(act).max(8), missing: z.array(act).max(8), basis: z.literal('this_revision'),
    }).nullable(),
    obligation: z.enum(['none_observed', 'outstanding', 'satisfied_for_target', 'unknown']),
    check: z.enum(['conflict_observed', 'no_conflict_observed', 'insufficient_evidence', 'not_applicable']),
    nextAction: short,
    warnings: z.array(short).max(8).optional(),
  }),
  z.strictObject({
    status: z.literal('pending_host_confirmation'),
    protocol: z.literal('pd.decision-pending.v1'),
    inputDigest: z.string().regex(/^[a-f0-9]{64}$/),
    expiresAt: z.string().min(1).max(64),
    nextAction: short,
  }),
  z.strictObject({
    status: z.enum(['refused', 'unavailable', 'needs_input', 'unconfirmed']),
    reason: z.string().regex(/^[a-z_]{1,80}$/), nextAction: short,
    lookupRef: z.string().regex(/^[a-f0-9]{8,64}$/).optional(),
    issues: z.array(z.strictObject({ path: short, code: short, hint: short })).max(16).optional(),
    questions: z.array(z.strictObject({ act, id: short, text: short })).max(64).optional(),
  }),
]);

export interface DecisionCapability {
  readonly host: PdMcpHost;
  readonly schema: Parameters<typeof fromJsonSchema>[0];
  /** The bound application capability revalidates raw input and current authority. */
  submit(input: unknown, meta: unknown, signal: AbortSignal): Promise<unknown>;
}

function result(value: z.infer<typeof receipt>) {
  const text = JSON.stringify(value);
  return {
    content: [{ type: 'text' as const, text }],
    structuredContent: value,
    isError: value.status !== 'registered' && value.status !== 'pending_host_confirmation',
  };
}

export interface RegisterDecisionToolOptions {
  readonly capability: DecisionCapability;
  readonly host: PdMcpHost;
  readonly admissions: AdmissionLimiter;
  readonly stopping: () => boolean;
  readonly deadlineMs: number;
}

export function registerDecisionTool(server: McpServer, options: RegisterDecisionToolOptions): void {
  const { capability, host, admissions, stopping, deadlineMs } = options;
  if (capability.host !== host) throw new Error('decision_binding_mismatch');
  server.registerTool<StandardSchemaWithJSON, StandardSchemaWithJSON | undefined>(DECISION_TOOL_NAME, {
    description: '在下一步受取舍、范围或验证要求影响时，登记选择与依据。简单任务直接做。提供目标和完成条件，或已经完成的动作。登记不授予执行权限。 Record a consequential choice before acting. Skip routine tasks. Never include secrets or private reasoning.',
    inputSchema: fromJsonSchema(capability.schema),
    annotations: { readOnlyHint: false, destructiveHint: false },
  }, async (input: unknown, ctx) => {
    if (stopping() || !admissions.tryAcquire()) {
      return result({ status: 'unavailable', reason: 'server_busy', nextAction: 'Continue only independently permitted work.' });
    }
    const controller = new AbortController();
    const unknownResult = result({ status: 'unconfirmed', reason: 'commit_unknown',
      nextAction: 'Check the original receipt. Do not automatically resubmit.' });
    try {
      const outcome = await runWithDeadline(async () => {
        try {
          return await capability.submit(input, ctx.mcpReq._meta, controller.signal);
        } finally {
          admissions.release();
        }
      }, deadlineMs);
      if (!outcome.ok) {
        controller.abort();
        return unknownResult;
      }
      const parsed = receipt.safeParse(outcome.value);
      if (!parsed.success || !withinBudget(JSON.stringify(parsed.data))) return unknownResult;
      return result(parsed.data);
    } catch {
      return unknownResult;
    }
  });
}
