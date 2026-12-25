/**
 * Read-only `pd principles list` and `pd principles show <ref>` commands
 * (PLAN-PD-ARCH-SLIMDOWN-001 P4-3c prerequisite, PRI-1361).
 *
 * Gives agents and operators a canonical, version-pinned read path for
 * `<principleId>@<version>` so skill docs and `nextAction` hints no longer
 * instruct direct reads of `.state/principle_training_state.json`.
 */
import * as path from 'node:path';
import type { Command } from 'commander';
import {
  readLedgerFileState,
  type LedgerPrinciple,
} from '@principles/core/principle-tree-ledger';
import { resolveWorkspaceDir } from '../resolve-workspace.js';

const VALID_STATUSES: ReadonlySet<string> = new Set<LedgerPrinciple['status']>([
  'candidate',
  'probation',
  'active',
  'deprecated',
  'archived',
]);

function writeJson(stream: { write(chunk: string): unknown }, payload: unknown): void {
  stream.write(`${JSON.stringify(payload)}\n`);
}

function resolveTargetWorkspace(workspace: string | undefined, jsonMode: boolean): string | null {
  try {
    return path.resolve(resolveWorkspaceDir(workspace));
  } catch (err: unknown) {
    const message = err instanceof Error ? err.message : String(err);
    const errPayload = {
      ok: false,
      code: 'workspace_unresolvable',
      message,
      nextAction: 'Pass --workspace <path>, set PD_WORKSPACE_DIR, or run inside a configured workspace.',
    };
    if (jsonMode) writeJson(process.stdout, errPayload);
    else process.stderr.write(`${errPayload.message}\n${errPayload.nextAction}\n`);
    process.exitCode = 1;
    return null;
  }
}

function parseAnchorRef(rawRef: string): { id: string; version: number | null } | null {
  const trimmed = rawRef.trim();
  if (!trimmed) return null;
  const atIndex = trimmed.lastIndexOf('@');
  if (atIndex === -1) {
    return { id: trimmed, version: null };
  }
  const id = trimmed.slice(0, atIndex).trim();
  const versionRaw = trimmed.slice(atIndex + 1).trim();
  if (!id || !/^[1-9]\d*$/.test(versionRaw)) {
    return null;
  }
  return { id, version: Number(versionRaw) };
}

function summarizePrinciple(p: LedgerPrinciple) {
  return {
    id: p.id,
    version: p.version,
    anchorRef: `${p.id}@${String(p.version)}`,
    status: p.status,
    priority: p.priority,
    scope: p.scope,
    text: p.text,
    triggerPattern: p.triggerPattern,
    action: p.action,
    updatedAt: p.updatedAt,
  };
}


export function handlePrinciplesList(opts: {
  readonly workspace?: string;
  readonly status?: string;
  readonly json?: boolean;
}): void {
  const jsonMode = opts.json === true;
  const workspaceDir = resolveTargetWorkspace(opts.workspace, jsonMode);
  if (!workspaceDir) return;

  if (opts.status !== undefined && !VALID_STATUSES.has(opts.status)) {
    const errPayload = {
      ok: false,
      code: 'invalid_status',
      message: `Invalid --status "${opts.status}". Allowed: ${[...VALID_STATUSES].join(', ')}.`,
      nextAction: 'Pass one of: candidate, probation, active, deprecated, archived.',
    };
    if (jsonMode) writeJson(process.stdout, errPayload);
    else process.stderr.write(`${errPayload.message}\n${errPayload.nextAction}\n`);
    process.exitCode = 1;
    return;
  }

  const stateDir = path.join(workspaceDir, '.state');
  const state = readLedgerFileState(stateDir);
  if (state.availability.status === 'unreadable') {
    const errPayload = {
      ok: false,
      code: 'ledger_unreadable',
      message: `Principle ledger is unreadable: ${state.availability.problem}`,
      nextAction: 'Inspect workspace ledger health via `pd health --json` before retrying.',
    };
    if (jsonMode) writeJson(process.stdout, errPayload);
    else process.stderr.write(`${errPayload.message}\n${errPayload.nextAction}\n`);
    process.exitCode = 1;
    return;
  }

  const allPrinciples = Object.values(state.ledger.tree.principles)
    .filter((p) => (opts.status ? p.status === opts.status : true))
    .sort((a, b) => a.id.localeCompare(b.id));

  const payload = {
    ok: true,
    workspaceDir,
    source: '.state/principle_training_state.json',
    principles: allPrinciples.map(summarizePrinciple),
    ...(allPrinciples.length === 0 ? { nextAction: 'No matching principles found in this workspace.' } : {}),
  };

  if (jsonMode) {
    writeJson(process.stdout, payload);
    return;
  }
  if (allPrinciples.length === 0) {
    process.stdout.write('No matching principles found in this workspace.\n');
    return;
  }
  for (const p of payload.principles) {
    process.stdout.write(`${p.anchorRef}\t${p.status}\t${p.priority}\t${p.text}\n`);
  }
}

export function handlePrinciplesShow(
  rawRef: string,
  opts: {
    readonly workspace?: string;
    readonly json?: boolean;
  },
): void {
  const jsonMode = opts.json === true;
  const workspaceDir = resolveTargetWorkspace(opts.workspace, jsonMode);
  if (!workspaceDir) return;
  const parsed = parseAnchorRef(rawRef);

  if (!parsed) {
    const errPayload = {
      ok: false,
      code: 'invalid_ref',
      message: `Invalid principle reference "${rawRef}". Expected <principleId> or <principleId>@<version>.`,
      nextAction: 'Run `pd principles list --json` to inspect valid <principleId>@<version> values.',
    };
    if (jsonMode) writeJson(process.stdout, errPayload);
    else process.stderr.write(`${errPayload.message}\n${errPayload.nextAction}\n`);
    process.exitCode = 1;
    return;
  }

  const stateDir = path.join(workspaceDir, '.state');
  const state = readLedgerFileState(stateDir);
  if (state.availability.status === 'unreadable') {
    const errPayload = {
      ok: false,
      code: 'ledger_unreadable',
      message: `Principle ledger is unreadable: ${state.availability.problem}`,
      nextAction: 'Inspect workspace ledger health via `pd health --json` before retrying.',
    };
    if (jsonMode) writeJson(process.stdout, errPayload);
    else process.stderr.write(`${errPayload.message}\n${errPayload.nextAction}\n`);
    process.exitCode = 1;
    return;
  }

  const principle = Object.hasOwn(state.ledger.tree.principles, parsed.id)
    ? state.ledger.tree.principles[parsed.id]
    : undefined;

  if (!principle) {
    const errPayload = {
      ok: false,
      code: 'principle_not_found',
      message: `Principle "${parsed.id}" not found.`,
      nextAction: 'Run `pd principles list --json` to inspect current <principleId>@<version> values.',
    };
    if (jsonMode) writeJson(process.stdout, errPayload);
    else process.stderr.write(`${errPayload.message}\n${errPayload.nextAction}\n`);
    process.exitCode = 1;
    return;
  }

  if (parsed.version !== null && principle.version !== parsed.version) {
    const errPayload = {
      ok: false,
      code: 'version_mismatch',
      message: `Requested "${parsed.id}@${String(parsed.version)}", but current version is ${String(principle.version)}.`,
      currentVersion: principle.version,
      nextAction: `Run \`pd principles show ${parsed.id}@${String(principle.version)} --json\` or \`pd principles list --json\`.`,
    };
    if (jsonMode) writeJson(process.stdout, errPayload);
    else process.stderr.write(`${errPayload.message}\n${errPayload.nextAction}\n`);
    process.exitCode = 1;
    return;
  }

  const payload = {
    ok: true,
    workspaceDir,
    source: '.state/principle_training_state.json',
    usableAsDeviationAnchor: principle.status === 'active' || principle.status === 'probation',
    principle: {
      ...summarizePrinciple(principle),
      derivedFromPainIds: principle.derivedFromPainIds,
      ...(Array.isArray(principle.reuseEvidence) ? { reuseEvidence: principle.reuseEvidence } : {}),
    },
  };

  if (jsonMode) {
    writeJson(process.stdout, payload);
    return;
  }
  process.stdout.write(
    `${payload.principle.anchorRef} [${payload.principle.status}] (${payload.principle.priority})\n`
    + `usableAsDeviationAnchor: ${String(payload.usableAsDeviationAnchor)}\n`
    + `${payload.principle.text}\n`,
  );
}

export function registerPrinciplesQueryCommands(principlesCmd: Command): void {
  principlesCmd
    .command('list')
    .description('List workspace principles with canonical <principleId>@<version> refs (read-only)')
    .option('-w, --workspace <path>', 'Workspace directory')
    .option('--status <status>', 'Filter by status (candidate|probation|active|deprecated|archived)')
    .option('--json', 'Output raw JSON (cli-1-strict-json)')
    .action((opts: { workspace?: string; status?: string; json?: boolean }) => {
      handlePrinciplesList({
        workspace: opts.workspace,
        status: opts.status,
        json: opts.json === true,
      });
    });

  principlesCmd
    .command('show <ref>')
    .description('Show a single workspace principle by <principleId> or <principleId>@<version> (read-only)')
    .option('-w, --workspace <path>', 'Workspace directory')
    .option('--json', 'Output raw JSON (cli-1-strict-json)')
    .action((ref: string, opts: { workspace?: string; json?: boolean }) => {
      handlePrinciplesShow(ref, {
        workspace: opts.workspace,
        json: opts.json === true,
      });
    });
}
