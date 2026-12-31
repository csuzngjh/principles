import { ADAPTIVE_SELECTION_LIMITS } from '@principles/host-runtime';
import { getOwnValue } from './prompt-helpers.js';

// OpenClaw 2026.12.21 WebChat chat.send uses the SAME clientRunId for
// inbound MessageSid and replyOptions.runId. Other channels and redirected
// runs do not carry this contract; never infer current text from their prompt
// or transcript. The asynchronous message_received hook may arrive late.
const TTL_MS = 120_000;
const MAX_ENTRIES = 128;

type Entry = {
  text?: string;
  sender?: string;
  expires: number;
  timer: ReturnType<typeof setTimeout>;
};

function id(value: unknown, field: string): string | undefined {
  const raw = getOwnValue(value, field);
  return typeof raw === 'string' && raw.trim() && raw.length <= 512 ? raw : undefined;
}

function optionalId(value: unknown, field: string): string | null | undefined {
  return getOwnValue(value, field) === undefined ? null : id(value, field);
}

function sameOptionalId(event: unknown, context: unknown, field: string): boolean {
  const left = optionalId(event, field);
  const right = optionalId(context, field);
  return left !== undefined && right !== undefined && (left === null || right === null || left === right);
}

function key(sessionKey: string, account: string | null, run: string): string {
  return JSON.stringify([sessionKey, account, run]);
}

/** A per-registration, bounded, one-use advisory input. No historical identity,
 * disk writes, transcript reads, or previous-task reuse are supplied here. */
export function createWebchatAdaptiveIngress() {
  const entries = new Map<string, Entry>();
  function remove(k: string) {
    clearTimeout(entries.get(k)?.timer);
    entries.delete(k);
  }
  function put(k: string, text?: string, sender?: string) {
    if (entries.size >= MAX_ENTRIES) {
      const oldest = entries.keys().next().value;
      if (oldest !== undefined) remove(oldest);
    }
    const expires = Date.now() + TTL_MS;
    const timer = setTimeout(() => remove(k), TTL_MS);
    timer.unref();
    entries.set(k, { text, sender, expires, timer });
  }
  return {
    observe(event: unknown, context: unknown): void {
      if (getOwnValue(context, 'channelId') !== 'webchat') return;
      const session = id(context, 'sessionKey');
      const message = id(context, 'messageId');
      const account = optionalId(context, 'accountId');
      if (!session || !message || account === undefined ||
          id(event, 'sessionKey') !== session || id(event, 'messageId') !== message ||
          (getOwnValue(event, 'accountId') !== undefined && id(event, 'accountId') !== account) ||
          !sameOptionalId(event, context, 'senderId')) return;
      for (const source of [event, context]) {
        if (getOwnValue(source, 'runId') !== undefined && id(source, 'runId') !== message) return;
      }
      const metadata = getOwnValue(event, 'metadata');
      const channel = getOwnValue(metadata, 'originatingChannel');
      if (channel !== undefined && channel !== 'webchat') return;
      const k = key(session, account, message);
      const raw = getOwnValue(event, 'content');
      const text = typeof raw === 'string' && raw.trim() && raw.length <= ADAPTIVE_SELECTION_LIMITS.maxInputChars ? raw : undefined;
      const sender = id(context, 'senderId') ?? id(event, 'senderId');
      const prior = entries.get(k);
      if (prior && prior.expires > Date.now()) {
        // A duplicate must not extend the lifetime, revive a consumed entry,
        // or resolve conflicting text/identities by guessing.
        if (prior.text !== text || (prior.sender && sender && prior.sender !== sender)) prior.text = undefined;
        return;
      }
      if (prior) remove(k);
      put(k, text, sender);
    },
    take(context: unknown): string | undefined {
      if (getOwnValue(context, 'channel') !== 'webchat' || getOwnValue(context, 'trigger') !== 'user') return;
      const provider = getOwnValue(context, 'messageProvider');
      if (provider !== undefined && provider !== 'webchat') return;
      const provenance = getOwnValue(getOwnValue(context, 'inputProvenance'), 'kind');
      if (provenance !== undefined && provenance !== 'external_user') return;
      // readOnly expresses host execution permission, not authority over
      // advisory current-user input; the native hook exposes no abort signal.
      if (getOwnValue(context, 'jobId') !== undefined) return;
      const session = id(context, 'sessionKey');
      const sessionId = id(context, 'sessionId');
      const run = id(context, 'runId');
      const account = optionalId(context, 'accountId');
      const sender = optionalId(context, 'senderId');
      if (!session || !sessionId || !run || ['unknown', 'openclaw:session-unavailable'].includes(sessionId) ||
          account === undefined || sender === undefined) return;
      const k = key(session, account, run);
      const prior = entries.get(k);
      if (!prior || prior.expires <= Date.now()) {
        if (prior) remove(k);
        // If prompt build came first, a late asynchronous receipt cannot
        // become authoritative during a retry of that already-observed run.
        put(k);
        return undefined;
      }
      const text = prior.text;
      prior.text = undefined;
      if (prior.sender && sender && prior.sender !== sender) return undefined;
      return text;
    },
  };
}
