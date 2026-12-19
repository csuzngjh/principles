/**
 * Unit tests for pure-logic helpers extracted from prompt.ts (PRI-444).
 *
 * These tests verify the extracted functions in isolation, without any I/O
 * or module-level state. They lock down behavior that was previously only
 * tested through the full handleBeforePromptBuild() integration path.
 */

import { describe, it, expect } from 'vitest';
import {
  extractUserMessageFromPrompt,
  getOwnValue,
  resolveCurrentUserMessage,
  assembleAppendSystemContext,
} from '../../src/hooks/prompt-helpers.js';

// ─── extractUserMessageFromPrompt ───────────────────────────────────────────

describe('extractUserMessageFromPrompt', () => {
  it('returns clean message unchanged', () => {
    const result = extractUserMessageFromPrompt('Hello, how are you?', 'session-1');
    expect(result.message).toBe('Hello, how are you?');
    expect(result.isAgentToAgent).toBe(false);
  });

  it('returns empty message for boot check prompts', () => {
    const bootPrompt = 'You are running a boot check. Follow BOOT.md instructions exactly.';
    const result = extractUserMessageFromPrompt(bootPrompt, 'session-1');
    expect(result.message).toBe('');
    expect(result.isAgentToAgent).toBe(false);
  });

  it('returns empty message for boot check variant', () => {
    const bootPrompt = 'You are running a boot check. Follow BOOT.md and do something else.';
    const result = extractUserMessageFromPrompt(bootPrompt, 'session-1');
    expect(result.message).toBe('');
  });

  it('extracts message from Feishu Sender wrapper format', () => {
    const wrapped = 'Sender (untrusted metadata): ```json {"user":"alice"} ```  What is the weather?';
    const result = extractUserMessageFromPrompt(wrapped, 'session-1');
    expect(result.message).toBe('What is the weather?');
  });

  it('extracts message from Feishu Conversation info wrapper format', () => {
    // Original code requires message.length > 200 for Conversation info format
    const wrapped = 'Conversation info (untrusted metadata): ```json {"channel":"general"} ```  ' + 'Please help me debug this code. '.repeat(10) + 'The issue is in the authentication module where the token validation fails silently.';
    const result = extractUserMessageFromPrompt(wrapped, 'session-1');
    expect(result.message).toContain('Please help me debug this code');
  });

  it('strips consecutive complete metadata fences and preserves an incomplete fence', () => {
    const text = 'Verify the final output. '.repeat(12).trim();
    const sender = 'Sender (untrusted metadata): ```json {} ```';
    const conversation = 'Conversation info (untrusted metadata): ```json {} ```';
    expect(extractUserMessageFromPrompt(`${sender} ${conversation} ${text}`, 'session-1').message).toBe(text);
    const incomplete = 'Conversation info (untrusted metadata): ```json ' + text;
    expect(extractUserMessageFromPrompt(incomplete, 'session-1').message).toBe(incomplete);
  });

  it('keeps original message when Feishu wrapper has no content after', () => {
    const wrapped = 'Sender (untrusted metadata): ```json {} ```';
    const result = extractUserMessageFromPrompt(wrapped, 'session-1');
    // afterSender.length <= 3, so message stays as original
    expect(result.message).toBe(wrapped);
  });

  it('PRI-819: empathy-observer output is no longer special-cased (recursion guard retired with the agent)', () => {
    const empathyOutput = 'The empathy observer analyzed the message. damageDetected: true, severity: high, confidence: 0.9';
    const result = extractUserMessageFromPrompt(empathyOutput, 'session-1');
    // The dead agent's output pattern no longer forces the agent-to-agent
    // classification; extraction still returns the message untouched.
    expect(result.isAgentToAgent).toBe(false);
    expect(result.message).toBe(empathyOutput);
  });

  it('detects agent-to-agent via sourceSession=agent: prefix', () => {
    const agentMsg = 'sourceSession=agent:12345 Hello there';
    const result = extractUserMessageFromPrompt(agentMsg, 'session-1');
    expect(result.isAgentToAgent).toBe(true);
  });

  it('detects agent-to-agent via :subagent: in sessionId', () => {
    const result = extractUserMessageFromPrompt('Hello', 'session:subagent:12345');
    expect(result.isAgentToAgent).toBe(true);
  });

  it('does not flag normal message as agent-to-agent', () => {
    const result = extractUserMessageFromPrompt('I feel empathy for the observer', 'session-1');
    expect(result.isAgentToAgent).toBe(false);
  });

  it('handles empty prompt', () => {
    const result = extractUserMessageFromPrompt('', 'session-1');
    expect(result.message).toBe('');
    expect(result.isAgentToAgent).toBe(false);
  });

  it('handles undefined sessionId for subagent check', () => {
    const result = extractUserMessageFromPrompt('Hello', undefined);
    expect(result.isAgentToAgent).toBe(false);
  });
});

// ─── assembleAppendSystemContext ────────────────────────────────────────────

describe('assembleAppendSystemContext', () => {
  it('returns empty string for empty parts', () => {
    expect(assembleAppendSystemContext({})).toBe('');
  });

  it('assembles behavioral constraints before the intent block', () => {
    const result = assembleAppendSystemContext({
      behavioralConstraints: 'BC_CONTENT',
      intentBlock: '<intent_anchor>\nIB_CONTENT\n</intent_anchor>',
    });
    const bcPos = result.indexOf('BC_CONTENT');
    const ibPos = result.indexOf('IB_CONTENT');
    expect(bcPos).toBeGreaterThanOrEqual(0);
    expect(ibPos).toBeGreaterThan(bcPos);
  });

  it('passes the intent block through without adding retired static sections', () => {
    const result = assembleAppendSystemContext({
      intentBlock: '<intent_anchor>\nIB\n</intent_anchor>',
    });
    expect(result).toContain('<intent_anchor>\nIB\n</intent_anchor>');
    expect(result).not.toContain('<thinking_os>');
    expect(result).not.toContain('<core_principles>');
    expect(result).not.toContain('<project_context>');
    expect(result).not.toContain('working_memory');
  });

  it('wraps behavioral_constraints with empathy content', () => {
    const result = assembleAppendSystemContext({
      behavioralConstraints: 'Do not output JSON',
    });
    expect(result).toContain('<behavioral_constraints>\nDo not output JSON\n</behavioral_constraints>');
  });

  it('includes CONTEXT SECTIONS and EXECUTION RULES only when parts exist', () => {
    const result = assembleAppendSystemContext({
      intentBlock: '<intent_anchor>\nIB\n</intent_anchor>',
    });
    expect(result).toContain('## 【CONTEXT SECTIONS】');
    expect(result).toContain('Priority: Low → High');
    expect(result).toContain('**【EXECUTION RULES】**');
    expect(result).toContain('`<intent_anchor>`');
    expect(result).not.toContain('`<thinking_os>`');
    expect(result).not.toContain('`<core_principles>`');
  });

  it('treats an empty intent block as no enabled append part', () => {
    expect(assembleAppendSystemContext({ intentBlock: '' })).toBe('');
  });
});


describe('resolveCurrentUserMessage admission boundary', () => {
  it('uses the explicit admitted input instead of a composed prompt containing stale history', () => {
    expect(resolveCurrentUserMessage({ prompt: 'old correction and history', currentUserMessage: 'current task' }, 'session').message).toBe('current task');
  });
  it('does not revive history when the host explicitly has no textual request', () => {
    for (const currentUserMessage of ['', undefined, null, 42]) {
      expect(resolveCurrentUserMessage({ prompt: 'old correction', currentUserMessage }, 'session').message).toBe('');
    }
  });
  it('preserves the legacy prompt parser only when the field is omitted', () => {
    expect(resolveCurrentUserMessage({ prompt: 'legacy task' }, 'session')).toEqual(extractUserMessageFromPrompt('legacy task', 'session'));
  });
  it('does not execute a host-event accessor or fall back to stale history', () => {
    let touched = false;
    const event = { prompt: 'old correction' };
    Object.defineProperty(event, 'currentUserMessage', { get: () => { touched = true; return 'unsafe'; } });
    expect(resolveCurrentUserMessage(event, 'session').message).toBe('');
    expect(touched).toBe(false);
  });
});

describe('getOwnValue', () => {
  it('returns undefined without throwing for null, undefined, primitives, and functions', () => {
    expect(getOwnValue(null, 'a')).toBeUndefined();
    expect(getOwnValue(undefined, 'a')).toBeUndefined();
    expect(getOwnValue('abc', '0')).toBeUndefined();
    expect(getOwnValue(42, 'toString')).toBeUndefined();
    expect(getOwnValue(true, 'valueOf')).toBeUndefined();
    expect(getOwnValue(() => 'x', 'name')).toBeUndefined();
  });

  it('reads own data properties (including null-prototype objects) without invoking getters or walking prototypes', () => {
    const nullProto = Object.create(null) as Record<string, unknown>;
    nullProto.id = 'msg-1';
    nullProto.empty = undefined;
    expect(getOwnValue(nullProto, 'id')).toBe('msg-1');
    expect(getOwnValue(nullProto, 'empty')).toBeUndefined();
    expect(getOwnValue({}, 'toString')).toBeUndefined();

    let touched = false;
    const obj: Record<string, unknown> = { zero: 0, blank: '', flag: false };
    Object.defineProperty(obj, 'lazy', { get: () => { touched = true; return 'nope'; } });
    expect(getOwnValue(obj, 'zero')).toBe(0);
    expect(getOwnValue(obj, 'blank')).toBe('');
    expect(getOwnValue(obj, 'flag')).toBe(false);
    expect(getOwnValue(obj, 'lazy')).toBeUndefined();
    expect(touched).toBe(false);
  });
});
