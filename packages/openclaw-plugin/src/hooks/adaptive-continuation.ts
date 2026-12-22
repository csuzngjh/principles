import { ADAPTIVE_SELECTION_LIMITS, SESSION_SELECTION_DEFAULTS, isShortContinuation } from '@principles/host-runtime';

interface Task {
  turn: string;
  service: string;
  expires: number;
  text?: string;
  timer?: ReturnType<typeof setTimeout>;
}

const sessions = new Map<string, Task>();
const ttl = 5 * 60_000;

// Replace the slot before awaiting the network. An older response cannot
// restore its task after a different turn, consent change, or eviction.
export function clearAdaptiveTurn(key: string) {
  clearTimeout(sessions.get(key)?.timer);
  sessions.delete(key);
}

export function beginAdaptiveTurn(key: string, turn: string, service: string, prompt: string) {
  const previous = sessions.get(key);
  clearAdaptiveTurn(key);
  const now = Date.now();
  const resume = /^(?:继续|继续吧|接着做|继续执行|continue|go on|keep going)[。！!.]*$/iu.test(prompt.trim());
  const prior = resume && previous && previous.turn !== turn && previous.service === service
    && previous.expires > now ? previous.text : undefined;
  const slot: Task = {turn, service, expires: prior && previous ? previous.expires : now + ttl};
  if (sessions.size >= SESSION_SELECTION_DEFAULTS.maxSessions) {
    const oldest = sessions.keys().next().value;
    if (oldest !== undefined) clearAdaptiveTurn(oldest);
  }
  sessions.set(key, slot);
  slot.timer = setTimeout(() => {
    if (sessions.get(key) === slot) sessions.delete(key);
  }, slot.expires - now);
  slot.timer.unref();
  return {
    prior,
    validated() {
      if (sessions.get(key) !== slot || Date.now() >= slot.expires) return;
      if (prior) slot.text = prior;
      else if (!resume && !isShortContinuation(prompt) && prompt.trim().length <= ADAPTIVE_SELECTION_LIMITS.maxPriorMessageChars) {
        slot.text = prompt.trim();
      }
    },
  };
}
