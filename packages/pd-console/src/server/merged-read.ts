/**
 * "All hosts" reads (SPEC-PD-MULTI-HOST-GOVERNANCE-CONSOLE-001 §3.1.7, §4.2,
 * §7): one GET, answered by every readable workspace target of the instance
 * and merged.
 *
 * 「全部宿主」is a READ scope. A list read sent with `X-PD-Scope: all` is
 * served against each verified target — through the server's own request
 * handler, so a source's answer is exactly what its single-workspace request
 * returns — and the answers are merged here:
 *
 * - the declared record collections are concatenated, every record stamped
 *   with the workspace it belongs to, ordered newest first and by a stable
 *   key. Records of different workspaces are never merged or deduplicated:
 *   the same id in two workspaces names two objects (§9.1);
 * - the declared counts are summed over the sources that answered, and are
 *   therefore a KNOWN LOWER BOUND whenever a source did not;
 * - everything else a workspace answered stays with that workspace, under its
 *   own entry in `sources` — one host's flag is never shown under an
 *   "all hosts" title;
 * - every source carries its status: a target that is not readable, did not
 *   answer within the budget (its late answer is dropped, never merged), or
 *   answered something this reader cannot verify. Unknown is never 0.
 *
 * When no source answered, the read is `targets_unavailable` — an empty list
 * would claim "nothing to do" over workspaces that were never read.
 *
 * Writes are never broadcast: this module answers GET only, and the server
 * refuses the scope header on everything else.
 */
import { ServerResponse, type IncomingMessage } from 'node:http';
import * as fs from 'node:fs';
import { resolveStateDbPath } from '@principles/core/runtime/storage-paths';
import { WORKSPACE_REF_HEADER, type ConsoleTargetCatalog, type ServedTarget } from './console-targets.js';

/** Request header that asks for the all-hosts read scope; its only value is `all`. */
export const SCOPE_HEADER = 'x-pd-scope';
export const SCOPE_ALL = 'all';

/**
 * How long one source may take before the merged answer leaves without it
 * (§7: "单源超时 3 秒内返回部分结果"). Sources are read concurrently, so this
 * bounds the whole read, not each source in turn.
 */
export const SINGLE_SOURCE_TIMEOUT_MS = 3_000;

/** Fields every merged record carries: the workspace it belongs to — never its path. */
export const SOURCE_STAMP_FIELDS = ['workspaceRef', 'bindingRevision', 'workspaceName', 'workspaceHostKinds'] as const;

/** Owner-visible text copied from a source's refusal, cut by code points (a split surrogate renders as U+FFFD). */
const SOURCE_TEXT_LIMIT = 160;

export interface MergedCollectionSpec {
  /** Top-level field of a source's `data` that holds the workspace's records. */
  readonly field: string;
  /** Record field holding an ISO time; merged records sort newest first. Absent: the sources' own order is kept. */
  readonly time?: string;
  /** Record field that names the record inside its workspace: breaks time ties and deduplicates within one source. */
  readonly id?: string;
}

export interface MergedReadSpec {
  /** The exact canonical path; sub-paths (a single record) are never merged reads. */
  readonly path: string;
  readonly collections: readonly MergedCollectionSpec[];
  /** Top-level count fields: non-negative integers, summed over the sources that answered. */
  readonly sums: readonly string[];
  /** Top-level objects whose every value is a count (`{ openclaw: 2, codex: 0 }`): summed key by key. */
  readonly sumMaps?: readonly string[];
  /**
   * Every other top-level key of the answer: kept with the workspace that
   * said it, never merged. Together the four lists name the whole answer —
   * a contract test runs each real route and holds this list to it, so a
   * route that grows a key cannot silently grow an unmerged one.
   */
  readonly perSource: readonly string[];
  /**
   * A read whose sources page through `limit`/`offset`: each source supplies
   * a ranked prefix, then the merged list is paged once. `nextCursor` then
   * names where the next page continues.
   */
  readonly paged?: boolean;
  /**
   * The read's records live in the workspace's ledger (state.db). A bound
   * workspace that has no ledger yet was never initialized: it is reported as
   * `ledger_missing` and not asked, because the route would answer an empty
   * list in its place — "nothing there" over "nothing has been initialized"
   * (§9.1 工作区无 Ledger: 未知不显示为零). The other sources are read as usual,
   * and the workspace is read again as soon as its ledger exists.
   */
  readonly ledger?: boolean;
}

/**
 * The reads that accept `X-PD-Scope: all` — the lists the merged workbench
 * shows. A route is listed here only once its answer was read field by field:
 * an unlisted top-level key is kept per source (never merged), and a
 * collection or count that is not declared is not merged either — so a route
 * that grows a list must grow its entry.
 *
 * A count a workspace cannot answer (it did not contribute) is not 0: it is
 * missing from the sum, and the read says `partial`.
 */
export const MERGED_READS: readonly MergedReadSpec[] = [
  {
    path: '/api/pain-inbox',
    collections: [{ field: 'items', time: 'createdAt', id: 'id' }],
    sums: ['total', 'snoozedCount'],
    sumMaps: ['byHost'],
    perSource: ['ok'],
  },
  {
    // Approval groups are keyed by principleId INSIDE a workspace; two
    // workspaces may both hold `p1` — their groups stay separate rows.
    path: '/api/approvals/grouped',
    collections: [{ field: 'groups', id: 'principleId' }],
    sums: [],
    perSource: ['generatedAt', 'note', 'promptInjection'],
    ledger: true,
  },
  {
    // Sorted by the workspace's own relevance (valueScore), not by time: each
    // source's order is kept and the page sorts across them.
    path: '/api/principles',
    collections: [{ field: 'principles', id: 'id' }],
    sums: [],
    sumMaps: ['summary', 'categories'],
    perSource: ['approvalCrossCheckUnavailable', 'revocationCheckUnavailable'],
    ledger: true,
  },
  {
    path: '/api/governance/queue',
    collections: [{ field: 'stagnationSignals', id: 'principleId' }],
    sums: ['pendingReviewCount', 'behaviorDeviationCount', 'pendingHumanReviewCount', 'evidenceInProgressCount', 'gateBlocksToday'],
    perSource: ['pendingPrincipleIds', 'governanceState', 'stateReasonCode', 'nextActionCode', 'stateReason', 'nextAction', 'inProgressSummary', 'degradedSignals', 'generatedAt', 'note'],
    ledger: true,
  },
  {
    path: '/api/governance/owner-decisions',
    collections: [{ field: 'items', time: 'createdAt', id: 'reviewKey' }, { field: 'readIssues' }],
    sums: ['total'],
    perSource: ['generatedAt'],
    ledger: true,
  },
  {
    // Each workspace lists its activations oldest first; that order is kept.
    path: '/api/activations',
    collections: [{ field: 'activations', id: 'activationId' }],
    sums: [],
    // The whole-workspace controls (the global pause above all) are that
    // workspace's own — never shown, or flipped, for every host at once.
    perSource: ['status', 'reason', 'nextAction', 'reasonCode', 'promptInjectionRoute', 'enforcement', 'globalPause'],
    ledger: true,
  },
  {
    path: '/api/failed-tasks',
    collections: [{ field: 'tasks', time: 'lastAttemptAt', id: 'taskId' }],
    sums: ['total'],
    perSource: ['pipeline', 'nextAction'],
    paged: true,
    ledger: true,
  },
  {
    path: '/api/evidence-chain',
    collections: [{ field: 'records', time: 'observedAt', id: 'id' }],
    sums: [],
    perSource: ['generatedAt', 'degradedReason', 'nextAction', 'note'],
    ledger: true,
  },
];

export function findMergedRead(routePath: string): MergedReadSpec | null {
  return MERGED_READS.find((spec) => spec.path === routePath) ?? null;
}

export type ScopeVerdict =
  | { readonly kind: 'none' }
  /** The request is a merged read: the only verdict under which a spec exists. */
  | { readonly kind: 'merge'; readonly spec: MergedReadSpec; readonly hostKind: string | null }
  | { readonly kind: 'refused'; readonly status: number; readonly error: string; readonly message: string; readonly nextAction: string };

const HOST_KIND_PATTERN = /^[a-z][a-z0-9_-]{0,31}$/;

/**
 * What the scope header on a request means, decided before any route runs.
 * Anything but the one value this server speaks is refused, and the value
 * sent is never repeated back.
 */
export function judgeScopeRequest(input: {
  readonly scopeHeader: string | undefined;
  readonly method: string;
  readonly namesTarget: boolean;
  readonly scopeMode: string;
  readonly routePath: string;
  readonly hostParam: string | null;
}): ScopeVerdict {
  const header = input.scopeHeader;
  if (header === undefined) return { kind: 'none' };
  if (input.scopeMode !== 'aggregate') {
    return {
      kind: 'refused', status: 403, error: 'target_scope_mismatch',
      message: 'This Console instance serves one workspace; it has no "all hosts" scope.',
      nextAction: 'Send the request without the scope header, or open the workspace through the aggregate Console entry.',
    };
  }
  if (input.namesTarget) {
    return {
      kind: 'refused', status: 400, error: 'scope_ambiguous',
      message: 'The request names one workspace target and the all-hosts scope at once.',
      nextAction: `Send either ${SCOPE_HEADER}: ${SCOPE_ALL} or ${WORKSPACE_REF_HEADER}, not both.`,
    };
  }
  if (input.method !== 'GET' && input.method !== 'HEAD') {
    return {
      kind: 'refused', status: 405, error: 'scope_all_read_only',
      message: 'The all-hosts scope is a read scope; a write is never broadcast.',
      nextAction: `Name the one workspace target with ${WORKSPACE_REF_HEADER} and its binding revision.`,
    };
  }
  if (header !== SCOPE_ALL) {
    return {
      kind: 'refused', status: 400, error: 'scope_unknown',
      message: 'The request asks for a read scope this Console does not offer.',
      nextAction: `Send ${SCOPE_HEADER}: ${SCOPE_ALL}, or one workspace target.`,
    };
  }
  if (input.hostParam !== null && !HOST_KIND_PATTERN.test(input.hostParam)) {
    return {
      kind: 'refused', status: 400, error: 'bad_request',
      message: 'The host filter is not a host kind this Console can match.',
      nextAction: 'Drop the host filter, or send one of the host kinds the target list names.',
    };
  }
  const spec = findMergedRead(input.routePath);
  if (spec === null) {
    return {
      kind: 'refused', status: 400, error: 'scope_all_not_mergeable',
      message: `Route ${input.routePath} answers for one workspace at a time; it is not a merged list read.`,
      nextAction: `Send ${WORKSPACE_REF_HEADER} with one of the readable targets.`,
    };
  }
  return { kind: 'merge', spec, hostKind: input.hostParam };
}

export type SourceStatus = 'ok' | 'unavailable' | 'timeout' | 'error' | 'invalid';

/** One workspace target as a merged read reports it. It carries the same stamp a merged row does, so the two are told apart the same way; no path; `data` only for a source that answered. */
export interface SourceEntry {
  readonly workspaceRef: string;
  readonly bindingRevision: string;
  readonly workspaceName: string;
  readonly workspaceHostKinds: readonly string[];
  readonly status: SourceStatus;
  /** When this source settled, or was given up on (ISO). */
  readonly at: string;
  /** How long the source took, or was given (ms). */
  readonly durationMs: number;
  /** The workspace's own answer, unmodified — `ok` only. */
  readonly data?: Record<string, unknown>;
  /** Why the source did not contribute: a stable code, or `<code>:<detail>`. */
  readonly reason?: string;
  /** What the source's own refusal said, when it said something (bounded). */
  readonly message?: string;
  readonly nextAction?: string;
}

/** What one workspace target contributed, before it is reported. */
export interface SourceOutcome {
  readonly target: ServedTarget;
  readonly status: SourceStatus;
  readonly at: string;
  readonly durationMs: number;
  readonly data?: Record<string, unknown>;
  readonly reason?: string;
  readonly message?: string;
  readonly nextAction?: string;
  /** The HTTP status the source's handler answered with, when it answered. */
  readonly httpStatus?: number;
}

export interface MergedReadData {
  readonly scope: 'all';
  readonly asOf: string;
  readonly hostKind: string | null;
  readonly catalogStatus: ConsoleTargetCatalog['status'];
  /** Revision of the whole catalog this read was served from; it moves when any binding does. */
  readonly bindingRevision: string | null;
  /** Some source did not contribute; the counts in `merged` are then lower bounds. */
  readonly partial: boolean;
  /** How many sources contributed, of how many the read covers. */
  readonly read: { readonly ok: number; readonly total: number };
  readonly sources: readonly SourceEntry[];
  /** The merged record collections and the summed counts, under their original field names. */
  readonly merged: Record<string, unknown>;
  /** Where a paged read continues, or null when there is no next page (or the read is not paged). */
  readonly nextCursor: string | null;
}

export interface MergedAnswer {
  readonly status: number;
  readonly payload: Record<string, unknown>;
}

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value);
const textOf = (value: unknown): string | null => (typeof value === 'string' ? value : null);
const truncateCodePoints = (value: string): string => Array.from(value).slice(0, SOURCE_TEXT_LIMIT).join('');

const isCount = (value: unknown): value is number => typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;

/**
 * Checks a source's answer against what the merge will do with it (rc-1 …
 * rc-4: the answer is parsed JSON until proven). Returns why it cannot be
 * merged, or null.
 */
export function findSourceViolation(spec: MergedReadSpec, data: Record<string, unknown>): string | null {
  for (const collection of spec.collections) {
    const records = data[collection.field];
    if (!Array.isArray(records)) return `source_invalid_shape:${collection.field}`;
    for (const record of records) {
      if (!isRecord(record)) return `source_invalid_record:${collection.field}`;
      // A record that already speaks of a workspace would be read as belonging to another one.
      if (SOURCE_STAMP_FIELDS.some((field) => Object.hasOwn(record, field))) return `source_record_bears_workspace:${collection.field}`;
    }
  }
  for (const field of spec.sums) {
    const value = data[field];
    if (value === undefined) continue;
    if (!isCount(value)) return `source_invalid_count:${field}`;
  }
  for (const field of spec.sumMaps ?? []) {
    const value = data[field];
    if (value === undefined) continue;
    // A map that carries anything but counts is not a count map: it stays per source.
    if (!isRecord(value) || !Object.values(value).every(isCount)) return `source_invalid_count_map:${field}`;
  }
  return null;
}

/** Newest first, then by workspace, then by the record's own key — a total order across sources. */
function compareRecords(collection: MergedCollectionSpec): (a: Record<string, unknown>, b: Record<string, unknown>) => number {
  return (a, b) => {
    if (collection.time !== undefined) {
      const timeA = textOf(a[collection.time]);
      const timeB = textOf(b[collection.time]);
      if (timeA !== null && timeB !== null && timeA !== timeB) return timeA < timeB ? 1 : -1;
      // A record without a time is not "newest": it follows the dated ones.
      if (timeA === null && timeB !== null) return 1;
      if (timeA !== null && timeB === null) return -1;
    }
    if (a.workspaceRef !== b.workspaceRef) return String(a.workspaceRef) < String(b.workspaceRef) ? -1 : 1;
    if (collection.id !== undefined) {
      const idA = textOf(a[collection.id]) ?? '';
      const idB = textOf(b[collection.id]) ?? '';
      if (idA !== idB) {
        // Match the failed-task store's last_attempt_at DESC, task_id DESC.
        const direction = collection.field === 'tasks' ? -1 : 1;
        return idA < idB ? -direction : direction;
      }
    }
    return 0;
  };
}

function toSourceEntry(outcome: SourceOutcome): SourceEntry {
  const { target } = outcome;
  return {
    workspaceRef: target.workspaceRef,
    bindingRevision: target.bindingRevision,
    workspaceName: target.name,
    workspaceHostKinds: [...target.hostKinds],
    status: outcome.status,
    at: outcome.at,
    durationMs: outcome.durationMs,
    ...(outcome.data !== undefined ? { data: outcome.data } : {}),
    ...(outcome.reason !== undefined ? { reason: outcome.reason } : {}),
    ...(outcome.message !== undefined ? { message: truncateCodePoints(outcome.message) } : {}),
    ...(outcome.nextAction !== undefined ? { nextAction: outcome.nextAction } : {}),
  };
}

/**
 * Merges what the sources answered. Pure: the fan-out below collects the
 * outcomes, this decides what they mean.
 */
export function mergeSourceOutcomes(
  spec: MergedReadSpec,
  outcomes: readonly SourceOutcome[],
  frame: { readonly asOf: string; readonly hostKind: string | null; readonly catalog: ConsoleTargetCatalog; readonly page: PageRequest | null },
): MergedAnswer {
  const sources = outcomes.map(toSourceEntry);
  const answered = outcomes.filter((outcome) => outcome.status === 'ok');
  if (answered.length === 0) {
    const unboundHost = outcomes.length === 0 && frame.hostKind !== null;
    return {
      status: unboundHost ? 404 : 503,
      payload: {
        success: false,
        error: unboundHost ? 'scope_host_unbound' : 'targets_unavailable',
        message: unboundHost
          ? 'No workspace target of this installation is bound to the requested host.'
          : 'No workspace answered this read, so nothing is shown in its place.',
        nextAction: unboundHost
          ? 'Read all hosts, or bind a workspace to that host.'
          : 'Check the reason on each source, fix what it names, then retry.',
        ...(frame.hostKind !== null ? { hostKind: frame.hostKind } : {}),
        sources: sources.map(({ data: _answered, ...entry }) => entry),
      },
    };
  }

  const merged: Record<string, unknown> = {};
  let fullPage = false;
  for (const collection of spec.collections) {
    const seen = new Set<string>();
    const records: Record<string, unknown>[] = [];
    for (const outcome of answered) {
      const sourceRecords = (outcome.data?.[collection.field] as unknown[] | undefined) ?? [];

      for (const raw of sourceRecords) {
        if (!isRecord(raw)) continue;
        const record: Record<string, unknown> = {
          workspaceRef: outcome.target.workspaceRef,
          bindingRevision: outcome.target.bindingRevision,
          workspaceName: outcome.target.name,
          workspaceHostKinds: [...outcome.target.hostKinds],
          ...raw,
        };
        // Within ONE workspace a key names one object; across two it does not.
        if (collection.id !== undefined) {
          const key = String(record[collection.id] ?? '');
          const dedupeKey = `${outcome.target.workspaceRef}\u0000${key}`;
          if (seen.has(dedupeKey)) continue;
          seen.add(dedupeKey);
        }
        records.push(record);
      }
    }
    records.sort(compareRecords(collection));
    if (spec.paged && frame.page) {
      const { offset, limit } = frame.page;
      fullPage = records.length > offset + limit;
      merged[collection.field] = records.slice(offset, offset + limit);
    } else {
      merged[collection.field] = records;
    }
  }
  for (const field of spec.sums) {
    let total: number | null = null;
    for (const outcome of answered) {
      const value = outcome.data?.[field];
      if (typeof value === 'number') total = (total ?? 0) + value;
    }
    if (total !== null) merged[field] = total;
  }
  for (const field of spec.sumMaps ?? []) {
    const total: Record<string, number> = {};
    let seen = false;
    for (const outcome of answered) {
      const value = outcome.data?.[field];
      if (!isRecord(value)) continue;
      seen = true;
      for (const [key, count] of Object.entries(value)) {
        if (isCount(count)) total[key] = (total[key] ?? 0) + count;
      }
    }
    if (seen) merged[field] = total;
  }

  const data: MergedReadData = {
    scope: 'all',
    asOf: frame.asOf,
    hostKind: frame.hostKind,
    catalogStatus: frame.catalog.status,
    bindingRevision: frame.catalog.bindingRevision,
    partial: answered.length < outcomes.length,
    read: { ok: answered.length, total: outcomes.length },
    sources: spec.paged ? sources.map(source => {
      if (!source.data || !Array.isArray(merged.tasks)) return source;
      const tasks = merged.tasks.filter(item => item.workspaceRef === source.workspaceRef);
      return { ...source, data: { ...source.data, tasks } };
    }) : sources,
    merged,
    nextCursor: spec.paged === true && frame.page !== null && fullPage && answered.length === outcomes.length ? String(frame.page.offset + frame.page.limit) : null,
  };
  return { status: 200, payload: { success: true, data } };
}

/** The page a paged read asks every source for. */
export interface PageRequest {
  readonly limit: number;
  readonly offset: number;
}

/** The route's own bounds (`routes/failed-tasks.ts`): `limit` 50 by default and at most 200, `offset` at most 1,000,000. */
const DEFAULT_PAGE_LIMIT = 50;
const MAX_PAGE_LIMIT = 200;
const MAX_PAGE_OFFSET = 1_000_000;

/**
 * `limit`/`offset` of a paged read, or null when the read is not paged. A
 * malformed bound is refused here, before any source is read — each source's
 * own route would otherwise refuse it in its own words, or not at all.
 */
export function readPageRequest(searchParams: URLSearchParams, spec: MergedReadSpec): PageRequest | null {
  if (spec.paged !== true) return null;
  const bounded = (name: string, fallback: number, max: number): number => {
    const raw = searchParams.get(name);
    const value = raw === null || raw === '' ? fallback : /^\d{1,7}$/.test(raw) ? Number(raw) : Number.NaN;
    if (!Number.isSafeInteger(value) || value < 0 || value > max) throw new RangeError(`page parameter ${name} is out of range`);
    return value;
  };
  return { limit: bounded('limit', DEFAULT_PAGE_LIMIT, MAX_PAGE_LIMIT), offset: bounded('offset', 0, MAX_PAGE_OFFSET) };
}

/** The answer one source's handler wrote. */
interface CapturedAnswer {
  readonly status: number;
  readonly body: string;
}

/**
 * An actual, unconnected ServerResponse: route handlers use the native
 * header/status lifecycle, while end captures the JSON instead of sending it.
 * Once the merged answer has left without it, a late body is dropped.
 */
class SourceCapture extends ServerResponse {
  private expired = false;
  private readonly chunks: string[] = [];
  private settle: (() => void) | null = null;
  /** Resolves when the source answered, or was given up on. */
  readonly done: Promise<void>;

  constructor(req: IncomingMessage) {
    super(req);
    this.done = new Promise<void>((resolve) => {
      this.settle = resolve;
    });
  }

  /** The merged answer is leaving without this source; what arrives later is not part of it. */
  expire(): void {
    this.expired = true;
    this.settle?.();
  }

  override end(chunk?: unknown): this {
    if (this.expired) return this;
    if (typeof chunk === 'string') this.chunks.push(chunk);
    // No socket is assigned. Finish the native response state, without
    // buffering/transmitting the captured body a second time.
    super.end();
    this.settle?.();
    return this;
  }

  answer(): CapturedAnswer | null {
    return this.writableEnded ? { status: this.statusCode, body: this.chunks.join('') } : null;
  }
}

type ParsedSourceAnswer =
  | { readonly data: Record<string, unknown> }
  | {
      readonly failure: {
        /** `error`: the workspace refused or failed; `invalid`: it answered something that is not an answer. */
        readonly kind: 'error' | 'invalid';
        readonly reason: string;
        readonly httpStatus: number;
        readonly message?: string;
        readonly nextAction?: string;
      };
    };

function parseSourceAnswer(answer: CapturedAnswer): ParsedSourceAnswer {
  const notAnAnswer = (): ParsedSourceAnswer => ({ failure: { kind: 'invalid', reason: 'source_invalid_json', httpStatus: answer.status } });
  let parsed: unknown;
  try {
    parsed = JSON.parse(answer.body);
  } catch {
    return notAnAnswer();
  }
  if (!isRecord(parsed)) return notAnAnswer();
  const { data } = parsed;
  if (answer.status !== 200 || parsed.success !== true || !isRecord(data)) {
    const message = textOf(parsed.message);
    const nextAction = textOf(parsed.nextAction);
    return {
      failure: {
        kind: 'error',
        reason: `source_error:${truncateCodePoints(textOf(parsed.error) ?? 'unknown')}`,
        httpStatus: answer.status,
        ...(message !== null ? { message } : {}),
        ...(nextAction !== null ? { nextAction } : {}),
      },
    };
  }
  return { data };
}

/** The request a source's handler sees: the same read, addressed to that one target. */
function sourceRequest(req: IncomingMessage, target: ServedTarget, {hostKind, page}: {hostKind: string | null; page: PageRequest | null}): IncomingMessage {
  const url = new URL(req.url ?? '/', 'http://console.local');
  if (page) {
    url.searchParams.set('offset', String(page.offset));
    url.searchParams.set('limit', String(page.limit));
  }
  // A host filter narrows the TARGETS and, for routes that know the parameter,
  // the records inside a workspace shared by several hosts.
  if (hostKind !== null && !url.searchParams.has('host')) url.searchParams.set('host', hostKind);
  const headers: Record<string, unknown> = { ...req.headers };
  delete headers[SCOPE_HEADER];
  delete headers[WORKSPACE_REF_HEADER];
  delete headers['x-pd-binding-revision'];
  headers[WORKSPACE_REF_HEADER] = target.workspaceRef;
  // The original request supplies everything but the address (method, socket,
  // body events); own properties shadow just those.
  return Object.create(req, { headers: { value: headers, enumerable: true }, url: { value: `${url.pathname}${url.search}`, enumerable: true } }) as IncomingMessage;
}

/**
 * Reads every readable target the scope covers, concurrently and within one
 * budget, and merges what came back. `dispatch` is the server's own request
 * handler: a source is read exactly as a single-target request reads it, and
 * a slow one is given up on — never cancelled, so its answer is dropped.
 */
export async function readAcrossTargets(input: {
  readonly req: IncomingMessage;
  readonly spec: MergedReadSpec;
  readonly catalog: ConsoleTargetCatalog;
  readonly hostKind: string | null;
  readonly dispatch: (req: IncomingMessage, res: ServerResponse) => void;
  /** The page a paged read asks every source for; null when the read is not paged. */
  readonly page: PageRequest | null;
  readonly timeoutMs?: number;
  readonly now?: () => string;
}): Promise<MergedAnswer> {
  const timeoutMs = input.timeoutMs ?? SINGLE_SOURCE_TIMEOUT_MS;
  const now = input.now ?? ((): string => new Date().toISOString());
  const covered = input.catalog.targets.filter((target) => input.hostKind === null || target.hostKinds.includes(input.hostKind));
  const settled: SourceOutcome[] = [];
  const running: Promise<void>[] = [];

  for (const target of covered) {
    const startedAt = Date.now();
    if (!target.readable) {
      settled.push({
        target,
        status: 'unavailable',
        at: now(),
        durationMs: 0,
        reason: target.reason ?? `target_${target.discoveryVerdict}`,
        nextAction: target.nextAction ?? 'Fix the binding the target list names, then refresh.',
      });
      continue;
    }
    // A bound workspace that was never initialized has no ledger: it is named,
    // not asked — the route would answer an empty list in its place.
    if (input.spec.ledger === true && !fs.existsSync(resolveStateDbPath(target.canonicalDir))) {
      settled.push({
        target,
        status: 'unavailable',
        at: now(),
        durationMs: 0,
        reason: 'ledger_missing',
        nextAction: 'This workspace was never initialized. Run pd runtime init for it, then read again.',
      });
      continue;
    }
    running.push((async (): Promise<void> => {
      const prefix: unknown[] = [];
      const needed = input.page ? input.page.offset + input.page.limit + 1 : 0;
      let total: number | undefined;
      for (;;) {
        const page = input.page ? { offset: prefix.length, limit: Math.min(MAX_PAGE_LIMIT, needed - prefix.length) } : null;
        const request = sourceRequest(input.req, target, {hostKind:input.hostKind, page});
        const capture = new SourceCapture(request);
        input.dispatch(request, capture);
        let timer: ReturnType<typeof setTimeout> | undefined;
        const budget = new Promise<void>((resolve) => {
          timer = setTimeout(resolve, Math.max(0, timeoutMs - (Date.now() - startedAt)));
        });
        await Promise.race([capture.done, budget]);
        if (timer !== undefined) clearTimeout(timer);
        const finished = (): number => Date.now() - startedAt;
        if (!capture.writableEnded) {
          capture.expire();
          console.warn(`[pd-console] all-hosts read ${input.spec.path}: source '${target.name}' did not answer within ${timeoutMs}ms; its answer, if it comes, is dropped.`);
          settled.push({ target, status: 'timeout', at: now(), durationMs: finished(), reason: 'source_timeout', nextAction: 'This workspace took too long to answer. Retry, or open it on its own.' });
          return;
        }
        const answer = capture.answer();
        if (answer === null) {
          settled.push({ target, status: 'invalid', at: now(), durationMs: finished(), reason: 'source_no_answer' });
          return;
        }
        const parsed = parseSourceAnswer(answer);
        if ('failure' in parsed) {
          settled.push({ target, status: parsed.failure.kind, at: now(), durationMs: finished(), httpStatus: parsed.failure.httpStatus, reason: parsed.failure.reason, message: parsed.failure.message, nextAction: parsed.failure.nextAction });
          return;
        }
        const violation = findSourceViolation(input.spec, parsed.data);
        if (violation !== null) {
          settled.push({ target, status: 'invalid', at: now(), durationMs: finished(), reason: violation, httpStatus: answer.status });
          return;
        }
        if (page !== null) {
          const rows = parsed.data.tasks;
          const count = parsed.data.total;
          if (!Array.isArray(rows) || typeof count !== 'number' || (total !== undefined && count !== total)
              || rows.length !== Math.min(page.limit, count - page.offset)) {
            settled.push({ target, status: 'invalid', at: now(), durationMs: finished(), reason: 'source_page_inconsistent' });
            return;
          }
          total = count;
          prefix.push(...rows);
          if (prefix.length < Math.min(needed, count)) continue;
          settled.push({ target, status: 'ok', at: now(), durationMs: finished(), data: { ...parsed.data, tasks: prefix }, httpStatus: answer.status });
          return;
        }
        settled.push({ target, status: 'ok', at: now(), durationMs: finished(), data: parsed.data, httpStatus: answer.status });
        return;
      }
    })());
  }

  await Promise.all(running);
  // Catalog order, whatever order the sources settled in.
  settled.sort((a, b) => covered.indexOf(a.target) - covered.indexOf(b.target));
  return mergeSourceOutcomes(input.spec, settled, { asOf: now(), hostKind: input.hostKind, catalog: input.catalog, page: input.page });
}
