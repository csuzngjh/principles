// @vitest-environment jsdom
/**
 * The brief reader hook next to the approval reader.
 *
 * The brief is an addition to the approval reading, never a precondition: a
 * brief that cannot be read, that failed, or that belongs to another revision
 * leaves the approval fully usable and is reported as unavailable. Any failure
 * inside the read is contained here — it must not surface as an unhandled
 * rejection (Vitest fails the run on one).
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, renderHook, waitFor } from '@testing-library/react';
import type { ApprovalReviewGuard } from '../../src/ui/utils/approval-review.js';
import type { ApprovalBrief } from '../../src/shared/owner-brief.js';
import { useApprovalBrief } from '../../src/ui/pages/focus/OwnerBrief.js';

const api = vi.hoisted(() => ({ fetchApprovalBrief: vi.fn() }));
vi.mock('../../src/ui/api.js', () => api);

const guard: ApprovalReviewGuard = { artifactState: 'present', artifactDigest: 'digest-1', approvalId: 'apr-1', artifactId: 'art-1', channel: 'prompt' };

function brief(overrides: Partial<ApprovalBrief> = {}): ApprovalBrief {
  return {
    status: 'ready', origin: 'generated', approvalId: 'apr-1', artifactId: 'art-1', channel: 'prompt', principleId: 'principle-1',
    artifactDigest: 'digest-1', receipt: 'r',
    claim: { text: '改文件前先备份。', sources: ['改文件前先备份。'] },
    event: { text: '助手直接覆盖了文件。', sources: ['助手直接覆盖了文件。'] },
    points: [], risks: [], execution: '不会强制拦截。', unknowns: [], gate: 'none', recommendation: 'none', reason: '',
    ...overrides,
  };
}

const settle = async (): Promise<void> => { await new Promise((resolve) => setTimeout(resolve, 0)); };

afterEach(() => {
  cleanup();
  vi.resetAllMocks();
});

describe('useApprovalBrief', () => {
  it('shows a brief that is bound to the exact approval version being read', async () => {
    api.fetchApprovalBrief.mockResolvedValue({ success: true, data: brief() });
    const { result } = renderHook(() => useApprovalBrief(guard, 'principle-1'));
    await waitFor(() => expect(result.current.data?.receipt).toBe('r'));
    expect(result.current.unavailable).toBe(false);
  });

  it('never shows a brief that belongs to another revision, artifact or principle', async () => {
    api.fetchApprovalBrief.mockResolvedValue({ success: true, data: brief({ artifactDigest: 'digest-of-another-version' }) });
    const { result } = renderHook(() => useApprovalBrief(guard, 'principle-1'));
    await waitFor(() => expect(api.fetchApprovalBrief).toHaveBeenCalled());
    await settle();
    expect(result.current.data).toBeNull();
    expect(result.current.unavailable).toBe(true);
  });

  it('a read that throws is contained: the brief is unavailable, nothing is rejected', async () => {
    api.fetchApprovalBrief.mockImplementation(() => { throw new Error('No "fetchApprovalBrief" export is defined on the mock'); });
    const { result } = renderHook(() => useApprovalBrief(guard, 'principle-1'));
    await waitFor(() => expect(result.current.unavailable).toBe(true));
    expect(result.current.data).toBeNull();
  });

  it('a failed response is unavailable, not an empty brief', async () => {
    api.fetchApprovalBrief.mockResolvedValue({ success: false, status: 503, error: 'brief_unavailable' });
    const { result } = renderHook(() => useApprovalBrief(guard, 'principle-1'));
    await waitFor(() => expect(result.current.unavailable).toBe(true));
    expect(result.current.data).toBeNull();
  });

  it('a switched-off brief is neither shown nor reported as a problem', async () => {
    api.fetchApprovalBrief.mockResolvedValue({ success: true, data: { status: 'off' } });
    const { result } = renderHook(() => useApprovalBrief(guard, 'principle-1'));
    await waitFor(() => expect(api.fetchApprovalBrief).toHaveBeenCalled());
    await settle();
    expect(result.current.data).toBeNull();
    expect(result.current.unavailable).toBe(false);
  });

  it('asks nothing while there is no readable approval version', () => {
    const { result } = renderHook(() => useApprovalBrief(undefined, 'principle-1'));
    expect(api.fetchApprovalBrief).not.toHaveBeenCalled();
    expect(result.current.data).toBeNull();
    expect(result.current.unavailable).toBe(false);
  });
});
