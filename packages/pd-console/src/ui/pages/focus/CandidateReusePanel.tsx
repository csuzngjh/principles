import { useEffect, useState, useCallback } from 'react';
import { toast } from 'sonner';
import {
  fetchCandidateReuseQueue,
  decideCandidateReuse,
  type CandidateReuseQueueItemData,
} from '../../api.js';

export interface CandidateReusePanelProps {
  readonly onChanged?: () => void;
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
export function CandidateReusePanel({ onChanged, actionsLockedReason }: CandidateReusePanelProps) {
  const [items, setItems] = useState<readonly CandidateReuseQueueItemData[]>([]);
  const [loading, setLoading] = useState(true);
  const [selectedByCandidate, setSelectedByCandidate] = useState<Record<string, string>>({});
  const [busyKey, setBusyKey] = useState<string | null>(null);

  const load = useCallback(async () => {
    setLoading(true);
    try {
      const res = await fetchCandidateReuseQueue();
      if (res.success && res.data) {
        setItems(res.data.items);
        setSelectedByCandidate((prev) => {
          const next = { ...prev };
          for (const item of res.data!.items) {
            if (!next[item.candidateId] && item.matches.length > 0) {
              next[item.candidateId] = item.matches[0]!.principleId;
            }
          }
          return next;
        });
      }
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  if (loading || items.length === 0) return null;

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
            : '已暂缓处理，保留在待办列表中。',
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
          原则合并与新建决定（{items.length}）
        </h2>
        <span className="text-caption text-ink-3">
          仅展示真正需要你判断“复用还是新建”的建议；系统等待中的记录不会打扰你。
        </span>
      </div>

      {items.map((item) => {
        const chosenId = selectedByCandidate[item.candidateId] ?? item.matches[0]?.principleId ?? '';
        const locked = Boolean(actionsLockedReason);
        return (
          <article
            key={item.candidateId}
            data-testid={`candidate-reuse-card-${item.candidateId}`}
            className="rounded-[6px] border border-line bg-panel p-4 space-y-3"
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
                系统建议：{item.recommendedAction === 'reuse' ? '复用已有原则' : '新建为独立原则'}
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
                disabled={locked || busyKey !== null}
                onClick={() => void submit(item, 'create')}
                className="rounded-[4px] border border-line bg-surface px-3 py-1.5 text-caption font-medium text-ink hover:border-gov disabled:opacity-50"
              >
                {busyKey === `${item.candidateId}:create` ? '处理中…' : '新建为独立原则'}
              </button>
              <button
                type="button"
                disabled={busyKey !== null}
                onClick={() => void submit(item, 'defer')}
                className="rounded-[4px] border border-line bg-transparent px-3 py-1.5 text-caption text-ink-3 hover:text-ink disabled:opacity-50"
              >
                {busyKey === `${item.candidateId}:defer` ? '处理中…' : '暂缓处理'}
              </button>
            </div>
          </article>
        );
      })}
    </section>
  );
}
