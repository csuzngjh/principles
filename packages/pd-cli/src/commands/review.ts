/**
 * pd review — Lightweight interactive terminal review for pending Owner approvals.
 *
 * Lets Owners inspect, approve, or reject pending principle/rule approvals
 * directly from the terminal without switching to a browser, while preserving
 * the exact same Owner-sovereignty approval + activation pipeline as
 * `pd runtime activation approve` and pd-console.
 */
import * as path from 'node:path';
import { createInterface } from 'node:readline/promises';
import type { Command } from 'commander';
import {
  RuntimeStateManager,
  SqliteApprovalQueueStore,
  SqlitePIArtifactStore,
  ApprovalQueue,
  type ApprovalRecord,
  type InternalizationChannel,
  type PIArtifactRecord,
} from '@principles/core/runtime';
import { resolveWorkspaceDir } from '../resolve-workspace.js';
import { handleActivationApprove } from './runtime-activation.js';

const ALLOWED_CHANNELS: readonly InternalizationChannel[] = [
  'prompt',
  'code_tool_hook',
  'skill',
  'defer_archive',
] as const;

export interface ReviewOptions {
  workspace?: string;
  list?: boolean;
  channel?: string;
  decidedBy?: string;
  json?: boolean;
}

export interface ReviewIO {
  readonly isTTY: boolean;
  ask(question: string): Promise<string>;
  write(line: string): void;
  writeError(line: string): void;
  close(): void;
}

export interface LoadedPendingReview {
  items: ApprovalRecord[];
  getArtifact: (artifactId: string) => Promise<PIArtifactRecord | null>;
  reject: (approvalId: string, decidedBy: string, reason: string) => Promise<{ ok: boolean; error?: string }>;
  close: () => Promise<void>;
}

export interface ReviewDeps {
  io?: ReviewIO;
  approveApproval?: (input: {
    approvalId: string;
    workspaceDir: string;
    decidedBy: string;
  }) => Promise<{ ok: boolean; error?: string }>;
  loadPending?: (input: {
    workspaceDir: string;
    channel?: InternalizationChannel;
  }) => Promise<LoadedPendingReview>;
}

export interface ReviewSessionSummary {
  workspaceDir: string;
  totalPending: number;
  approved: number;
  rejected: number;
  skipped: number;
  failed: number;
  remaining: number;
  mode: 'json' | 'list' | 'interactive';
}

function createReadlineReviewIO(): ReviewIO {
  const isTTY = Boolean(process.stdin.isTTY && process.stdout.isTTY);
  let rl: ReturnType<typeof createInterface> | null = null;

  return {
    isTTY,
    async ask(question: string): Promise<string> {
      if (!rl) {
        rl = createInterface({ input: process.stdin, output: process.stdout });
      }
      try {
        return await rl.question(question);
      } catch {
        return 'q';
      }
    },
    write(line: string): void {
      console.log(line);
    },
    writeError(line: string): void {
      console.error(line);
    },
    close(): void {
      if (rl) {
        rl.close();
        rl = null;
      }
    },
  };
}

function isAllowedChannel(value: string): value is InternalizationChannel {
  return (ALLOWED_CHANNELS as readonly string[]).includes(value);
}

function formatChannelLabel(channel: InternalizationChannel): string {
  switch (channel) {
    case 'prompt':
      return 'prompt (rule guidance)';
    case 'code_tool_hook':
      return 'code_tool_hook (runtime guard)';
    case 'skill':
      return 'skill';
    case 'defer_archive':
      return 'defer_archive';
  }
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function extractArtifactPreview(artifact: PIArtifactRecord | null): string | null {
  if (!artifact?.contentJson) return null;
  try {
    const parsed: unknown = JSON.parse(artifact.contentJson);
    if (isPlainObject(parsed)) {
      for (const key of ['statement', 'text', 'rule', 'summary', 'description', 'title', 'content']) {
        const value = parsed[key];
        if (typeof value === 'string' && value.trim().length > 0) {
          return value.trim();
        }
      }
    }
    return JSON.stringify(parsed, null, 2);
  } catch {
    return artifact.contentJson.trim() || null;
  }
}

function formatArtifactDetails(artifact: PIArtifactRecord | null): string {
  if (!artifact) {
    return '  (Artifact content is not available in local state.)';
  }
  const lines: string[] = [
    `  Artifact ID: ${artifact.artifactId}`,
    `  Kind:        ${artifact.artifactKind} (validation: ${artifact.validationStatus})`,
  ];
  if (artifact.sourcePrincipleId) {
    lines.push(`  Principle:   ${artifact.sourcePrincipleId}`);
  }
  try {
    const parsed = JSON.parse(artifact.contentJson);
    const pretty = JSON.stringify(parsed, null, 2);
    lines.push('  Content:');
    for (const line of pretty.split('\n').slice(0, 40)) {
      lines.push(`    ${line}`);
    }
    if (pretty.split('\n').length > 40) {
      lines.push('    ... (truncated; open `pd console open` to inspect full artifact)');
    }
  } catch {
    lines.push(`  Content:     ${artifact.contentJson.slice(0, 600)}`);
  }
  return lines.join('\n');
}

async function defaultLoadPending(input: {
  workspaceDir: string;
  channel?: InternalizationChannel;
}): Promise<LoadedPendingReview> {
  const stateManager = new RuntimeStateManager({
    bootstrapIfMissing: false,
    workspaceDir: input.workspaceDir,
  });
  await stateManager.initialize();
  const conn = stateManager.connection;
  const approvalStore = new SqliteApprovalQueueStore(conn);
  const queue = new ApprovalQueue(approvalStore);
  const artifactStore = new SqlitePIArtifactStore(conn);
  const items = await queue.listPending(
    input.channel ? { channel: input.channel } : undefined,
  );
  return {
    items,
    getArtifact: (artifactId: string) => artifactStore.getArtifactById(artifactId),
    reject: async (approvalId: string, decidedBy: string, reason: string) => {
      const res = await queue.reject(approvalId, decidedBy, reason);
      return res.ok ? { ok: true } : { ok: false, error: res.error };
    },
    close: async () => {
      await stateManager.close();
    },
  };
}

async function defaultApproveApproval(input: {
  approvalId: string;
  workspaceDir: string;
  decidedBy: string;
}): Promise<{ ok: boolean; error?: string }> {
  const previousExitCode = process.exitCode;
  process.exitCode = undefined;
  try {
    await handleActivationApprove({
      approvalId: input.approvalId,
      workspace: input.workspaceDir,
      decidedBy: input.decidedBy,
    });
    const failed = process.exitCode !== undefined && process.exitCode !== 0;
    return failed ? { ok: false, error: 'activation_approve_refused' } : { ok: true };
  } catch (err) {
    return {
      ok: false,
      error: err instanceof Error ? err.message : String(err),
    };
  } finally {
    process.exitCode = previousExitCode;
  }
}

function renderItemCard(input: {
  io: ReviewIO;
  item: ApprovalRecord;
  index: number;
  total: number;
  preview: string | null;
}): void {
  const { io, item, index, total, preview } = input;
  io.write('');
  io.write(`── [${index + 1}/${total}] ${formatChannelLabel(item.channel)} · risk=${item.riskLevel} · ${item.approvalId}`);
  const summaryText = item.summary?.trim() || preview || '(No summary provided)';
  io.write(`  Summary:   ${summaryText}`);
  if (item.triggerReason) {
    io.write(`  Why:       ${item.triggerReason}`);
  }
  if (item.effectDescription) {
    io.write(`  Effect:    ${item.effectDescription}`);
  } else if (item.channel === 'code_tool_hook') {
    io.write('  Effect:    Enters shadow observation first; does not block until you promote it.');
  }
  io.write(`  Requested: ${item.requestedAt}`);
}

export async function handleReview(
  opts: ReviewOptions,
  deps: ReviewDeps = {},
): Promise<ReviewSessionSummary | null> {
  const io = deps.io ?? createReadlineReviewIO();

  let validatedChannel: InternalizationChannel | undefined;
  if (opts.channel !== undefined) {
    if (!isAllowedChannel(opts.channel)) {
      const message = `Invalid --channel "${opts.channel}". Supported channels: ${ALLOWED_CHANNELS.join(', ')}.`;
      const nextAction = `Re-run with one of: ${ALLOWED_CHANNELS.join(', ')}, or omit --channel.`;
      if (opts.json) {
        io.write(JSON.stringify({ ok: false, reason: 'invalid_channel', channel: opts.channel, nextAction }, null, 2));
      } else {
        io.writeError(`Error: ${message}`);
        io.writeError(`Next action: ${nextAction}`);
      }
      process.exitCode = 1;
      io.close();
      return null;
    }
    validatedChannel = opts.channel;
  }

  const decidedBy = (opts.decidedBy && opts.decidedBy.trim().length > 0)
    ? opts.decidedBy.trim()
    : 'cli-owner';

  let workspaceDir: string;
  try {
    workspaceDir = opts.workspace ? path.resolve(opts.workspace) : resolveWorkspaceDir();
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    if (opts.json) {
      io.write(JSON.stringify({ ok: false, reason: 'workspace_resolution_failed', error: message }, null, 2));
    } else {
      io.writeError(`Error: ${message}`);
    }
    process.exitCode = 1;
    io.close();
    return null;
  }

  const loadPending = deps.loadPending ?? defaultLoadPending;
  const approveApproval = deps.approveApproval ?? defaultApproveApproval;

  let loaded: LoadedPendingReview | null = null;
  try {
    const session = await loadPending({
      workspaceDir,
      channel: validatedChannel,
    });
    loaded = session;
    const { items } = session;

    if (opts.json) {
      const enriched = await Promise.all(
        items.map(async (item) => {
          const artifact = await session.getArtifact(item.artifactId);
          return {
            approvalId: item.approvalId,
            artifactId: item.artifactId,
            channel: item.channel,
            riskLevel: item.riskLevel,
            status: item.status,
            requestedAt: item.requestedAt,
            summary: item.summary ?? extractArtifactPreview(artifact) ?? null,
            triggerReason: item.triggerReason ?? null,
            effectDescription: item.effectDescription ?? null,
          };
        }),
      );
      io.write(JSON.stringify({
        ok: true,
        workspaceDir,
        pendingCount: enriched.length,
        items: enriched,
      }, null, 2));
      return {
        workspaceDir,
        totalPending: items.length,
        approved: 0,
        rejected: 0,
        skipped: 0,
        failed: 0,
        remaining: items.length,
        mode: 'json',
      };
    }

    if (items.length === 0) {
      io.write(`No pending approvals in ${workspaceDir}.`);
      return {
        workspaceDir,
        totalPending: 0,
        approved: 0,
        rejected: 0,
        skipped: 0,
        failed: 0,
        remaining: 0,
        mode: opts.list || !io.isTTY ? 'list' : 'interactive',
      };
    }

    const nonInteractive = opts.list === true || !io.isTTY;
    if (nonInteractive) {
      io.write(`Pending approvals (${items.length}) in ${workspaceDir}:`);
      for (const [i, item] of items.entries()) {
        const artifact = await session.getArtifact(item.artifactId);
        renderItemCard({ io, item, index: i, total: items.length, preview: extractArtifactPreview(artifact) });
      }
      io.write('');
      io.write('Next: run `pd review` in an interactive terminal, `pd runtime activation approve --approval-id <id>`, or `pd console open`.');
      return {
        workspaceDir,
        totalPending: items.length,
        approved: 0,
        rejected: 0,
        skipped: 0,
        failed: 0,
        remaining: items.length,
        mode: 'list',
      };
    }

    // Interactive review loop
    io.write(`Pending approvals (${items.length}) in ${workspaceDir}:`);
    let approved = 0;
    let rejected = 0;
    let skipped = 0;
    let failed = 0;
    let quitEarly = false;

    for (const [i, item] of items.entries()) {
      const artifact = await session.getArtifact(item.artifactId);
      renderItemCard({ io, item, index: i, total: items.length, preview: extractArtifactPreview(artifact) });

      let decided = false;
      while (!decided) {
        const raw = (await io.ask('  Action? [a] Approve & activate  [r] Reject  [d] Details  [s] Skip  [q] Quit > ')).trim().toLowerCase();
        if (raw === 'd' || raw === 'details') {
          io.write(formatArtifactDetails(artifact));
          continue;
        }
        if (raw === 'a' || raw === 'approve') {
          const res = await approveApproval({
            approvalId: item.approvalId,
            workspaceDir,
            decidedBy,
          });
          if (res.ok) {
            approved += 1;
            io.write(`  Approved and dispatched ${item.approvalId}.`);
          } else {
            failed += 1;
            io.writeError(`  Approval for ${item.approvalId} was not completed${res.error && res.error !== 'activation_approve_refused' ? ` (${res.error})` : ''}. Item remains pending.`);
          }
          decided = true;
          continue;
        }
        if (raw === 'r' || raw === 'reject') {
          const reasonInput = (await io.ask('  Rejection reason (optional, Enter for default) > ')).trim();
          const reason = reasonInput.length > 0 ? reasonInput : 'Rejected in terminal review';
          const res = await session.reject(item.approvalId, decidedBy, reason);
          if (res.ok) {
            rejected += 1;
            io.write(`  Rejected ${item.approvalId}.`);
          } else {
            failed += 1;
            io.writeError(`  Could not reject ${item.approvalId}${res.error ? ` (${res.error})` : ''}.`);
          }
          decided = true;
          continue;
        }
        if (raw === 's' || raw === 'skip' || raw === '') {
          skipped += 1;
          io.write(`  Skipped ${item.approvalId}.`);
          decided = true;
          continue;
        }
        if (raw === 'q' || raw === 'quit') {
          quitEarly = true;
          decided = true;
          continue;
        }
        io.write('  Please enter a (approve), r (reject), d (details), s (skip), or q (quit).');
      }

      if (quitEarly) break;
    }

    const remaining = Math.max(0, items.length - approved - rejected);
    io.write('');
    io.write(
      `Review session finished: ${approved} approved, ${rejected} rejected, ${skipped} skipped${failed > 0 ? `, ${failed} failed` : ''} (${remaining} remaining).`,
    );
    return {
      workspaceDir,
      totalPending: items.length,
      approved,
      rejected,
      skipped,
      failed,
      remaining,
      mode: 'interactive',
    };
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    if (opts.json) {
      io.write(JSON.stringify({ ok: false, reason: 'review_failed', error: message }, null, 2));
    } else {
      io.writeError(`Error: ${message}`);
    }
    process.exitCode = 1;
    return null;
  } finally {
    if (loaded) {
      await loaded.close();
    }
    io.close();
  }
}

export function registerReviewCommand(parent: Command): Command {
  return parent
    .command('review')
    .description('Review and approve/reject pending principle approvals in the terminal')
    .option('-w, --workspace <path>', 'Workspace directory')
    .option('--list', 'List pending approvals without interactive prompts')
    .option('--channel <channel>', 'Filter by channel (prompt | code_tool_hook | skill | defer_archive)')
    .option('--decided-by <user>', 'Reviewer name (default: cli-owner)')
    .option('--json', 'Output pending approvals as JSON (non-interactive)')
    .action(async (opts) => {
      await handleReview({
        workspace: opts.workspace,
        list: opts.list === true,
        channel: opts.channel,
        decidedBy: opts.decidedBy,
        json: opts.json === true,
      });
    });
}
