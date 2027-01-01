/**
 * PRI-1265: a TrajectoryTurnReader over the workspace's governance observation
 * store (trajectory.db) — the SAME authorized store conversation ingestion
 * writes. OpenClaw's hook passes its own TrajectoryDatabase adapter; Codex /
 * WorkBuddy workers and the pd-cli diagnosis entries had NO reader at all, so
 * a bound session with stored turns still produced a context window without
 * the original text. This adapter closes that gap with one implementation the
 * CLI (`pd diagnose run`, `pd pain retry`), the Codex/WorkBuddy workers and
 * the host-runtime auto-run all inject.
 *
 * Read semantics (fail-open to [] — the assembler records the empty fallback
 * as an ambiguity note, rc-9):
 *   - user turns: `kind='user_turn'` rows with retained `visible_text`;
 *   - assistant turns: `kind='assistant_turn'` rows with retained text;
 *   - a session matches by `root_session_id` OR `rollout_identity` (Codex
 *     rollout uuid / WorkBuddy sessionId), so either spelling of the same
 *     session resolves;
 *   - expired/quarantined rows are excluded naturally: retention NULLed their
 *     text at write time (PRI-1179), so nothing new is re-derived here.
 *
 * PRI-1283 R2: every list call resolves the LATEST conversation-ingestion
 * consent per governance host and excludes unauthorized hosts AT THE QUERY
 * BOUNDARY — a revoked host's turns are never read into the window. When no
 * port is wired the reader denies all governance hosts (fail-closed): serving
 * consent-gated conversation text without an authorization check is the exact
 * R2 gap. Fail-open-to-[] still applies to STORE failures only.
 */
import type {
  TrajectoryAssistantTurn,
  TrajectoryTurnReader,
  TrajectoryUserTurn,
} from '@principles/core/runtime';
import {
  denyAllSourceMaterialAuthorization,
  type SourceMaterialAuthorizationPort,
  type SourceMaterialHostKind,
} from '@principles/core/runtime';
import { listGovernanceConversationTextsForHostTurn, listGovernanceTurnTexts, type GovernanceTurnTextRow } from './governance-observation-store.js';
import { listPluginTurnTexts, readPluginCorrection } from './plugin-trajectory-turn-store.js';

/** Bound on turns per list call — the assembler bounds the window again. */
const MAX_TURNS_PER_SESSION = 200;

/** The governance-observation hosts whose turns this reader can serve. */
const GOVERNANCE_TURN_HOSTS: readonly SourceMaterialHostKind[] = ['codex', 'workbuddy'];

export interface GovernanceTrajectoryTurnReaderArgs {
  readonly workspaceDir: string;
  /**
   * PRI-1283 R2: latest-consent gate, consulted PER list call. Composition
   * roots inject `createConsentLedgerSourceMaterialAuthorization(workspaceDir)`.
   */
  readonly sourceMaterialAuthorization?: SourceMaterialAuthorizationPort;
}

/** Map a plugin-store row into the governance row shape the reader serves. */
function pluginRowToGovernanceRow(row: {
  id: number;
  kind: 'user_turn' | 'assistant_turn';
  text: string;
  textSource: 'inline' | 'excerpt';
  observedAt: string;
}): GovernanceTurnTextRow {
  return { id: row.id, sourceOrdinal: -1, visibleText: row.text, observedAt: row.observedAt };
}

function readGovernanceRows(input: {
  readonly workspaceDir: string;
  readonly kind: 'user_turn' | 'assistant_turn';
  readonly sessionId: string;
  readonly hostFilter: { hostKind: SourceMaterialHostKind } | { authorizedHostKinds: readonly SourceMaterialHostKind[] };
}): readonly GovernanceTurnTextRow[] {
  const { workspaceDir, kind, sessionId, hostFilter } = input;
  const result = 'hostKind' in hostFilter
    ? listGovernanceTurnTexts({ workspaceDir, kind, sessionId, hostKind: hostFilter.hostKind, limit: MAX_TURNS_PER_SESSION })
    : listGovernanceTurnTexts({ workspaceDir, kind, sessionId, authorizedHostKinds: hostFilter.authorizedHostKinds, limit: MAX_TURNS_PER_SESSION });
  // Unreadable store: the empty result surfaces as an assembler ambiguity
  // note ("no turns found"), never as a fabricated window.
  return result.ok ? result.turns : [];
}

/**
 * PRI-1319: read turn rows for one session. `hostKind` scopes the read:
 *   - codex/workbuddy → governance rows of THAT host only (unchanged legacy
 *     behavior when hostKind is omitted: all authorized governance hosts);
 *   - openclaw → the named host's governance rows (live target-turn capture)
 *     first, then the plugin's OWN user_turns/assistant_turns tables in the
 *     SAME workspace trajectory.db (audit B-2: verbatim turns the CLI reader
 *     could never see). Both surfaces sit behind the SAME openclaw consent
 *     decision; no other host's session can ever match.
 */
function readTurnRows(
  workspaceDir: string,
  kind: 'user_turn' | 'assistant_turn',
  query: { sessionId: string; port: SourceMaterialAuthorizationPort; hostKind?: 'openclaw' | 'codex' | 'workbuddy' },
): readonly GovernanceTurnTextRow[] {
  const { sessionId, port } = query;
  if (sessionId.trim().length === 0) return [];
  if (query.hostKind !== undefined) {
    if (!port.isHostSourceMaterialAuthorized(query.hostKind).authorized) {
      // Consent-blocked host: zero rows, and the caller's rc-9 note covers
      // the degradation — consent text must never enter the window.
      return [];
    }
    const governanceRows = readGovernanceRows({ workspaceDir, kind, sessionId, hostFilter: { hostKind: query.hostKind } });
    if (query.hostKind !== 'openclaw' || governanceRows.length > 0) return governanceRows;
    const pluginResult = listPluginTurnTexts({ workspaceDir, kind, sessionId, limit: MAX_TURNS_PER_SESSION });
    if (pluginResult.ok) return pluginResult.turns.map(pluginRowToGovernanceRow);
    // Plugin store unreadable: surface the failure shape through the same
    // empty-row channel the assembler annotates — a query failure is never
    // fabricated into a successful empty window at THIS layer either, so
    // callers that need the distinction can consult the store directly.
    return [];
  }
  const authorizedHostKinds = GOVERNANCE_TURN_HOSTS.filter(
    (host) => port.isHostSourceMaterialAuthorized(host).authorized,
  );
  return readGovernanceRows({ workspaceDir, kind, sessionId, hostFilter: { authorizedHostKinds } });
}

/**
 * Build the governance-observation-backed turn reader for a workspace. The
 * returned object is cheap to construct per invocation; each list call opens
 * the store read (no cached handle across worker cycles, so a replaced
 * database mid-run can never serve stale turns) and re-resolves the consent
 * state (no cached authorization, so a mid-run revocation takes effect on the
 * next call).
 */
export function createGovernanceTrajectoryTurnReader(args: GovernanceTrajectoryTurnReaderArgs): TrajectoryTurnReader {
  const port = args.sourceMaterialAuthorization ?? denyAllSourceMaterialAuthorization;
  return {
    readOpenClawCorrection(sessionId, turnIndex, replyId) {
      if (!port.isHostSourceMaterialAuthorized('openclaw').authorized) {
        return { userTurns: [], assistantTurns: [], sourceProvenanceReason: 'source_provenance_unavailable' };
      }
      return readPluginCorrection(args.workspaceDir, {
        sessionId,
        turnIndex,
        replyId,
        openclawSourceAuthorized: true,
      });
    },
    listUserTurnsForSession(sessionId: string, hostKind?: 'openclaw' | 'codex' | 'workbuddy'): TrajectoryUserTurn[] {
      return readTurnRows(args.workspaceDir, 'user_turn', { sessionId, port, ...(hostKind !== undefined ? { hostKind } : {}) }).map((row, index) => ({
        id: row.id,
        turnIndex: row.sourceOrdinal >= 0 ? row.sourceOrdinal : index,
        rawExcerpt: row.visibleText,
        correctionDetected: false,
        correctionCue: null,
        createdAt: row.observedAt,
      }));
    },
    listAssistantTurns(sessionId: string, hostKind?: 'openclaw' | 'codex' | 'workbuddy'): TrajectoryAssistantTurn[] {
      return readTurnRows(args.workspaceDir, 'assistant_turn', { sessionId, port, ...(hostKind !== undefined ? { hostKind } : {}) }).map((row) => ({
        id: row.id,
        sessionId,
        runId: '',
        provider: '',
        model: '',
        sanitizedText: row.visibleText,
        createdAt: row.observedAt,
      }));
    },
    /**
     * PRI-1274 (B1 / P1-3): exact (host, session, host turn id) read over the
     * same authorized governance store. `hostKind` keeps another host's
     * identically-named session+turn out of the window (the cross-host
     * isolation class PRI-1247 closes); retained-text filtering mirrors the
     * session-level reads (expired/quarantined rows carry NULL text).
     * Unreadable store ⇒ empty result — the assembler turns that into an
     * ambiguity note, never a session-wide substitution.
     */
    listTurnTextsForHostTurnId(
      sessionId: string,
      hostTurnId: string,
      hostKind?: 'openclaw' | 'codex' | 'workbuddy',
    ): { readonly userTurns: readonly TrajectoryUserTurn[]; readonly assistantTurns: readonly TrajectoryAssistantTurn[] } {
      if (sessionId.trim().length === 0 || hostTurnId.trim().length === 0) {
        return { userTurns: [], assistantTurns: [] };
      }
      // Exact-turn reads are a separate entry point from the session-level
      // reads above. Require an explicit supported host and consult
      // the latest consent decision on EVERY call before opening the store.
      // An omitted/unsupported host must never become an unscoped read.
      // PRI-1319: openclaw joins the supported set — its consent decision is
      // consulted the same way, and its turns may live in governance
      // observations (live capture) OR the plugin's own tables.
      const supportedHost = hostKind !== undefined
        && (hostKind === 'openclaw' || (GOVERNANCE_TURN_HOSTS as readonly string[]).includes(hostKind))
        ? hostKind
        : undefined;
      if (supportedHost === undefined || !port.isHostSourceMaterialAuthorized(supportedHost).authorized) {
        return { userTurns: [], assistantTurns: [] };
      }
      // PRI-1273 (devin BUG_0002): the shared exact-turn selection rule —
      // conversational kind + retained readable text filtered INSIDE the SQL
      // and the turn's LAST rows kept, so a final answer sitting behind
      // dozens of tool/reasoning observations still enters the window (the
      // old generic `ORDER BY id LIMIT 64` window cut it).
      const result = listGovernanceConversationTextsForHostTurn({
        workspaceDir: args.workspaceDir,
        hostKind: supportedHost,
        rolloutIdentity: sessionId,
        hostTurnId,
        limit: 32,
      });
      if (!result.ok) return { userTurns: [], assistantTurns: [] };
      // PRI-1319: an openclaw target turn the live capture did not mirror
      // into governance observations may still exist as the plugin's own
      // user_turns row (the capture's fallback identity is literally
      // `user-turn-row:<rowid>`). Read THAT exact row — never a nearby one.
      const emptyResult = result.rows.length === 0;
      if (emptyResult && supportedHost === 'openclaw' && hostTurnId.startsWith('user-turn-row:')) {
        const rowIdText = hostTurnId.slice('user-turn-row:'.length).trim();
        const rowId = Number.parseInt(rowIdText, 10);
        if (Number.isInteger(rowId) && rowId > 0) {
          const pluginResult = listPluginTurnTexts({ workspaceDir: args.workspaceDir, kind: 'user_turn', sessionId, limit: MAX_TURNS_PER_SESSION });
          if (pluginResult.ok) {
            const matched = pluginResult.turns.find((turn) => turn.id === rowId);
            if (matched !== undefined) {
              return {
                userTurns: [{
                  id: matched.id,
                  turnIndex: matched.id,
                  rawExcerpt: matched.text,
                  correctionDetected: matched.correctionDetected,
                  correctionCue: null,
                  createdAt: matched.observedAt,
                }],
                assistantTurns: [],
              };
            }
          }
        }
      }
      return {
        userTurns: result.rows.flatMap((row, index) => row.kind === 'user_turn' ? [{
          id: row.id,
          turnIndex: index,
          rawExcerpt: row.visibleText,
          correctionDetected: false,
          correctionCue: null,
          createdAt: row.observedAt,
        }] : []),
        assistantTurns: result.rows.flatMap((row) => row.kind === 'assistant_turn' ? [{
          id: row.id,
          sessionId,
          runId: '',
          provider: '',
          model: '',
          sanitizedText: row.visibleText,
          createdAt: row.observedAt,
        }] : []),
      };
    },
  };
}
