import path from 'node:path';
import type { ToolSemanticRegistry } from '@principles/core/runtime';
import type { RuleContextProvider } from './production-rulehost-gate.js';
import { extractFileHeaderPatchTargets } from '@principles/core/runtime/internalization/rule-host-input-builder';
import { readLatestCodexDesignGateDeclaration, resolveCodexDesignGateFact } from './design-gate-facts.js';
import { createWorkspaceRuleContextProvider } from './workspace-rule-context-provider.js';

const APPROVED_READONLY_COMMANDS = new Set([
  'git status',
  'git status --short',
  'git diff --stat',
  'git log -1 --oneline',
]);

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function patchTargets(params: Record<string, unknown> | null, projectDir: string): string[] | undefined {
  if (params === null) return undefined;
  // The core input builder owns the payload parser/carrier precedence so the
  // design-gate projection and evaluator replay cannot drift into two parsers.
  // This host-layer caller retains only workspace resolution (an I/O-boundary
  // concern) of the lexical header paths.
  return extractFileHeaderPatchTargets(params)?.map((target) => path.resolve(projectDir, target));
}

function safeReadonlyCommand(params: Record<string, unknown> | null): boolean {
  if (params === null) return false;
  const command = typeof params.command === 'string' ? params.command : null;
  return command !== null && APPROVED_READONLY_COMMANDS.has(command.trim());
}

export interface CodexRuleContextProviderOptions {
  /** The resolved PD workspace whose trajectory database is authoritative. */
  workspaceDir: string;
  /** Native Codex project cwd; history rows must have this exact stored scope. */
  projectDir: string;
  /** Whether ingested trajectory reads are enabled (host.codex + granted conversation-ingestion consent). */
  enabled: boolean;
  /** Timestamp captured immediately after decoding this PreToolUse event. */
  cutoffAt: Date;
  /** Host-authoritative current Codex tool_use_id, excluded even on timestamp ties. */
  currentToolUseId: string;
  toolSemantics: ToolSemanticRegistry;
}

/**
 * Read a bounded same-session trajectory window for Codex PreToolUse events.
 * Delegates shared scope/history/facts assembly to `createWorkspaceRuleContextProvider`
 * while keeping Codex's native design-gate attestation hook and conservative
 * call-identity boundary (`requireHostAttribution: false`).
 */
export function createCodexRuleContextProvider(options: CodexRuleContextProviderOptions): RuleContextProvider {
  return createWorkspaceRuleContextProvider({
    hostKind: 'codex',
    workspaceDir: options.workspaceDir,
    projectDir: options.projectDir,
    requireProjectDirBeforePreToolCheck: false,
    enabled: options.enabled,
    cutoffAt: options.cutoffAt,
    currentCallId: options.currentToolUseId,
    toolSemantics: options.toolSemantics,
    requireHostAttribution: false,
    resolveDesignGate({ request, workspaceDir: resolvedWorkspaceDir, projectDir: resolvedProjectDir, sessionId }) {
      const canonicalKind = options.toolSemantics.resolve(request.toolName);
      const targetKind = canonicalKind === 'agent' || canonicalKind === 'communicate' ? 'other' : canonicalKind;
      const raw = request.rawPayload;
      const rawParams = isRecord(raw) && isRecord(raw.toolInput) && isRecord(raw.toolInput.params)
        ? raw.toolInput.params
        : null;
      const readonlyExecute = targetKind === 'execute' && safeReadonlyCommand(rawParams);
      return resolveCodexDesignGateFact({
        governanceWorkspacePath: resolvedWorkspaceDir,
        projectWorkspacePath: resolvedProjectDir,
        hostSessionId: sessionId,
        targetPath: targetKind === 'execute' ? resolvedProjectDir : request.targetPath,
        // ADR-0030: select the payload parser by declared encoding, not raw tool name.
        ...(targetKind === 'write' && options.toolSemantics.resolveWritePayloadFormat(request.toolName) === 'file-header-patch'
          ? { targetPaths: patchTargets(rawParams, resolvedProjectDir) ?? [] }
          : {}),
        ...(targetKind === 'execute' ? { projectScopedExecution: true } : {}),
        toolKind: readonlyExecute ? 'read' : targetKind,
      }, {
        getLatestDeclaration(projectWorkspacePath, hostSessionId) {
          return readLatestCodexDesignGateDeclaration(resolvedWorkspaceDir, projectWorkspacePath, hostSessionId);
        },
      });
    },
  });
}
