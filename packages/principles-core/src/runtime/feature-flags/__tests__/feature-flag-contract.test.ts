import { describe, it, expect } from 'vitest';
import {
  validateFeatureFlagRaw,
  computeEffectiveFlags,
  DEFAULT_FEATURE_FLAGS,
  type FeatureFlagCategory,
  VALID_CATEGORIES,
} from '../feature-flag-contract.js';

describe('validateFeatureFlagRaw', () => {
  it('accepts valid flag with all fields', () => {
    const raw = {
      id: 'gfi',
      category: 'quiet',
      enabled: false,
      since: '2026-05-24',
      description: 'Global Friction Index session scoring',
    };
    const result = validateFeatureFlagRaw(raw, 'test');
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.value.id).toBe('gfi');
      expect(result.value.category).toBe('quiet');
      expect(result.value.enabled).toBe(false);
      expect(result.value.since).toBe('2026-05-24');
      expect(result.value.description).toBe('Global Friction Index session scoring');
    }
  });

  it('accepts valid flag without description', () => {
    const raw = {
      id: 'gfi',
      category: 'quiet',
      enabled: false,
      since: '2026-05-24',
    };
    const result = validateFeatureFlagRaw(raw, 'test');
    expect(result.ok).toBe(true);
  });

  it('rejects non-object input', () => {
    const result = validateFeatureFlagRaw('not an object', 'test');
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.errors.length).toBeGreaterThan(0);
    }
  });

  it('rejects null input', () => {
    const result = validateFeatureFlagRaw(null, 'test');
    expect(result.ok).toBe(false);
  });

  it('rejects array input', () => {
    const result = validateFeatureFlagRaw([], 'test');
    expect(result.ok).toBe(false);
  });

  it('rejects missing id', () => {
    const raw = { category: 'quiet', enabled: false, since: '2026-05-24' };
    const result = validateFeatureFlagRaw(raw, 'test');
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.errors.some(e => e.includes('id'))).toBe(true);
    }
  });

  it('rejects non-string id', () => {
    const raw = { id: 42, category: 'quiet', enabled: false, since: '2026-05-24' };
    const result = validateFeatureFlagRaw(raw, 'test');
    expect(result.ok).toBe(false);
  });

  it('rejects empty id', () => {
    const raw = { id: '', category: 'quiet', enabled: false, since: '2026-05-24' };
    const result = validateFeatureFlagRaw(raw, 'test');
    expect(result.ok).toBe(false);
  });

  it('rejects invalid category', () => {
    const raw = { id: 'gfi', category: 'invalid', enabled: false, since: '2026-05-24' };
    const result = validateFeatureFlagRaw(raw, 'test');
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.errors.some(e => e.includes('category'))).toBe(true);
    }
  });

  it('accepts all valid categories', () => {
    const categories: FeatureFlagCategory[] = ['core', 'quiet', 'gone', 'legacy_retire'];
    for (const category of categories) {
      const raw = { id: `test-${category}`, category, enabled: true, since: '2026-05-24' };
      const result = validateFeatureFlagRaw(raw, `test-${category}`);
      expect(result.ok, `category ${category} should be valid`).toBe(true);
    }
  });

  it('rejects non-boolean enabled', () => {
    const raw = { id: 'gfi', category: 'quiet', enabled: 'false', since: '2026-05-24' };
    const result = validateFeatureFlagRaw(raw, 'test');
    expect(result.ok).toBe(false);
  });

  it('rejects missing enabled', () => {
    const raw = { id: 'gfi', category: 'quiet', since: '2026-05-24' };
    const result = validateFeatureFlagRaw(raw, 'test');
    expect(result.ok).toBe(false);
  });

  it('rejects missing since', () => {
    const raw = { id: 'gfi', category: 'quiet', enabled: false };
    const result = validateFeatureFlagRaw(raw, 'test');
    expect(result.ok).toBe(false);
  });

  it('rejects non-string since', () => {
    const raw = { id: 'gfi', category: 'quiet', enabled: false, since: 20260524 };
    const result = validateFeatureFlagRaw(raw, 'test');
    expect(result.ok).toBe(false);
  });

  it('rejects empty since', () => {
    const raw = { id: 'gfi', category: 'quiet', enabled: false, since: '' };
    const result = validateFeatureFlagRaw(raw, 'test');
    expect(result.ok).toBe(false);
  });

  it('rejects non-string description when present', () => {
    const raw = { id: 'gfi', category: 'quiet', enabled: false, since: '2026-05-24', description: 42 };
    const result = validateFeatureFlagRaw(raw, 'test');
    expect(result.ok).toBe(false);
  });

  it('includes source key in errors for traceability', () => {
    const result = validateFeatureFlagRaw({ id: 42 }, 'my-flag');
    if (!result.ok) {
      expect(result.source).toBe('my-flag');
    }
  });
});

describe('computeEffectiveFlags', () => {
  it('returns defaults when no user flags provided', () => {
    const result = computeEffectiveFlags({}, DEFAULT_FEATURE_FLAGS, '/test/.pd/feature-flags.yaml');
    expect(result.source).toBe('defaults');
    expect(result.configPath).toBe('/test/.pd/feature-flags.yaml');
    expect(Object.keys(result.flags).length).toBeGreaterThan(0);
    expect(result.warnings).toEqual([]);
  });

  it('returns workspace_file source when user flags are provided', () => {
    const userFlags = {
      openclaw_diagnostician_consumer: { enabled: true, since: '2026-11-11' },
    };
    const result = computeEffectiveFlags(userFlags, DEFAULT_FEATURE_FLAGS, '/test/.pd/feature-flags.yaml');
    expect(result.source).toBe('workspace_file');
  });

  it('does not allow enabling quiet flags from malformed input', () => {
    const userFlags = {
      prompt_full_pipeline: { enabled: 'yes', since: '2026-09-15' },
    };
    const result = computeEffectiveFlags(userFlags, DEFAULT_FEATURE_FLAGS, '/test/.pd/feature-flags.yaml');
    const targetFlag = result.flags.prompt_full_pipeline;
    expect(targetFlag).toBeDefined();
    // Malformed enabled field must NOT enable a quiet flag
    if (targetFlag) {
      expect(targetFlag.enabled).toBe(false);
    }
    expect(result.warnings.length).toBeGreaterThan(0);
  });

  it('does not allow enabling unknown flags', () => {
    const userFlags = {
      totally_made_up: { category: 'quiet', enabled: true, since: '2026-05-24' },
    };
    const result = computeEffectiveFlags(userFlags, DEFAULT_FEATURE_FLAGS, '/test/.pd/feature-flags.yaml');
    expect(result.flags.totally_made_up).toBeUndefined();
    expect(result.warnings.some(w => w.includes('totally_made_up'))).toBe(true);
  });

  it('PRI-435: honors explicit emergency disable of core flag when deliberately configured', () => {
    const promptDefault = DEFAULT_FEATURE_FLAGS.find(f => f.id === 'prompt');
    // PRI-435 (CodeRabbit P2): fail loud if the prompt flag is missing from defaults
    expect(promptDefault).toBeDefined();
    const userFlags = {
      prompt: { enabled: false, since: '2026-01-01' },
    };
    const result = computeEffectiveFlags(userFlags, DEFAULT_FEATURE_FLAGS, '/test/.pd/feature-flags.yaml');
    const promptFlag = result.flags.prompt;
    // PRI-435 (CodeRabbit P2): fail loud if computeEffectiveFlags drops the flag
    expect(promptFlag).toBeDefined();
    expect(promptFlag?.enabled).toBe(false);
    expect(result.warnings.some(w => w.includes('core') && w.includes('prompt'))).toBe(true);
  });

  it('PRI-435: core flags default ON when config omits enabled value', () => {
    const userFlags = {
      prompt: { category: 'core' },
    };
    const result = computeEffectiveFlags(userFlags, DEFAULT_FEATURE_FLAGS, '/test/.pd/feature-flags.yaml');
    const promptFlag = result.flags.prompt;
    // PRI-435 (CodeRabbit P2): fail loud if the flag is missing
    expect(promptFlag).toBeDefined();
    expect(promptFlag?.enabled).toBe(true);
  });

  it('allows explicit enable of quiet flag with valid input', () => {
    const userFlags = {
      prompt_full_pipeline: { enabled: true, since: '2026-09-15' },
    };
    const result = computeEffectiveFlags(userFlags, DEFAULT_FEATURE_FLAGS, '/test/.pd/feature-flags.yaml');
    const targetFlag = result.flags.prompt_full_pipeline;
    if (targetFlag) {
      expect(targetFlag.enabled).toBe(true);
    }
  });

  it('default-off quiet flags are disabled when no config', () => {
    const result = computeEffectiveFlags({}, DEFAULT_FEATURE_FLAGS, '/test/.pd/feature-flags.yaml');
    // The quiet flags that deliberately ship default-on, each with its
    // authorizing decision. Cross-checked below: every entry must exist in the
    // registry as a quiet flag whose default really is ON, so a stale list
    // entry cannot silently excuse a default-off regression.
    const DEFAULT_ON_QUIET_FLAGS: Readonly<Record<string, string>> = {
      // SPEC-PD-AGENT-PAIN-INGRESS-001 v0.8 §8.4 / v0.5 changelog: L3
      // automatic diagnosis ships default-on (there was no automatic
      // diagnosis before it); flag-off leaves tasks pending for L2.
      openclaw_diagnostician_consumer: 'SPEC-PD-AGENT-PAIN-INGRESS-001 v0.8 §8.4',
      // SPEC-PD-ZERO-CONFIG-LEARNING-001 (Owner directive 2026-12-07):
      // identity metadata defaults on — the off-by-default second gate caused
      // silent evidence-chain degradation in production; explicit workspace
      // override enabled=false remains honored.
      host_identity_minimal_metadata: 'Owner directive 2026-12-07',
      // SPEC-PD-PAIN-DETECTION-UPGRADE-001 v0.6 (Owner directive 2026-12-02):
      // default-on quiet pain perception flags (rollback = explicit config override).
      automatic_pain_submission: 'Owner directive 2026-12-02',
      workbuddy_live_keyword_pain: 'Owner directive 2026-12-02',
      workbuddy_conversation_ingestion: 'SPEC-PD-PAIN-DETECTION-UPGRADE-001 v0.6',
      // Owner directive 2026-12-22: owner-brief generation and the WorkBuddy
      // host gate ship default-on (#3243).
      owner_brief_generation: 'Owner directive 2026-12-22',
      'host.workbuddy': 'Owner directive 2026-12-22',
      // Owner directive 2026-12-22: adaptive activation ships default-on across
      // OpenClaw, Codex, and WorkBuddy with zero-config auto-discovery (#3248).
      'host.openclaw.adaptive_activation': 'Owner directive 2026-12-22',
      'host.codex.adaptive_activation': 'Owner directive 2026-12-22',
      'host.workbuddy.adaptive_activation': 'Owner directive 2026-12-22',
      intent_engineering: 'SPEC-PD-INTENT-ACTIVATION-V2-001 §4.1',
    };
    const quietFlags = Object.values(result.flags).filter(f => f.category === 'quiet');
    for (const flag of quietFlags) {
      const expectedOn = Object.hasOwn(DEFAULT_ON_QUIET_FLAGS, flag.id);
      // Cross-check: a listed flag must really be quiet + default-on in the
      // registry (guards the list itself against rot).
      if (expectedOn) {
        const registered = DEFAULT_FEATURE_FLAGS.find(f => f.id === flag.id);
        expect(registered, `listed default-on quiet flag ${flag.id} must exist in the registry`).toBeDefined();
        expect(registered?.category, `listed default-on quiet flag ${flag.id} must stay quiet`).toBe('quiet');
        expect(registered?.enabled, `listed default-on quiet flag ${flag.id} must really default on`).toBe(true);
        continue;
      }
      expect(flag.enabled, `quiet flag ${flag.id} should default off (add it to DEFAULT_ON_QUIET_FLAGS with its authorizing decision if it flipped)`).toBe(false);
    }
  });

  it('enables every approved MVP-Core flag after the RuleCode rollout gate', () => {
    const result = computeEffectiveFlags({}, DEFAULT_FEATURE_FLAGS, '/test/.pd/feature-flags.yaml');
    const coreFlags = Object.values(result.flags).filter(f => f.category === 'core');
    for (const flag of coreFlags) {
      expect(flag.enabled, `core flag ${flag.id} has the wrong approved default`).toBe(true);
    }
  });

  it('keeps the rulecode_owner_live_decision emergency disable observable in this loader path too', () => {
    const result = computeEffectiveFlags(
      { rulecode_owner_live_decision: { enabled: false, since: '2026-08-21' } },
      DEFAULT_FEATURE_FLAGS,
      '/test/.pd/feature-flags.yaml',
    );
    expect(result.flags.rulecode_owner_live_decision?.enabled).toBe(false);
    expect(result.warnings.some(w => w.includes('core flag explicitly disabled') && w.includes('rulecode_owner_live_decision'))).toBe(true);
  });

  it('gone flags are always disabled regardless of config', () => {
    const syntheticDefaults = [
      { id: 'synthetic_gone_flag', category: 'gone' as const, enabled: false, since: '2026-05-24', description: 'Synthetic gone tombstone' },
    ];
    const userFlags = {
      synthetic_gone_flag: { enabled: true, since: '2026-05-24' },
    };
    const result = computeEffectiveFlags(userFlags, syntheticDefaults, '/test/.pd/feature-flags.yaml');
    const goneFlag = result.flags.synthetic_gone_flag;
    expect(goneFlag).toBeDefined();
    expect(goneFlag?.enabled).toBe(false);
    expect(result.warnings.some(w => w.includes('synthetic_gone_flag') && w.includes('cannot be re-enabled'))).toBe(true);
  });

  it('allows prompt_full_pipeline to be enabled independently', () => {
    const userFlags = {
      prompt_full_pipeline: { enabled: true },
    };
    const result = computeEffectiveFlags(userFlags, DEFAULT_FEATURE_FLAGS, '/test/.pd/feature-flags.yaml');
    const fullPipelineFlag = result.flags.prompt_full_pipeline;
    if (fullPipelineFlag) {
      expect(fullPipelineFlag.enabled).toBe(true);
    }
  });
});

describe('DEFAULT_FEATURE_FLAGS', () => {
  it('contains prompt core flag', () => {
    const prompt = DEFAULT_FEATURE_FLAGS.find(f => f.id === 'prompt');
    expect(prompt).toBeDefined();
    if (prompt) {
      expect(prompt.category).toBe('core');
      expect(prompt.enabled).toBe(true);
    }
  });

  it('contains code_tool_hook core flag', () => {
    const flag = DEFAULT_FEATURE_FLAGS.find(f => f.id === 'code_tool_hook');
    expect(flag).toBeDefined();
    if (flag) {
      expect(flag.category).toBe('core');
      expect(flag.enabled).toBe(true);
    }
  });

  it('contains RuleCode safety controls as an enabled MVP-Core flag', () => {
    const flag = DEFAULT_FEATURE_FLAGS.find(f => f.id === 'rulecode_safety_controls');
    expect(flag).toMatchObject({ category: 'core', enabled: true, since: '2026-08-21' });
  });

  it('contains Owner live decision authority as enabled MVP-Core after rollout acceptance', () => {
    const flag = DEFAULT_FEATURE_FLAGS.find(f => f.id === 'rulecode_owner_live_decision');
    expect(flag).toMatchObject({ category: 'core', enabled: true, since: '2026-08-21' });
  });

  it('contains code_rule_capability core flag (PRI-435: promoted to MVP-Core, default on)', () => {
    const flag = DEFAULT_FEATURE_FLAGS.find(f => f.id === 'code_rule_capability');
    expect(flag).toBeDefined();
    if (flag) {
      expect(flag.category).toBe('core');
      expect(flag.enabled).toBe(true);
    }
  });

  it('contains defer_archive core flag', () => {
    const flag = DEFAULT_FEATURE_FLAGS.find(f => f.id === 'defer_archive');
    expect(flag).toBeDefined();
    if (flag) {
      expect(flag.category).toBe('core');
      expect(flag.enabled).toBe(true);
    }
  });

  it('legacy .pd/config.yaml overrides containing Batch 1 removed flags emit unknown flag ignored warnings without throwing or enabling them', () => {
    const result = computeEffectiveFlags(
      {
        gfi: { category: 'gone', enabled: true },
        feedback_channel: { category: 'quiet', enabled: false },
        codex_conversation_ingestion: { category: 'quiet', enabled: true },
      },
      DEFAULT_FEATURE_FLAGS,
      '/test/.pd/config.yaml',
    );
    expect(Object.hasOwn(result.flags, 'gfi')).toBe(false);
    expect(Object.hasOwn(result.flags, 'feedback_channel')).toBe(false);
    expect(Object.hasOwn(result.flags, 'codex_conversation_ingestion')).toBe(false);
    expect(result.warnings).toContain("flag 'gfi': unknown flag ignored");
    expect(result.warnings).toContain("flag 'feedback_channel': unknown flag ignored");
    expect(result.warnings).toContain("flag 'codex_conversation_ingestion': unknown flag ignored");
  });

  it('all flags have valid since dates', () => {
    for (const flag of DEFAULT_FEATURE_FLAGS) {
      expect(flag.since, `flag ${flag.id} since`).toMatch(/^\d{4}-\d{2}-\d{2}$/);
    }
  });

  it('all flags have valid categories', () => {
    for (const flag of DEFAULT_FEATURE_FLAGS) {
      expect(VALID_CATEGORIES).toContain(flag.category);
    }
  });

  it('no duplicate flag ids', () => {
    const ids = DEFAULT_FEATURE_FLAGS.map(f => f.id);
    expect(new Set(ids).size).toBe(ids.length);
  });

  it('has description for every flag', () => {
    for (const flag of DEFAULT_FEATURE_FLAGS) {
      expect(flag.description, `flag ${flag.id} needs description`).toBeDefined();
      expect(typeof flag.description).toBe('string');
      if (flag.description) {
        expect(flag.description.length).toBeGreaterThan(0);
      }
    }
  });

  it('PRI-609: unknown flag never becomes an effective capability', () => {
    const result = computeEffectiveFlags(
      { totally_unknown_flag: { enabled: true } },
      DEFAULT_FEATURE_FLAGS,
      '/test/.pd/config.yaml',
    );
    expect(Object.hasOwn(result.flags, 'totally_unknown_flag')).toBe(false);
    expect(result.warnings.some(w => w.includes("flag 'totally_unknown_flag': unknown flag ignored"))).toBe(true);
  });

  it('Batch 3 retired flags (l2_dreamer, diagnostician_async_cli, anonymous_product_telemetry) are absent from DEFAULT_FEATURE_FLAGS and emit unknown flag ignored', () => {
    for (const retiredId of ['l2_dreamer', 'diagnostician_async_cli', 'anonymous_product_telemetry']) {
      expect(DEFAULT_FEATURE_FLAGS.find(f => f.id === retiredId)).toBeUndefined();
    }
    const result = computeEffectiveFlags(
      {
        l2_dreamer: { enabled: true },
        diagnostician_async_cli: { enabled: false },
        anonymous_product_telemetry: { enabled: true },
      },
      DEFAULT_FEATURE_FLAGS,
      '/test/.pd/config.yaml',
    );
    expect(Object.hasOwn(result.flags, 'l2_dreamer')).toBe(false);
    expect(Object.hasOwn(result.flags, 'diagnostician_async_cli')).toBe(false);
    expect(Object.hasOwn(result.flags, 'anonymous_product_telemetry')).toBe(false);
    expect(result.warnings).toContain("flag 'l2_dreamer': unknown flag ignored");
    expect(result.warnings).toContain("flag 'diagnostician_async_cli': unknown flag ignored");
    expect(result.warnings).toContain("flag 'anonymous_product_telemetry': unknown flag ignored");
  });
});

describe('VALID_CATEGORIES', () => {
  it('contains exactly core, quiet, gone, legacy_retire', () => {
    expect(VALID_CATEGORIES).toEqual(['core', 'quiet', 'gone', 'legacy_retire']);
  });
});

describe('prototype pollution defense', () => {
  it('rejects constructor key in user flags', () => {
    const userFlags: Record<string, unknown> = { constructor: { enabled: true } };
    const result = computeEffectiveFlags(
      userFlags,
      DEFAULT_FEATURE_FLAGS,
      '/test/.pd/feature-flags.yaml',
    );
    expect(result.warnings.some(w => w.includes('constructor'))).toBe(true);
  });

  it('rejects prototype key in user flags', () => {
    const userFlags: Record<string, unknown> = { prototype: { enabled: true } };
    const result = computeEffectiveFlags(
      userFlags,
      DEFAULT_FEATURE_FLAGS,
      '/test/.pd/feature-flags.yaml',
    );
    expect(result.warnings.some(w => w.includes('prototype'))).toBe(true);
  });

  it('rejects __proto__ when passed as explicit enumerable key', () => {
    const userFlags: Record<string, unknown> = {};
    Object.defineProperty(userFlags, '__proto__', {
      value: { enabled: true },
      enumerable: true,
      writable: true,
      configurable: true,
    });
    const result = computeEffectiveFlags(userFlags, DEFAULT_FEATURE_FLAGS, '/test/.pd/feature-flags.yaml');
    expect(result.warnings.some(w => w.includes('__proto__'))).toBe(true);
  });

  it('Object.hasOwn used for override reads (not in operator)', async () => {
    const { readFileSync } = await import('node:fs');
    const { resolve } = await import('node:path');
    const src = readFileSync(resolve(__dirname, '..', 'feature-flag-contract.ts'), 'utf-8');
    const overrideReads = src.match(/Object\.hasOwn\(/g);
    expect(overrideReads && overrideReads.length).toBeGreaterThanOrEqual(4);
  });
});

describe('new_user_onboarding flag', () => {
  // Maintainer-approved MVP-Core (2026-07-01): promoted from MVP-Quiet (default-off)
  // to MVP-Core (default-on) after explicit maintainer approval. As a core flag it
  // defaults ON and cannot be disabled by omission; explicit emergency disable via
  // `enabled: false` is honored with a warning (see computeEffectiveFlags core branch).
  it('Given DEFAULT_FEATURE_FLAGS, When looked up by id, Then new_user_onboarding is registered as core with default-on (maintainer-approved MVP-Core, 2026-07-01)', () => {
    const flag = DEFAULT_FEATURE_FLAGS.find(f => f.id === 'new_user_onboarding');
    expect(flag).toBeDefined();
    expect(flag?.category).toBe('core');
    expect(flag?.enabled).toBe(true);
    expect(flag?.since).toBe('2026-07-01');
    expect(flag?.description).toContain('onboarding');
    // description must surface the maintainer-approval milestone so the
    // default-on state is traceable to an explicit decision.
    expect(flag?.description).toContain('Maintainer-approved MVP-Core');
  });

  it('Given a core default-on flag, When config explicitly disables it, Then the emergency disable is honored with a warning', () => {
    const result = computeEffectiveFlags(
      { new_user_onboarding: { enabled: false } },
      DEFAULT_FEATURE_FLAGS,
      '/test/.pd/config.yaml',
    );
    expect(result.flags.new_user_onboarding?.enabled).toBe(false);
    expect(result.warnings.some(w => w.includes('new_user_onboarding') && w.includes('core'))).toBe(true);
  });

  it('Given a core default-on flag, When no config is provided, Then new_user_onboarding stays enabled by default', () => {
    const result = computeEffectiveFlags({}, DEFAULT_FEATURE_FLAGS, '/test/.pd/config.yaml');
    expect(result.flags.new_user_onboarding?.enabled).toBe(true);
  });
});

describe('synthetic gone tombstone contract (computeEffectiveFlags)', () => {
  const syntheticGoneRegistry = [
    { id: 'synthetic_retired_route', category: 'gone' as const, enabled: false, since: '2026-08-13', description: 'Synthetic gone tombstone' },
  ];

  it('a stale enabled:true override on a gone tombstone cannot resurrect it', () => {
    const result = computeEffectiveFlags(
      { synthetic_retired_route: { category: 'gone', enabled: true } },
      syntheticGoneRegistry,
      '/test/.pd/config.yaml',
    );
    expect(result.flags.synthetic_retired_route?.enabled).toBe(false);
    expect(result.warnings.some(w => w.includes('synthetic_retired_route') && w.includes('cannot be re-enabled'))).toBe(true);
  });

  it('an explicit gone rollback stays false without warning', () => {
    const result = computeEffectiveFlags(
      { synthetic_retired_route: { category: 'gone', enabled: false } },
      syntheticGoneRegistry,
      '/test/.pd/config.yaml',
    );
    expect(result.flags.synthetic_retired_route?.enabled).toBe(false);
    expect(result.warnings).toEqual([]);
  });

  it('abstraction_layer_v1 tombstone was removed in Batch 1 and emits unknown flag ignored', () => {
    expect(DEFAULT_FEATURE_FLAGS.find(f => f.id === 'abstraction_layer_v1')).toBeUndefined();
    const result = computeEffectiveFlags(
      { abstraction_layer_v1: { category: 'gone', enabled: true } },
      DEFAULT_FEATURE_FLAGS,
      '/test/.pd/config.yaml',
    );
    expect(Object.hasOwn(result.flags, 'abstraction_layer_v1')).toBe(false);
    expect(result.warnings).toContain("flag 'abstraction_layer_v1': unknown flag ignored");
  });
});
