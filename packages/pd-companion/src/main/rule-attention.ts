import * as path from 'node:path';
import { attentionKey, diffRuleAttention, parseRuleAttention, type RuleNotice } from '../lib/poller.js';
import type { RuleAttentionMark } from '../lib/state-store.js';

/** No system payload fields from the server. System permission is not implied by support. */
export function rulePopup(fresh: RuleNotice[], optedIn: boolean | undefined, supported: boolean) {
  const [target] = fresh;
  if (!target || !optedIn || !supported) return undefined;
  return { target, options: { title: 'PD 有待查看的规则提醒', silent: true } };
}

/** One instance per launch, including reattachment on the same port. */
export function bindRuleAttention(
  launch: { workspaceDir: string; url: string; port: number },
  read: (url: string) => Promise<unknown>,
  active: () => boolean,
) {
  const base = `http://127.0.0.1:${launch.port}`;
  if (!path.isAbsolute(launch.workspaceDir) || launch.url !== base) return undefined;
  const workspaceKey = attentionKey(path.resolve(launch.workspaceDir));
  const endpoint = `${base}/api/rule-policy/attention`;
  let generation = 0;
  return {
    async poll(marks: RuleAttentionMark[], publish: (result: ReturnType<typeof diffRuleAttention>) => void) {
      if (!active()) return;
      const request = ++generation;
      const body = await read(endpoint);
      if (active() && request === generation) publish(diffRuleAttention(body, workspaceKey, marks));
    },
    async open(target: RuleNotice, navigate: (hash: string) => void): Promise<boolean> {
      if (!active()) return false;
      const request = generation;
      const snapshot = parseRuleAttention(await read(endpoint), workspaceKey);
      if (!active() || request !== generation || !snapshot?.current.some(item =>
        item.eventKey === target.eventKey && item.activationId === target.activationId)) return false;
      navigate(`#/activation?activationId=${encodeURIComponent(target.activationId)}`);
      return true;
    },
  };
}
