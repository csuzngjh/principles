import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createWebchatAdaptiveIngress } from '../../src/hooks/webchat-adaptive-ingress.js';

const inbound = { sessionKey: 'agent:main:main', messageId: 'client-run-1', senderId: 'owner' };
const receiveContext = { ...inbound, channelId: 'webchat', accountId: 'main' };
const message = { ...inbound, content: 'Check current delivery', metadata: { originatingChannel: 'webchat' } };
const promptContext = { sessionKey: inbound.sessionKey, sessionId: 'native-session', runId: inbound.messageId, senderId: 'owner', channel: 'webchat', messageProvider: 'webchat', accountId: 'main', trigger: 'user' };

describe('OpenClaw native WebChat ingress (v2026.12.21 contract)', () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it('consumes exact native ingress once (not context.chatId or channelId)', () => {
    const ingress = createWebchatAdaptiveIngress();
    ingress.observe(message, receiveContext);
    ingress.observe(message, receiveContext);
    expect(ingress.take({ ...promptContext, channelId: 'physical-conversation' })).toBe(message.content);
    ingress.observe(message, receiveContext);
    expect(ingress.take(promptContext)).toBeUndefined();
  });

  it.each([
    { sessionKey: 'agent:main:other' }, { runId: 'queued-run' }, { accountId: 'other' },
    { accountId: undefined }, { channel: 'telegram' }, { messageProvider: 'telegram' },
    { senderId: 'other' }, { trigger: 'heartbeat' }, { sessionId: 'unknown' },
    { inputProvenance: { kind: 'internal_system' } }, { jobId: 'cron' }, { readOnly: true },
  ])('does not return the raw input to a nonmatching prompt (%j)', (delta) => {
    const ingress = createWebchatAdaptiveIngress();
    ingress.observe(message, receiveContext);
    expect(ingress.take({ ...promptContext, ...delta })).toBeUndefined();
  });

  it.each([
    { messageId: 'wrong' }, { sessionKey: 'wrong' }, { accountId: 'wrong' },
    { runId: 'redirected' }, { senderId: 'wrong' }, { metadata: {originatingChannel: 'telegram'} },
    { content: '' }, {content: 'x'.repeat(6001)},
  ])('rejects mismatched or invalid inbound evidence (%j)', (delta) => {
    const ingress = createWebchatAdaptiveIngress();
    ingress.observe({ ...message, ...delta }, receiveContext);
    expect(ingress.take(promptContext)).toBeUndefined();
  });

  it('does not guess an account from mismatched event/context presence', () => {
    const ingress = createWebchatAdaptiveIngress();
    ingress.observe({ ...message, accountId: 'different' }, { ...receiveContext, accountId: undefined });
    expect(ingress.take({ ...promptContext, accountId: undefined })).toBeUndefined();
  });

  it('never uses a later receipt on an already-observed run, even after repeated inbound callbacks', () => {
    const ingress = createWebchatAdaptiveIngress();
    expect(ingress.take(promptContext)).toBeUndefined();
    ingress.observe(message, receiveContext);
    ingress.observe(message, receiveContext);
    expect(ingress.take(promptContext)).toBeUndefined();
  });

  it('drops conflict, expiry, and stale input; a distinct run still works', () => {
    const ingress = createWebchatAdaptiveIngress();
    ingress.observe(message, receiveContext);
    ingress.observe({ ...message, content: 'Changed input' }, receiveContext);
    expect(ingress.take(promptContext)).toBeUndefined();
    ingress.observe({ ...message, messageId: 'next' }, { ...receiveContext, messageId: 'next' });
    vi.advanceTimersByTime(119_000);
    ingress.observe({ ...message, messageId: 'next' }, { ...receiveContext, messageId: 'next' });
    vi.advanceTimersByTime(1001);
    expect(ingress.take({ ...promptContext, runId: 'next' })).toBeUndefined();
    ingress.observe({ ...message, messageId: 'new' }, { ...receiveContext, messageId: 'new' });
    expect(ingress.take({ ...promptContext, runId: 'new' })).toBe(message.content);
  });
});
