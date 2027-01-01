import type { RuleNotice } from '../lib/poller.js';

/** No system payload fields from the server. System permission is not implied by support. */
export function rulePopup(fresh: RuleNotice[], optedIn: boolean | undefined, supported: boolean) {
  const [target] = fresh;
  if (!target || !optedIn || !supported) return undefined;
  return { target, options: { title: 'PD 有待查看的规则提醒', silent: true } };
}
