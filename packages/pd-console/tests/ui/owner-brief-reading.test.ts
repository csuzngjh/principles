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
import { cleanup, fireEvent, render, renderHook, screen, waitFor, within } from '@testing-library/react';
import { createElement } from 'react';
import { MemoryRouter } from 'react-router-dom';
import { ApprovalSubjectReading } from '../../src/ui/pages/focus/ApprovalSubjectReading.js';
import type { ApprovalReviewGuard } from '../../src/ui/utils/approval-review.js';
import type { ApprovalBrief } from '../../src/shared/owner-brief.js';
import { OwnerBrief, useApprovalBrief } from '../../src/ui/pages/focus/OwnerBrief.js';

const api = vi.hoisted(() => ({ fetchApprovalBrief: vi.fn(), fetchApprovalReview: vi.fn(), fetchOwnerDecisionView: vi.fn(),
  approveApproval: vi.fn(), rejectApproval: vi.fn(), editApproval: vi.fn(), fetchAllActivations: vi.fn() }));
vi.mock('../../src/ui/api.js', () => api);
vi.mock('react-i18next', () => ({ useTranslation: () => ({
  t: (key:string, options?:{count?:number;defaultValue?:string}) => options?.count === undefined ? (options?.defaultValue ?? key) : `${key}:${options.count}`,
  i18n: { language:'zh-CN' },
}) }));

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

// Synthetic shape mirrors the long deterministic fallback, never saved user text.
const longEvent = '助手在准备提交前没有先查看现有材料。'.repeat(12);
const longRisks = Array.from({length:13}, (_,i) => ({text:`风险 ${i+1}：`+'需核对现有行为与适用范围。'.repeat(14),
  high:i === 3 || i === 5, sources:[`风险出处 ${i+1}`]}));
const fallback = () => brief({
  origin:'templated', gate:'read_full', event:{text:longEvent,sources:Array.from({length:10},(_,i)=>`事件出处 ${i+1}`)},
  claim:{text:'提交前先核对现有材料……',sources:['完整原则原文：提交前核对现有材料，并根据结果决定下一步。']},
  points:[{text:'补充事件经过',sources:['补充经过的出处']}], risks:longRisks, unknowns:['原始执行结果尚未核对','其他范围尚未核对'],
});
function present(data:ApprovalBrief,showEvent=true) {
  const original = vi.fn(); const setAcknowledged = vi.fn();
  render(createElement(OwnerBrief,{reader:{data,unavailable:false,acknowledged:false,setAcknowledged},original,showEvent,allowAdvice:true}));
  return {original,setAcknowledged};
}

describe('owner brief fallback reading', () => {
  it('gives the decision priority without hiding high risks or opening the material', () => {
    const {original,setAcknowledged} = present(fallback());
    const card = screen.getByTestId('owner-brief');
    expect(card.querySelectorAll('details,button,a')).toHaveLength(0);
    expect(card.textContent).toContain('pages.brief.templated');
    expect(card.textContent).toContain('pages.brief.recordedRisks:13');
    expect(card.textContent).toContain('pages.brief.importantRisks:2');
    expect(card.textContent).toContain('风险 4：');
    expect(card.textContent).toContain('pages.brief.unconfirmedCount:2');
    expect(card.textContent).not.toContain(longEvent);
    expect(card.textContent).not.toContain('风险 13：');
    expect(card.textContent).not.toContain('事件出处 10');
    expect(card.textContent).not.toContain('补充事件经过');
    expect(original).not.toHaveBeenCalled();
    expect(setAcknowledged).not.toHaveBeenCalled();
  });
  it('preserves short qualifications and explicitly marks longer quotations as excerpts', () => {
    const claim = '允许整理草稿。删除前必须先确认。';
    present({...fallback(),claim:{text:claim,sources:[]},event:{text:'review.ts 已检查。'+'后续材料。'.repeat(30),sources:[]}});
    const card = screen.getByTestId('owner-brief');
    expect(card.textContent).toContain(claim);
    expect(card.textContent).toContain('review.ts 已检查。…');
  });
  it('never prints an ordinary raw constraint or a JSON event as the preview', () => {
    present({...fallback(),risks:[{text:'non_negotiables intentContract',sources:[]}],
      event:{text:'{"raw":"opaque"}',sources:[]}});
    const card = screen.getByTestId('owner-brief');
    expect(card.textContent).toContain('pages.brief.incidentInMaterial');
    expect(card.textContent).not.toContain('intentContract');
    expect(card.textContent).not.toContain('opaque');
  });
  it('preserves generated and acknowledge-risk layouts, including normal sources and advice', () => {
    const b = brief({ risks:[longRisks[3]!,longRisks[5]!], gate:'acknowledge_risks',recommendation:'defer',reason:'核对后再决定。' });
    const {setAcknowledged} = present(b);
    expect(screen.queryByTestId('owner-brief-evidence')).toBeNull();
    expect(screen.getAllByText('pages.brief.source')).toHaveLength(4);
    expect(screen.getByTestId('owner-brief').textContent).toContain('核对后再决定。');
    expect(screen.getByRole('checkbox')).toHaveProperty('checked',false);
    fireEvent.click(screen.getByRole('checkbox'));
    expect(setAcknowledged).toHaveBeenCalledWith(true);
  });
  it('retains the complete excerpt on readers without the focused original-material gate', () => {
    const b = fallback();
    render(createElement(OwnerBrief,{reader:{data:b,unavailable:false,acknowledged:false,setAcknowledged:vi.fn()},showEvent:true,allowAdvice:true}));
    expect(screen.queryByTestId('owner-brief-evidence')).toBeNull();
    expect(screen.getByTestId('owner-brief').textContent).toContain(longEvent);
    expect(screen.getByTestId('owner-brief').textContent).toContain('风险 8：');
  });
  it('does not introduce incident text on surfaces that intentionally omit the event', () => {
    present(fallback(),false);
    expect(screen.getByTestId('owner-brief').textContent).not.toContain('事件出处');
    expect(screen.getByTestId('owner-brief').textContent).not.toContain('补充事件经过');
  });
  it('retains full-original gate on the actual focused approval reader', async () => {
    Element.prototype.scrollIntoView = vi.fn();
    api.fetchApprovalBrief.mockResolvedValue({success:true,data:fallback()});
    api.fetchApprovalReview.mockResolvedValue({success:true,data:{
      expectedReview:guard,approval:{status:'pending'},material:{availability:'available',statement:'原则原文',
        exactBody:{kind:'principle',text:'完整原则原文'},targetBehavior:'阅读材料后决定',rationale:'有现有证据',scope:['本工作区'],risks:[]},
    }});
    api.fetchOwnerDecisionView.mockResolvedValue({success:true,data:{principleId:'principle-1',
      incidentSummary:{status:'known',value:[{text:'事件'}]},
      nonApplicabilityOrUnknown:{status:'known',value:[]},risk:{status:'known',value:{items:[]}},
      uncertainty:{status:'known',value:[]},decisionSubjects:[{key:'apr-1',channel:'prompt',state:'pending',
        revisionArtifactId:{status:'known',value:'art-1'},materialGates:[]}],availableActions:[],
    }});
    api.fetchAllActivations.mockResolvedValue({success:false});
    const ui = (lockedReason?:string) => createElement(MemoryRouter,null,createElement(ApprovalSubjectReading,
      {principleId:'principle-1',approvalId:'apr-1',artifactId:'art-1',channel:'prompt',quiet:true,lockedReason,
       targetHost:'codex',budgetNotice:'9649/10000 · model dependent',budgetPreview:'采用后查看生效情况'}));
    const {rerender} = render(ui());
    const evidence = await screen.findByTestId('owner-brief-evidence');
    const original = screen.getByTestId('judgment-material');
    const approve = screen.getByTestId('approve-btn-principle-1');
    expect(approve).toHaveProperty('disabled',true);
    expect(original).toHaveProperty('open',false);
    expect(original.contains(evidence)).toBe(true);
    // The large-screen spread leaves the actual decision and its original
    // material in the same column, with no duplicate gate or actionable art.
    const card = screen.getByTestId('owner-brief');
    expect(card.querySelector('.quiet-scene')?.textContent).toContain('pages.brief.thisTime');
    expect(card.querySelector('.quiet-scene')?.querySelector('button,summary,a')).toBeNull();
    expect(card.querySelector('.quiet-decision')?.contains(original)).toBe(true);
    expect(card.querySelector('.quiet-decision')?.contains(approve)).toBe(true);
    expect(card.querySelectorAll('[data-testid="judgment-material"]')).toHaveLength(1);
    const b = fallback();
    for (const line of [b.event,b.claim,...b.points,...b.risks]) {
      expect(evidence.textContent).toContain(line.text);
      for (const source of line.sources) expect(evidence.textContent).toContain(source);
    }
    for (const unknown of b.unknowns) expect(evidence.textContent).toContain(unknown);
    expect(evidence.textContent).toContain(b.execution);
    expect(api.approveApproval).not.toHaveBeenCalled();
    fireEvent.click(within(original).getByText('pages.brief.readVersion'));
    expect(original).toHaveProperty('open',true);
    expect(original.textContent).toContain('完整原则原文');
    await waitFor(()=>expect(approve).toHaveProperty('disabled',false));
    expect(original.textContent).toContain('9649/10000');
    expect(screen.getByTestId('reflection-proposal').textContent).toBe('采用后查看生效情况');
    rerender(ui('只读'));
    expect(screen.queryByTestId('approve-btn-principle-1')).toBeNull();
    expect(screen.queryByTestId('reject-btn-principle-1')).toBeNull();
    rerender(ui());
    api.approveApproval.mockResolvedValue({success:false,error:'isolated refusal',status:409});
    fireEvent.click(screen.getByTestId('approve-btn-principle-1'));
    await waitFor(()=>expect(api.approveApproval).toHaveBeenCalledWith('apr-1',undefined,
      {briefReceipt:'r',expectedReview:guard,targetHost:'codex'}));
  });
});
