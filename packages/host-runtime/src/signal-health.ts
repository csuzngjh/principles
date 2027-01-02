/**
 * PRI-788 G4: 纠正信号检测健康度产物。
 *
 * 背景：检测器停摆 5 天 409 次失败只进 7 天滚动的 SYSTEM log（ERR-101 家族），
 * Owner 无从发现。本模块把检测链路的关键计数/时间戳原子写入
 * `<workspace>/.state/signal-health.json`，供 `pd config doctor` 呈现。
 *
 * 契约：
 *  - 当日计数（stage1Strong/stage2Confirmed/stage2Queued/stage2Dropped/
 *    stage2Invocations/stage2BatchSkipped/stage2DiscoverySkipped）在跨日首次写入时归零；
 *    时间戳字段为绝对 ISO 值。
 *  - 写失败绝不抛出（健康度是旁路观测，不阻塞检测管线）——通知宿主的可选错误处理（rc-9）。
 *  - 文件缺失/损坏按默认值重建，读取方（doctor）自行 unknown 呈现。
 *  - AUDIT-P2-02：stage2Invocations/stage2BatchSkipped 为新增字段，升级前的
 *    旧文件缺这两个键仍合法（读作 0）；写路径始终写入完整新格式。
 *  - 所有 I/O 路径先经 guardWorkspaceLeak：测试里 mock 的 '/fake/state' 在
 *    Windows 会被 resolve 成盘根 D:\fake\state，必须和其它 I/O 入口一样重定向
 *    到 os.tmpdir()，否则每次跑测试都在文件系统根重建目录（含 mkdir）。
 */
import * as fs from 'fs';
import * as path from 'path';
import { atomicWriteFileSync } from './atomic-write-file.js';
import { guardWorkspaceLeak } from '@principles/core/runtime/store/workspace-leak-guard';

const SIGNAL_HEALTH_FILE = 'signal-health.json';

const CORRECTION_OBSERVER_HOSTS = ['openclaw', 'codex', 'workbuddy'] as const;
export type CorrectionObserverHostKind = typeof CORRECTION_OBSERVER_HOSTS[number];
type ObserverInputDigests = Partial<Record<CorrectionObserverHostKind, string>>;
const OBSERVER_FAILURE_CODES = ['configuration_error','trajectory_read_failed','keyword_store_failed','model_dispatch_failed','model_timeout','model_output_invalid','model_output_truncated'] as const;
export type ObserverFailureCode = typeof OBSERVER_FAILURE_CODES[number];
type ObserverFailureCodes = Partial<Record<CorrectionObserverHostKind,ObserverFailureCode>>;
const OBSERVER_RETRY_MAX_ATTEMPTS = 5;
export interface ObserverRetryReceipt { readonly failedAt: string; readonly attempts: number }
type ObserverRetryReceipts = Partial<Record<CorrectionObserverHostKind,ObserverRetryReceipt>>;
function parseObserverRetryReceipts(value:unknown):ObserverRetryReceipts | undefined {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return undefined;
  const row = value as Record<string,unknown>;
  const result:ObserverRetryReceipts = {};
  for (const host of CORRECTION_OBSERVER_HOSTS) {
    const item = row[host];
    if (typeof item !== 'object' || item === null || Array.isArray(item)) continue;
    const {failedAt,attempts} = item as Record<string,unknown>;
    if (typeof failedAt === 'string' && Number.isFinite(Date.parse(failedAt))
        && typeof attempts === 'number' && Number.isSafeInteger(attempts)
        && attempts >= 1 && attempts <= OBSERVER_RETRY_MAX_ATTEMPTS) result[host] = {failedAt,attempts};
  }
  return Object.keys(result).length === 0 ? undefined : result;
}
/** Bounded 2, 4, 8, 16, 30-minute exponential backoff. */
export function correctionObserverRetryDelayMs(attempts:number):number {
  return Math.min(30,2 ** Math.max(1,Math.min(OBSERVER_RETRY_MAX_ATTEMPTS,attempts))) * 60_000;
}
export function nextCorrectionObserverRetryReceipt(previous:ObserverRetryReceipt | undefined, now:Date):ObserverRetryReceipt {
  return {failedAt:now.toISOString(),attempts:Math.min(OBSERVER_RETRY_MAX_ATTEMPTS,(previous?.attempts ?? 0)+1)};
}

function parseObserverFailureCodes(value:unknown):ObserverFailureCodes | undefined {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return undefined;
  const row = value as Record<string,unknown>;
  const result:ObserverFailureCodes = {};
  for (const host of CORRECTION_OBSERVER_HOSTS) {
    const candidate = row[host];
    if (typeof candidate === 'string' && (OBSERVER_FAILURE_CODES as readonly string[]).includes(candidate)) result[host] = candidate as ObserverFailureCode;
  }
  return Object.keys(result).length === 0 ? undefined : result;
}

function parseObserverInputDigests(value: unknown): ObserverInputDigests | undefined {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return undefined;
  const state = value as Record<string, unknown>;
  const digests: ObserverInputDigests = {};
  for (const hostKind of CORRECTION_OBSERVER_HOSTS) {
    const digest = Object.hasOwn(state, hostKind) ? state[hostKind] : undefined;
    if (typeof digest === 'string' && /^[a-f0-9]{64}$/.test(digest)) digests[hostKind] = digest;
  }
  return Object.keys(digests).length > 0 ? digests : undefined;
}


export interface SignalHealthState {
  /** 当日计数：跨日首写归零 */
  stage1Strong: number;
  stage2Confirmed: number;
  stage2Queued: number;
  stage2Dropped: number;
  /**
   * AUDIT-P2-02 (2026-10-21): 当日实际发起的 Stage2 LLM 分类调用次数
   * （realtime detectAsyncAndRoute + 批量确认 confirmPendingSignal 都算——
   * 两者都是花同一个 signal classifier 的钱）。计数时点：真正发起 classifier
   * 调用前；降级/空队列/未配置不计数。跨日归零；旧文件缺失按 0 读。
   */
  stage2Invocations: number;
  /**
   * AUDIT-P2-02 (2026-10-21): 当日因分类器不可用被整批跳过的批量确认次数。
   * 只在「队列非空但 classifier 解析失败」时 +1（空队列不计数——没有工作被
   * 跳过）。让 Owner 能区分「没检测到信号 / 没调用模型 / 队列没被消费」。
   * 跨日归零；旧文件缺失按 0 读。
   */
  stage2BatchSkipped: number;
  /**
   * 零命中「发现」调用被每小时配额挡下的次数（AUDIT-P2-03 性能整改）。
   * 它回答「有多少普通消息本来要送去分类、被预算拦住了」——没有这个计数，
   * 调用量下降就无法与「检测失效」区分。跨日归零；旧文件缺失按 0 读。
   */
  stage2DiscoverySkipped: number;
  /** 最近一次刷新的队列深度（非计数） */
  pendingCount: number;
  lastStage2SuccessAt: string | null;
  /** The shared cooldown clock, not an input watermark. */
  observerLastSuccessAt: string | null;
  /** One digest per host of its last successfully processed, bounded input. No transcript text. */
  observerInputDigests?: ObserverInputDigests;
  /** Host-scoped latest failure category, never model output or an exception string. */
  observerLastFailureCodes?: ObserverFailureCodes;
  /** Per-host failed dispatch/write retry receipt, independent of other hosts. */
  observerRetryReceipts?: ObserverRetryReceipts;
  /** observer 周期连续失败次数（成功即归零） */
  observerConsecutiveFailures: number;
  /** 归零基准日（YYYY-MM-DD） */
  day: string;
  updatedAt: string;
}

function defaultState(now: Date): SignalHealthState {
  return {
    stage1Strong: 0,
    stage2Confirmed: 0,
    stage2Queued: 0,
    stage2Dropped: 0,
    stage2Invocations: 0,
    stage2BatchSkipped: 0,
    stage2DiscoverySkipped: 0,
    pendingCount: 0,
    lastStage2SuccessAt: null,
    observerLastSuccessAt: null,
    observerConsecutiveFailures: 0,
    day: now.toISOString().slice(0, 10),
    updatedAt: now.toISOString(),
  };
}

function healthFilePath(stateDir: string): string {
  return path.join(stateDir, SIGNAL_HEALTH_FILE);
}

/**
 * 结构校验 + 解析：只接受带全部必需数值/字符串字段的对象（ERR-001/ERR-013），
 * 并逐字段构造出完整的 SignalHealthState。
 * 用 Object.hasOwn + typeof 做运行时收窄，避免 `in` 命中原型链、
 * 也避免 `as` 把未校验数据直接断言成领域类型。
 *
 * AUDIT-P2-02 向后兼容规则：stage2Invocations / stage2BatchSkipped 是新增
 * 字段——升级前的旧健康文件没有它们，必须照常解析（缺省读作 0），
 * 否则升级会让 doctor 从「有计数」退化成 unknown。字段存在时仍必须是 number。
 */
function parseSignalHealthState(value: unknown): SignalHealthState | null {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return null;
  }
  const obj = value as Record<string, unknown>;
  const requiredNum = (key: string): number | null => {
    if (!Object.hasOwn(obj, key)) return null;
    const v = obj[key];
    return typeof v === 'number' ? v : null;
  };
  const optionalNum = (key: string): number => {
    const v = obj[key];
    return typeof v === 'number' ? v : 0;
  };
  const optionalStr = (key: string): string | null => {
    const v = obj[key];
    return typeof v === 'string' ? v : null;
  };
  const stage1Strong = requiredNum('stage1Strong');
  const stage2Confirmed = requiredNum('stage2Confirmed');
  const stage2Queued = requiredNum('stage2Queued');
  const stage2Dropped = requiredNum('stage2Dropped');
  const pendingCount = requiredNum('pendingCount');
  const observerConsecutiveFailures = requiredNum('observerConsecutiveFailures');
  const day = optionalStr('day');
  const updatedAt = optionalStr('updatedAt');
  if (
    stage1Strong === null || stage2Confirmed === null || stage2Queued === null ||
    stage2Dropped === null || pendingCount === null || observerConsecutiveFailures === null ||
    day === null || updatedAt === null
  ) {
    return null;
  }
  // 新字段存在但非数值 → 视为损坏（与旧必需字段同一纪律）。
  if (Object.hasOwn(obj, 'stage2Invocations') && typeof obj.stage2Invocations !== 'number') return null;
  if (Object.hasOwn(obj, 'stage2BatchSkipped') && typeof obj.stage2BatchSkipped !== 'number') return null;
  if (Object.hasOwn(obj, 'stage2DiscoverySkipped') && typeof obj.stage2DiscoverySkipped !== 'number') return null;
  const digests = parseObserverInputDigests(obj.observerInputDigests);
  const failures = parseObserverFailureCodes(obj.observerLastFailureCodes);
  const retries = parseObserverRetryReceipts(obj.observerRetryReceipts);
  return {
    stage1Strong,
    stage2Confirmed,
    stage2Queued,
    stage2Dropped,
    stage2Invocations: optionalNum('stage2Invocations'),
    stage2BatchSkipped: optionalNum('stage2BatchSkipped'),
    stage2DiscoverySkipped: optionalNum('stage2DiscoverySkipped'),
    pendingCount,
    lastStage2SuccessAt: optionalStr('lastStage2SuccessAt'),
    observerLastSuccessAt: optionalStr('observerLastSuccessAt'),
    ...(digests === undefined ? {} : { observerInputDigests: digests }),
    ...(failures === undefined ? {} : {observerLastFailureCodes:failures}),
    ...(retries === undefined ? {} : {observerRetryReceipts:retries}),
    observerConsecutiveFailures,
    day,
    updatedAt,
  };
}

function loadState(stateDir: string, now: Date): SignalHealthState {
  try {
    const raw = fs.readFileSync(healthFilePath(stateDir), 'utf-8');
    const parsed: unknown = JSON.parse(raw);
    const state = parseSignalHealthState(parsed);
    if (state) {
      const today = now.toISOString().slice(0, 10);
      if (state.day !== today) {
        // 跨日：当日计数归零（含 AUDIT-P2-02 新增计数），时间戳与失败计数保留
        return {
          ...state,
          stage1Strong: 0,
          stage2Confirmed: 0,
          stage2Queued: 0,
          stage2Dropped: 0,
          stage2Invocations: 0,
          stage2BatchSkipped: 0,
          stage2DiscoverySkipped: 0,
          day: today,
        };
      }
      return state;
    }
  } catch {
    // 缺失/损坏 → 重建默认值（doctor 侧以 updatedAt/字段存在性呈现 unknown）
  }
  return defaultState(now);
}

/**
 * 读健康状态（doctor 用）。文件缺失/损坏返回 null，由读取方呈现 unknown。
 * 旧格式（无 AUDIT-P2-02 新增计数字段）照常解析，缺省字段读作 0。
 */
export function readSignalHealth(stateDir: string): SignalHealthState | null {
  try {
    const raw = fs.readFileSync(healthFilePath(guardWorkspaceLeak(stateDir)), 'utf-8');
    const parsed: unknown = JSON.parse(raw);
    return parseSignalHealthState(parsed);
  } catch {
    return null;
  }
}

/**
 * 原子更新健康状态。mutator 收到当前状态（已做跨日归零），就地修改后写回。
 * 任何失败都不抛出——旁路观测不阻塞检测管线。
 */
export type SignalHealthWriteError = (workspaceDir: string, error: unknown) => void;

export function updateSignalHealth(
  stateDir: string,
  mutate: (state: SignalHealthState) => void,
  onError?: SignalHealthWriteError,
): void {
  // Guard BEFORE the mkdir — a leaked '/fake/state' must not recreate
  // D:\fake\state on Windows. loadState / healthFilePath receive the same
  // guarded dir, so read and write always agree on one location.
  const safeStateDir = guardWorkspaceLeak(stateDir);
  try {
    const now = new Date();
    const state = loadState(safeStateDir, now);
    mutate(state);
    state.updatedAt = now.toISOString();
    state.day = now.toISOString().slice(0, 10);
    fs.mkdirSync(safeStateDir, { recursive: true });
    atomicWriteFileSync(healthFilePath(safeStateDir), JSON.stringify(state, null, 2));
  } catch (err) {
    // Without a concrete workspace, do not write an audit line to cwd.
    // Reporting is best-effort too: an optional host callback cannot block detection.
    if (safeStateDir) {
      try {
        onError?.(path.dirname(safeStateDir), err);
      } catch {
        // The health write has already failed; keep the side channel non-blocking.
      }
    }
  }
}
