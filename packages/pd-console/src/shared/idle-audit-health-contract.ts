import type {IdleAuditExecutionSummary} from '@principles/host-runtime';

const counters=['recordedOutcomes','effectiveJudgmentSessions','budgetReservations','observedAdapterStarts','observedTransportAttempts',
  'unknownAdapterSessions','unknownTransportSessions','completionUnconfirmed','legacyUnclassified'] as const;
function record(value:unknown):value is Record<string,unknown>{return value!==null&&typeof value==='object'&&!Array.isArray(value);}
function count(value:unknown):value is number{return typeof value==='number'&&Number.isSafeInteger(value)&&value>=0;}
export function isIdleAuditExecutionSummary(value:unknown):value is IdleAuditExecutionSummary{
  return record(value)&&['ok','absent','unreadable'].includes(String(value.readStatus))
    &&counters.every(key=>count(value[key]))
    &&(value.lastEffectiveJudgmentAt===null||typeof value.lastEffectiveJudgmentAt==='string'&&Number.isFinite(Date.parse(value.lastEffectiveJudgmentAt)))
    &&record(value.reasons)&&Object.entries(value.reasons).every(([key,n])=>/^[a-z_]{1,48}$/.test(key)&&count(n));
}
