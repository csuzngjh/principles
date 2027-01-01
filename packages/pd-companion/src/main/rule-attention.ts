import type { RuleNotice } from '../lib/poller.js';

function noticeBody(rule: RuleNotice): string {
  const when = rule.approvedAt === null ? '' : ` · ${rule.approvedAt}`;
  const host = rule.host === null ? '' : ` · ${rule.host}`;
  if (rule.kind === 'blocked') return `${rule.title} 首次拦截了一次操作${when}${host}`;
  if (rule.kind === 'degraded') return `${rule.title}${when}${host}`;
  return `${rule.title} 当前无法按批准的方式执行${when}${host}`;
}

/** Notifications stay on unless the Owner explicitly turned them off. */
export function rulePopup(fresh: RuleNotice[], optedIn: boolean | undefined, supported: boolean) {
  const [target] = fresh;
  if (!target || optedIn === false || !supported) return undefined;
  return {
    target,
    options: {
      title: target.kind === 'blocked' ? 'PD 规则已拦截' : target.kind === 'degraded' ? 'PD 规则评估失败' : 'PD 有待查看的规则提醒',
      body: noticeBody(target),
      silent: true,
    },
  };
}
