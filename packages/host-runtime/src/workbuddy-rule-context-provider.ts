import type { ToolSemanticRegistry } from '@principles/core/runtime';
import type { RuleContextProvider } from './production-rulehost-gate.js';
import { createWorkspaceRuleContextProvider } from './workspace-rule-context-provider.js';

export interface WorkbuddyRuleContextProviderOptions {
  /** The WorkBuddy governance workspace whose trajectory database is authoritative. */
  workspaceDir: string;
  /** The host project cwd the hook observed (payload cwd); history rows must have this exact stored scope. Absent on channels that carry none. */
  projectDir?: string;
  /** Whether WorkBuddy trajectory context assembly is enabled. */
  enabled: boolean;
  /** Timestamp captured immediately after decoding this hook event. */
  cutoffAt: Date;
  /** Host-authoritative current WorkBuddy call_id, excluded even on timestamp ties. */
  currentToolCallId: string;
  toolSemantics: ToolSemanticRegistry;
}

/**
 * SPEC-RULECODE-HOST-PROMOTION-001 C: the WorkBuddy RuleContext provider.
 *
 * Delegates shared scope/history/facts assembly to `createWorkspaceRuleContextProvider`
 * with WorkBuddy's strict per-host attribution (`requireHostAttribution: true`),
 * explicit optional project-scope check, and deliberately NO `designGate` fact
 * (WorkBuddy has no Codex-native design-gate declaration source).
 */
export function createWorkbuddyRuleContextProvider(options: WorkbuddyRuleContextProviderOptions): RuleContextProvider {
  return createWorkspaceRuleContextProvider({
    hostKind: 'workbuddy',
    workspaceDir: options.workspaceDir,
    projectDir: options.projectDir,
    requireProjectDirBeforePreToolCheck: true,
    enabled: options.enabled,
    cutoffAt: options.cutoffAt,
    currentCallId: options.currentToolCallId,
    toolSemantics: options.toolSemantics,
    requireHostAttribution: true,
  });
}
