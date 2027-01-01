/**
 * Interface for reading trajectory turns from a session.
 *
 * Implemented by TrajectoryDatabase in openclaw-plugin; injected into
 * SqliteContextAssembler for conversationWindow fallback (PRI-350).
 *
 * When HistoryQuery returns empty entries but a sessionIdHint is available,
 * the assembler reads turns from the trajectory database to populate
 * conversationWindow instead of leaving it empty.
 */

export interface TrajectoryUserTurn {
  referencesAssistantTurnId?: number | null;
  id: number;
  turnIndex: number;
  rawExcerpt: string;
  correctionDetected: boolean;
  correctionCue: string | null;
  createdAt: string;
}

export interface TrajectoryAssistantTurn {
  id: number;
  sessionId: string;
  runId: string;
  provider: string;
  model: string;
  sanitizedText: string;
  createdAt: string;
}

export interface OpenClawTurnToolCall {
  readonly id: number;
  readonly toolName: string;
  readonly toolUseId: string | null;
  readonly outcome: string | null;
  readonly errorMessage: string | null;
  readonly paramsSummary: string | null;
  readonly createdAt: string;
  readonly uniqueIdentity: boolean;
  readonly excludedReason?: string;
}

export interface OpenClawCorrectionReadResult {
  readonly userTurns: TrajectoryUserTurn[];
  readonly assistantTurns: TrajectoryAssistantTurn[];
  readonly turnToolCalls?: readonly OpenClawTurnToolCall[];
  readonly toolCallsTruncated?: boolean;
  readonly toolCallsReadError?: string;
  readonly totalTurnToolCalls?: number;
  readonly governedHostSourceRef?: string;
  readonly sourceProvenanceReason?: string;
}

export interface TrajectoryTurnReader {
  /** Bounded plugin-table lookup; never mix governance observation ids with native ids. */
  readOpenClawCorrection?(sessionId: string, turnIndex: number, replyId: number): OpenClawCorrectionReadResult;
  /**
   * PRI-1319: optional host scoping for session-level reads. When the
   * diagnosis knows the pain's hostKind, it passes it through so a reader
   * that serves several stores cannot return ANOTHER host's turns for the
   * same session id. Implementations may ignore the parameter (legacy
   * adapters do); the governance reader uses it to include the OpenClaw
   * plugin's own user_turns/assistant_turns tables ONLY for openclaw
   * sessions (the audit's B-2 gap), never for codex/workbuddy ones.
   */
  listUserTurnsForSession(sessionId: string, hostKind?: 'openclaw' | 'codex' | 'workbuddy'): TrajectoryUserTurn[];
  listAssistantTurns(sessionId: string, hostKind?: 'openclaw' | 'codex' | 'workbuddy'): TrajectoryAssistantTurn[];
  /**
   * PRI-1274 (B1 / P1-3): EXACT (host, session, host turn id) read for
   * submissions that named a target turn. Optional — readers over stores
   * without host turn ids may omit it. When the diagnosis knows a target
   * turn, the assembler uses ONLY this method: the session's other turns
   * must never substitute the named one, so an absent/empty result stays
   * absent (with an ambiguity note), never a session-wide fallback. The
   * host kind keeps another host's identically-named session+turn out.
   */
  listTurnTextsForHostTurnId?(
    sessionId: string,
    hostTurnId: string,
    hostKind?: 'openclaw' | 'codex' | 'workbuddy',
  ): {
    readonly userTurns: readonly TrajectoryUserTurn[];
    readonly assistantTurns: readonly TrajectoryAssistantTurn[];
  };
}
