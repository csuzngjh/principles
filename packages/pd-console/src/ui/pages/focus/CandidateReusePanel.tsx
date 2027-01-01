import { useEffect, useState, useCallback, useRef } from 'react';
import { useSearchParams } from 'react-router-dom';
import { toast } from 'sonner';
import {
  fetchCandidateReuseQueue,
  decideCandidateReuse,
  type CandidateReuseQueueItemData,
  type CandidateReuseQueueUnavailableEntry,
} from '../../api.js';

export interface CandidateReuseQueueStateSummary {
  readonly count: number;
  readonly loading: boolean;
  readonly error: string | null;
  readonly unavailableCount: number;
}

export interface CandidateReusePanelProps {
  readonly onChanged?: () => void;
  readonly onStateChange?: (state: CandidateReuseQueueStateSummary) => void;
  readonly actionsLockedReason?: string | null;
}

/**
 * Ordinary-user operation loop for `reuse_pending_owner` candidates
 * (SPEC-PD-EVIDENCE-RECOVERY-001 Round 2 #8).
 *
 * Shows system recommendation rationale, selectable matching principles (zero
 * internal ID entry), and concrete Reuse / Create / Defer actions with explicit
 * impact descriptions.
 */
export function CandidateReusePanel({ onChanged, onStateChange, actionsLockedReason }: CandidateReusePanelProps) {
  const [searchParams] = useSearchParams();
  const dispositionParam = searchParams.get('disposition') ?? '';
  const targetCandidateId = dispositionParam.startsWith('candidate/')
    ? dispositionParam.slice('candidate/'.length)
    : dispositionParam;

  const [items, setItems] = useState<readonly CandidateReuseQueueItemData[]>([]);
  const [deferred, setDeferred] = useState(false);
  const [activeTotal, setActiveTotal] = useState(0);
  const [deferredTotal, setDeferredTotal] = useState(0);
  const requestId = useRef(0);
  const [total, setTotal] = useState(0);
  const [hasMore, setHasMore] = useState(false);
  const [loading, setLoading] = useState(true);
  const [loadingMore, setLoadingMore] = useState(false);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [unavailable, setUnavailable] = useState<readonly CandidateReuseQueueUnavailableEntry[]>([]);
  const [selectedByCandidate, setSelectedByCandidate] = useState<Record<string, string>>({});
  const [busyKey, setBusyKey] = useState<string | null>(null);

  const load = useCallback(async (offset = 0, append = false) => {
    const id = ++requestId.current;
    if (append) setLoadingMore(true);
    else setLoading(true);
    try {
      const res = await fetchCandidateReuseQueue({ offset, deferred, target: targetCandidateId });
      if (requestId.current !== id) return;
      if (res.success) {
        const page = res.data;
        setLoadError(null);
        setUnavailable(page.unavailable);
        setActiveTotal(page.activeTotal);
        setDeferredTotal(page.deferredTotal);
        setTotal(page.total);
        setHasMore(page.hasMore);
        setItems((prev) => (append ? [...prev, ...page.items] : page.items));
        setSelectedByCandidate((prev) => {
          const next = { ...prev };
          for (const item of page.items) {
            if (!next[item.candidateId] && item.matches.length > 0) {
              next[item.candidateId] = item.matches[0]!.principleId;
            }
          }
          return next;
        });
      } else {
        setLoadError(res.error || '复用待办队列读取失败，请重试。');
      }
    } catch (err: unknown) {
      if (requestId.current !== id) return;
      setLoadError(err instanceof Error ? err.message : '复用待办队列读取失败，请重试。');
    } finally {
      if (requestId.current === id) {
        setLoadingMore(false);
        setLoading(false);
      }
    }
  }, [deferred, targetCandidateId]);

  useEffect(() => {
    setDeferred(false);
  }, [targetCandidateId]);

  useEffect(() => {
    void load(0, false);
    return () => { requestId.current += 1; };
  }, [load]);

  useEffect(() => {
    onStateChange?.({
      count: activeTotal,
      loading,
      error: loadError,
      unavailableCount: unavailable.length,
    });
  }, [activeTotal, loading, loadError, unavailable.length, onStateChange]);

  useEffect(() => {
    if (!targetCandidateId || loading) return;
    const el = document.querySelector(`[data-testid="candidate-reuse-card-${CSS.escape(targetCandidateId)}"]`);
    if (el && typeof el.scrollIntoView === 'function') {
      el.scrollIntoView({ behavior: 'smooth', block: 'center' });
    }
  }, [targetCandidateId, loading, items.length]);

  useEffect(() => {
    if (loading || loadingMore || busyKey || !items.some(item => item.recommendedAction === 'unavailable')) return;
    const timer = window.setTimeout(() => { void load(); }, 60000);
    return () => window.clearTimeout(timer);
  }, [items, loading, loadingMore, busyKey, load]);

  if (loading) return null;
  if (!deferred && deferredTotal === 0 && items.length === 0 && loadError === null && unavailable.length === 0) return null;

  async function submit(item: CandidateReuseQueueItemData, action: 'reuse' | 'create' | 'defer') {
    const selectedPrincipleId = selectedByCandidate[item.candidateId] ?? item.matches[0]?.principleId;
    if (action === 'reuse' && !selectedPrincipleId) {
      toast.error('请先选择一条要复用的已有原则。');
      return;
    }
    setBusyKey(`${item.candidateId}:${action}`);
    try {
      const res = await decideCandidateReuse(item.candidateId, {
        action,
        ...(action === 'reuse' ? { selectedPrincipleId } : {}),
      });
      if (!res.success) {
        toast.error(res.error ?? '操作未能完成，请刷新后重试。');
        return;
      }
      toast.success(
        action === 'reuse'
          ? '已合并到所选原则。'
          : action === 'create'
            ? '已创建为新原则并进入后续流程。'
            : '已移入暂缓列表，可随时继续处理。',
      );
      await load();
      onChanged?.();
    } finally {
      setBusyKey(null);
    }
  }

  return (
    <section
      aria-label="需要你决定是否复用的原则建议"
      data-testid="candidate-reuse-panel"
      className="mb-7 space-y-3"
    >
      <div className="flex items-baseline justify-between gap-2">
        <h2 className="text-reading font-medium text-ink">
          {deferred ? '已暂缓的建议' : '原则合并与新建决定'}（{total > items.length ? `${items.length}/${total}` : items.length}）
        </h2>
        {(deferred || deferredTotal > 0) && (
          <button type="button" disabled={busyKey !== null || loadingMore}
            className="text-caption font-medium text-gov hover:underline"
            onClick={() => setDeferred(!deferred)}>
            {deferred ? `返回待办（${activeTotal}）` : `查看已暂缓（${deferredTotal}）`}
          </button>
        )}
      </div>

      {loadError !== null && (
        <div
          role="alert"
          data-testid="candidate-reuse-error"
          className="rounded-[6px] border border-amber bg-panel p-3 text-caption text-amber flex items-center justify-between gap-3"
        >
          <span>复用待办读取失败：{loadError}</span>
          <button
            type="button"
            onClick={() => void load(0, false)}
            className="shrink-0 rounded-[4px] border border-amber px-2.5 py-1 text-caption font-medium text-ink"
          >
            重试
          </button>
        </div>
      )}

      {unavailable.length > 0 && (
        <div
          role="status"
          data-testid="candidate-reuse-unavailable"
          className="rounded-[6px] border border-amber bg-panel p-3 text-caption text-amber flex items-center justify-between gap-3"
        >
          <span>部分数据源暂不可读（{unavailable.map((u) => `${u.source}: ${u.reason}`).join('；')}），当前列表可能不完整。</span>
          <button
            type="button"
            onClick={() => void load(0, false)}
            className="shrink-0 rounded-[4px] border border-amber px-2.5 py-1 text-caption font-medium text-ink"
          >
            重新读取
          </button>
        </div>
      )}

      {items.map((item) => {
        const chosenId = selectedByCandidate[item.candidateId] ?? item.matches[0]?.principleId ?? '';
        const locked = Boolean(actionsLockedReason);
        const isTargeted = targetCandidateId.length > 0 && targetCandidateId === item.candidateId;
        return (
          <article
            key={item.candidateId}
            data-testid={`candidate-reuse-card-${item.candidateId}`}
            className={`rounded-[6px] border bg-panel p-4 space-y-3 ${isTargeted ? 'border-gov ring-1 ring-gov' : 'border-line'}`}
          >
            <div className="flex items-start justify-between gap-3">
              <div>
                <h3 className="text-[14px] font-medium text-ink leading-snug">{item.title}</h3>
                <p className="mt-1 text-body text-ink-2 leading-relaxed">{item.description}</p>
              </div>
              {item.deferredAt && (
                <span className="shrink-0 rounded-[3px] border border-line px-2 py-0.5 text-caption text-ink-3">
                  已暂缓
                </span>
              )}
            </div>

            <div className="rounded-[4px] border border-line bg-surface-2 px-3 py-2 text-caption text-ink-2">
              <span className="font-medium text-ink">
                {item.recommendedAction === 'unavailable' ? '暂时无法比较' : item.recommendedAction === 'reuse' ? '建议复用已有原则' : '建议新建为独立原则'}
              </span>
              <span className="ml-2">{item.recommendationRationale}</span>
            </div>

            {item.matches.length > 0 && (
              <div className="space-y-1.5">
                <div className="text-caption font-medium text-ink-3">可选的相似已有原则</div>
                {item.matches.map((m) => (
                  <label
                    key={m.principleId}
                    className={`flex items-start gap-2 rounded-[4px] border px-3 py-2 text-caption cursor-pointer ${
                      chosenId === m.principleId ? 'border-gov bg-gov/5' : 'border-line bg-surface'
                    }`}
                  >
                    <input
                      type="radio"
                      name={`reuse-target-${item.candidateId}`}
                      checked={chosenId === m.principleId}
                      onChange={() => setSelectedByCandidate((prev) => ({ ...prev, [item.candidateId]: m.principleId }))}
                      className="mt-0.5"
                    />
                    <span className="flex-1 text-ink-2">
                      <span className="text-ink font-medium">{m.text}</span>
                      <span className="ml-2 text-ink-4">匹配度 {Math.round(m.score * 100)}%</span>
                    </span>
                  </label>
                ))}
              </div>
            )}

            <div className="grid gap-1 text-[12px] text-ink-3">
              <div>· <strong>复用原则</strong>：{item.impacts.reuse}</div>
              <div>· <strong>新建原则</strong>：{item.impacts.create}</div>
              <div>· <strong>暂缓处理</strong>：{item.impacts.defer}</div>
            </div>

            {actionsLockedReason && (
              <p className="text-caption text-amber">{actionsLockedReason}</p>
            )}

            <div className="flex flex-wrap items-center gap-2 pt-1">
              {item.matches.length > 0 && (
                <button
                  type="button"
                  disabled={locked || busyKey !== null}
                  onClick={() => void submit(item, 'reuse')}
                  className="rounded-[4px] border border-gov bg-gov px-3 py-1.5 text-caption font-medium text-paper disabled:opacity-50"
                >
                  {busyKey === `${item.candidateId}:reuse` ? '处理中…' : '复用所选原则'}
                </button>
              )}
              <button
                type="button"
                disabled={locked || busyKey !== null || item.recommendedAction === 'unavailable'}
                onClick={() => void submit(item, 'create')}
                className="rounded-[4px] border border-line bg-surface px-3 py-1.5 text-caption font-medium text-ink hover:border-gov disabled:opacity-50"
              >
                {busyKey === `${item.candidateId}:create` ? '处理中…' : '新建为独立原则'}
              </button>
              {!deferred && <button
                type="button"
                disabled={locked || busyKey !== null}
                onClick={() => void submit(item, 'defer')}
                className="rounded-[4px] border border-line bg-transparent px-3 py-1.5 text-caption text-ink-3 hover:text-ink disabled:opacity-50"
              >
                {busyKey === `${item.candidateId}:defer` ? '处理中…' : '暂缓处理'}
              </button>}
            </div>
          </article>
        );
      })}
      {hasMore && (
        <div className="pt-1">
          <button
            type="button"
            data-testid="candidate-reuse-load-more"
            disabled={loadingMore}
            onClick={() => void load(items.length, true)}
            className="rounded-[4px] border border-line bg-surface px-3 py-1.5 text-caption text-ink hover:border-gov disabled:opacity-50"
          >
            {loadingMore ? '正在加载更多...' : `加载更多（剩余 ${Math.max(0, total - items.length)} 项）`}
          </button>
        </div>
      )}
    </section>
  );
}
