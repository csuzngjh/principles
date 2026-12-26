import { useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { approveApproval, fetchApprovalReview } from '../../api.js';
import type { ApprovalReviewData } from '../../utils/approval-review.js';

/** Reconstruct the one action from the saved receipt after a full reload. */
export function InitialShadowContinuation({ approvalId, locked, initialReview, onResolved }: {
  approvalId: string;
  locked: boolean;
  initialReview?: ApprovalReviewData;
  onResolved?: (message: string) => void;
}) {
  const { t } = useTranslation();
  const [review, setReview] = useState(initialReview ?? null);
  const [loading, setLoading] = useState(initialReview === undefined);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<'started' | 'failed'>();
  const working = useRef(false);
  useEffect(() => {
    if (initialReview !== undefined) { setReview(initialReview); return; }
    let active = true;
    void fetchApprovalReview(approvalId).then(result => {
      if (active) { setReview(result.success ? result.data : null); setLoading(false); }
    }, () => { if (active) { setReview(null); setLoading(false); } });
    return () => { active = false; };
  }, [approvalId, initialReview]);

  const canContinue = review?.initialShadowPending === true || review?.initialPromptPending === true;
  const [startedPrompt, setStartedPrompt] = useState(false);
  const prompt = review?.initialPromptPending === true || startedPrompt;

  async function start() {
    if (locked || working.current || !canContinue || !review
      || review.expectedReview.approvalId !== approvalId) return;
    working.current = true;
    setBusy(true);
    setMessage(undefined);
    try {
      // Do not pass the prompt-preview host selector. The server rechecks the
      // original held-out host, approved artifact and current Owner.
      const result = await approveApproval(approvalId, undefined, { expectedReview: review.expectedReview, retryActivation: true });
      setMessage(result.success ? 'started' : 'failed');
      if (result.success) { setStartedPrompt(prompt); setReview(null); onResolved?.(t(prompt ? 'pages.focus.workbench.initialPromptStarted' : 'pages.focus.workbench.initialShadowStarted')); }
      else {
        const latest = await fetchApprovalReview(approvalId);
        setReview(latest.success ? latest.data : null);
      }
    } catch {
      setMessage('failed');
    } finally {
      working.current = false;
      setBusy(false);
    }
  }

  if (!canContinue && message === undefined) {
    return initialReview === undefined ? <p role="status">{t(loading ? 'pages.focus.workbench.loading' : 'pages.focus.workbench.notCurrentBody')}</p> : null;
  }
  return <section className="judgment-panel">
    {canContinue && message === undefined
      && <p role="status">{t(prompt ? 'pages.focus.workbench.initialPromptPending' : 'pages.focus.workbench.initialShadowPending')}</p>}
    {message !== undefined && <p role={message === 'failed' ? 'alert' : 'status'}>
      {t(prompt ? message === 'started' ? 'pages.focus.workbench.initialPromptStarted' : 'pages.focus.workbench.initialPromptFailed'
        : message === 'started' ? 'pages.focus.workbench.initialShadowStarted' : 'pages.focus.workbench.initialShadowFailed')}
    </p>}
    {canContinue && !locked && <button type="button" className="reflection-link"
      disabled={busy} onClick={() => { void start(); }}>{t(prompt ? 'pages.focus.workbench.initialPromptContinue' : 'pages.focus.workbench.initialShadowContinue')}</button>}
  </section>;
}
