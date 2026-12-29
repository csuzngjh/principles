import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import * as path from 'node:path';
import * as yaml from 'js-yaml';
import { atomicReplaceTextFile, AtomicReplaceCleanupError } from '../../utils/config-file-io.js';
import { generateConfigYamlContent, getConfigYamlPath, resolveDefaultModelForProvider, isValidHttpBaseUrl } from '../../mvp-config.js';
import type { HostPluginStateSummary, HostStateSummaryResult } from '../../install-summary.js';
import {
  WORKBUDDY_PLUGIN_KEY,
  isRecord,
  readHostJsonFile,
  resolveWorkbuddyPaths,
  type WorkbuddyPaths,
} from './paths-and-json.js';
import { applyFeatureFlagLineEdit, WORKBUDDY_FLAG_CATEGORY } from './yaml-feature-editor.js';

// 2026-11-08: the shared state DEFINITIONS for pd-cli health live in
// @principles/install-layout (interpretWorkbuddyPluginState /
// getWorkbuddyHostConfigPaths). The installer does NOT import them at
// runtime: its packaged dist must keep loading against the PUBLISHED
// install-layout (registry-parity smoke, PRI-669/RF-02), and a normal PR
// cannot raise the version floor (release-intent guard N-version). The
// local constants/judgment below are the pinned mirror — a CI parity test
// pins installer state == install-layout state on a fixture matrix (the
// same discipline as the Codex legacy-registration parser mirror).

export type FlagOverrideResult = { ok: true; configPath: string; enabled: boolean } | { ok: false; reason: string; nextAction: string };

/**
 * Pinned mirror of the @principles/core flag-registry default
 * (DEFAULT_FEATURE_FLAGS) for `host.workbuddy` — the flag whose absent-key
 * resolution the read-only `status` projection reports. The runtime import
 * cannot exist: the packaged installer ships self-contained and
 * @principles/core is NOT in its dependencies (PRI-669 gate, see
 * codex-host-installer.ts). workbuddy-flag-default-parity.test.ts fails when
 * this mirror drifts from the core registry, so a future default flip in core
 * cannot leave the projection stale (review finding F1, 2026-12-23: it still
 * assumed "absent = OFF" after host.workbuddy went default-on).
 *
 * `workbuddy_live_keyword_pain` is deliberately NOT mirrored here: its
 * registry default is ON (2026-12-02), but this installer OWNS that flag and
 * writes `enabled: false` unconditionally (2026-11-05 Owner decision —
 * WorkBuddy has no persisted observation writer, so the summary must never
 * claim automatic keyword Pain as a live capability). `keywordPainEnabled`
 * below therefore stays explicit-true-only: an absent key is pre-normalization
 * residue the next install run materializes as false.
 */
export const WORKBUDDY_GOVERNANCE_FLAG_DEFAULTS: Readonly<{
  'host.workbuddy': boolean;
}> = {
  'host.workbuddy': true,
};

/**
 * The explicit boolean an override entry holds — undefined when the entry is
 * absent, not a mapping, or its `enabled` is not a boolean. This mirrors the
 * production resolver (computeEffectiveFlags): only a real boolean wins;
 * every other shape keeps the registry default.
 */
function explicitFlagEnabled(entry: unknown): boolean | undefined {
  if (!isRecord(entry)) return undefined;
  const {enabled} = entry;
  return typeof enabled === 'boolean' ? enabled : undefined;
}

/**
 * Enable/disable `features.host.workbuddy.enabled` in the GOVERNANCE
 * workspace's .pd/config.yaml with a line-targeted edit (comments and unknown
 * keys preserved), creating a loader-valid config from the installer template
 * when absent. Atomic write; round-trip verified.
 */

/**
 * PRI-1064 (Owner directive 2026-10-31): governance is ON by default at
 * install time. The only state preserved as OFF is an EXPLICIT opt-out
 * (`enabled: false` the Owner wrote). A pre-existing config with sparse
 * flags (e.g. left by a failed install round) no longer silently keeps
 * governance off — the user saw "Install complete!" while every hook
 * skipped with host.workbuddy_disabled.
 * Both entries are validated and atomically committed in one file write;
 * an already-correct config is left byte-identical (no rewrite).
 *
 * 2026-11-05 (Owner decision): `workbuddy_live_keyword_pain` is written
 * `enabled: false` unconditionally. WorkBuddy has no persisted observation
 * writer, so the automatic keyword path can only end as `observation_only`
 * (an abandoned marker, never a Pain row). Leaving the flag ON made install
 * output claim an automatic capability that does not exist. The flag id stays
 * (it is part of the feature-flag contract and may exist in old configs), but
 * the installer never turns it on.
 */
export function ensureWorkbuddyGovernanceEnabled(
  governanceDir: string,
  options: { persist?: boolean; atomicReplace?: typeof atomicReplaceTextFile } = {},
): FlagOverrideResult & {
  hostExplicitOff: boolean;
  keywordExplicitOff: boolean;
  /** The keyword gate as it actually reads back after the migration. */
  keywordPainEnabled: boolean;
  changed: boolean;
  /** Exact content that became live (success OR committed-cleanup failure). */
  writtenContent?: string;
  /** True when the rename committed but temp-dir cleanup failed: this IS a write. */
  committed?: boolean;
  /** Present on a committed-cleanup failure so the caller can register the write. */
  configPath?: string;
} {
  const persist = options.persist !== false;
  const atomicReplace = options.atomicReplace ?? atomicReplaceTextFile;
  const configPath = path.join(governanceDir, '.pd', 'config.yaml');
  let rawText: string;
  try { rawText = readFileSync(configPath, 'utf-8'); }
  catch {
    return {
      ok: false,
      reason: 'fresh_workbuddy_config_unreadable',
      nextAction: `Fix the YAML by hand (the installer never rewrites the whole file), then retry. Affected file: ${configPath}.`,
      hostExplicitOff: false,
      keywordExplicitOff: false,
      keywordPainEnabled: false,
      changed: false,
    };
  }
  let raw: unknown;
  try { raw = yaml.load(rawText); }
  catch {
    return {
      ok: false,
      reason: 'fresh_workbuddy_config_unreadable',
      nextAction: `Fix the YAML by hand (the installer never rewrites the whole file), then retry. Affected file: ${configPath}.`,
      hostExplicitOff: false,
      keywordExplicitOff: false,
      keywordPainEnabled: false,
      changed: false,
    };
  }
  if (!isRecord(raw) || !isRecord(raw.features)) {
    return { ok: false, reason: 'fresh_workbuddy_features_invalid', nextAction: 'Governance config needs a features mapping.', hostExplicitOff: false, keywordExplicitOff: false, keywordPainEnabled: false, changed: false };
  }
  const oldHost = raw.features['host.workbuddy'];
  const oldKeyword = raw.features.workbuddy_live_keyword_pain;
  const hostExplicitOff = isRecord(oldHost) && oldHost.enabled === false;
  const keywordExplicitOff = isRecord(oldKeyword) && oldKeyword.enabled === false;
  // Read-only mode (`status`): never write, and resolve the host gate the way
  // the RUNTIME resolves it — an explicit boolean wins, and an absent/malformed
  // key falls to the registry default (computeEffectiveFlags resolves defaults
  // at READ time, so an upgraded install whose config lacks the key is ON
  // since the 2026-12-22 default flip). hostExplicitOff stays an EXPLICIT
  // `enabled: false` only. The keyword gate keeps its explicit-true-only
  // projection: this installer owns that flag and always materializes
  // enabled:false (2026-11-05 Owner decision, see
  // WORKBUDDY_GOVERNANCE_FLAG_DEFAULTS above).
  if (!persist) {
    return {
      ok: true, configPath,
      enabled: explicitFlagEnabled(oldHost) ?? WORKBUDDY_GOVERNANCE_FLAG_DEFAULTS['host.workbuddy'],
      hostExplicitOff, keywordExplicitOff,
      keywordPainEnabled: explicitFlagEnabled(oldKeyword) === true,
      changed: false,
    };
  }
  // The keyword gate: a fresh install still materializes enabled:false
  // (2026-11-05), but an EXPLICIT enabled:true is the Owner's own choice —
  // the Console's 「开启实时识别」 (SPEC-PD-MULTI-HOST-GOVERNANCE-CONSOLE-001
  // §3.2 / M1) — and an upgrade run never clobbers it back. The November
  // rationale for forcing false (no persisted observation writer) is gone:
  // WB-1 landed the identity mapping and the awaiting-evidence store.
  const keywordExplicitOn = isRecord(oldKeyword) && oldKeyword.enabled === true;
  const alreadyCorrect = isRecord(oldHost) && oldHost.enabled === !hostExplicitOff && oldHost.category === WORKBUDDY_FLAG_CATEGORY
    && isRecord(oldKeyword) && oldKeyword.enabled === keywordExplicitOn && oldKeyword.category === WORKBUDDY_FLAG_CATEGORY;
  if (alreadyCorrect) {
    return { ok: true, configPath, enabled: !hostExplicitOff, hostExplicitOff, keywordExplicitOff, keywordPainEnabled: keywordExplicitOn, changed: false };
  }

  // Line-targeted edits: only the two flag blocks change; every comment,
  // unknown feature and unrelated byte outside them is verified unchanged.
  const edits: { flagId: string; enabled: boolean }[] = [
    { flagId: 'host.workbuddy', enabled: !hostExplicitOff },
    { flagId: 'workbuddy_live_keyword_pain', enabled: keywordExplicitOn },
  ];
  let next = rawText;
  for (const edit of edits) {
    const outcome = applyFeatureFlagLineEdit(next, {
      flagId: edit.flagId,
      enabled: edit.enabled,
      category: WORKBUDDY_FLAG_CATEGORY,
      configPath,
    });
    if (!outcome.ok) {
      return { ok: false, reason: outcome.reason, nextAction: outcome.nextAction, hostExplicitOff, keywordExplicitOff, keywordPainEnabled: keywordExplicitOn, changed: false };
    }
    ({ next } = outcome);
  }

  // The summary must report the gate that the config ACTUALLY holds, not the
  // value we intended to write. `applyFeatureFlagLineEdit` has already parsed
  // `next` successfully, so this read only feeds the summary.
  const finalParsed: unknown = yaml.load(next);
  const finalFeatures = isRecord(finalParsed) ? finalParsed.features : undefined;
  const finalKeyword = isRecord(finalFeatures) ? finalFeatures.workbuddy_live_keyword_pain : undefined;
  const keywordPainEnabled = isRecord(finalKeyword) && finalKeyword.enabled === true;

  try {
    atomicReplace(configPath, next);
  } catch (error) {
    // COMMITTED-BUT-CLEANUP-FAILED is a real write: the new bytes are live.
    // Reporting a plain "write failed" here would leave the changed config out
    // of the transaction, so compensation would never restore it (P1).
    if (error instanceof AtomicReplaceCleanupError && error.committed) {
      return {
        ok: false, configPath,
        reason: `fresh_workbuddy_flag_write_committed_but_cleanup_failed: ${error.message}`,
        nextAction: 'Repair config storage and retry; the governance config was already changed and must be rolled back.',
        hostExplicitOff, keywordExplicitOff, keywordPainEnabled,
        changed: true, committed: true, writtenContent: next,
      };
    }
    return { ok: false, reason: 'fresh_workbuddy_flag_write_failed', nextAction: 'Repair config storage and retry.', hostExplicitOff, keywordExplicitOff, keywordPainEnabled, changed: false };
  }
  return { ok: true, configPath, enabled: !hostExplicitOff, hostExplicitOff, keywordExplicitOff, keywordPainEnabled, changed: true, writtenContent: next };
}

/**
 * The single plugin-state judgment: registration (registry) and enablement
 * (settings) are INDEPENDENT facts and neither may be inferred from the other
 * (OD-03). Extracted so the install path and the read-only `status` path share
 * exactly one implementation.
 */
export function readWorkbuddyPluginState(p: WorkbuddyPaths): HostPluginStateSummary {
  // Pinned mirror of install-layout's interpretWorkbuddyPluginState — the
  // shared judgment pd-cli health applies. A CI parity test
  // (workbuddy-plugin-state-parity.test.ts) pins the two implementations to
  // identical outputs on a fixture matrix; a runtime import cannot exist
  // here because the packaged installer must keep loading against the
  // PUBLISHED install-layout (registry-parity smoke, PRI-669/RF-02; the
  // release-intent guard N-version forbids raising the version floor in a
  // normal PR).
  const registry = readHostJsonFile(p.registryPath);
  const registered = registry.ok && registry.existed && isRecord(registry.value.plugins)
    ? Object.hasOwn(registry.value.plugins, WORKBUDDY_PLUGIN_KEY)
    : false;
  const settings = readHostJsonFile(p.settingsPath);
  const enabledPlugins = settings.ok && isRecord(settings.value?.enabledPlugins) ? settings.value.enabledPlugins : undefined;
  const raw = enabledPlugins === undefined ? undefined : enabledPlugins[WORKBUDDY_PLUGIN_KEY];
  return {
    registered,
    registryReadable: registry.ok,
    enabled: typeof raw === 'boolean' ? raw : null,
  };
}

/**
 * Read-only host state projection for the installer's `status` command.
 *
 * It reports the SAME three independent facts the install summary reports —
 * registry presence, enablement, governance gates — and is rendered by the
 * SAME authority (`formatHostStateSummary`). It never writes: an unreadable
 * source becomes UNKNOWN/UNREADABLE, never a guessed value.
 */
export function readWorkbuddyHostState(homeDir: string): HostStateSummaryResult {
  const p = resolveWorkbuddyPaths(homeDir);
  const pluginState = readWorkbuddyPluginState(p);
  const governance = ensureWorkbuddyGovernanceEnabled(p.governanceDir, { persist: false });
  if (!governance.ok) {
    const configPath = path.join(p.governanceDir, '.pd', 'config.yaml');
    return {
      success: true,
      hostId: 'workbuddy',
      pluginState,
      governance: {
        enabled: false,
        explicitOptOut: false,
        configPath,
        readable: false,
        unreadableReason: `${governance.reason} (${configPath})`,
      },
    };
  }
  return {
    success: true,
    hostId: 'workbuddy',
    pluginState,
    governance: {
      enabled: governance.enabled,
      explicitOptOut: governance.hostExplicitOff,
      keywordPainEnabled: governance.keywordPainEnabled,
      configPath: governance.configPath,
      readable: true,
    },
  };
}

/**
 * PRI-1064 review: the install summary must state the governance gate
 * truthfully.
 *
 * 2026-11-05 (Owner decision): WorkBuddy has no persisted observation writer,
 * so automatic Pain detection is UNSUPPORTED there — every keyword candidate
 * ends as `observation_only` and is never persisted. The summary therefore
 * NEVER reports keyword Pain as ON; it states the actual intake path (the
 * explicit `PD记录痛苦：` prefix) instead. Reporting the keyword gate as ON was
 * a false capability claim of exactly the kind this change set out to remove.
 */
export function describeGovernanceDefaults(
  state: { hostExplicitOff: boolean; keywordExplicitOff: boolean; changed: boolean } | null,
  governanceDir: string,
): string {
  if (state === null) {
    return ` Governance flag state is UNKNOWN — no governance config exists at ${governanceDir} (run "pd runtime init --workspace ${governanceDir}", then re-run the installer).`;
  }
  const manualIntake = 'Automatic Pain detection is not available in WorkBuddy; record pain with the explicit prefix "PD记录痛苦：".';
  if (state.hostExplicitOff) {
    return ` WorkBuddy governance is OFF — your explicit opt-out (features.host.workbuddy.enabled=false) was preserved; four-term keyword Pain detection is OFF${state.keywordExplicitOff ? ' (the OFF setting was preserved)' : ' (automatic detection is unavailable in WorkBuddy, so it is kept OFF)'}. ${manualIntake}`;
  }
  const hostState = ` WorkBuddy governance is ON${state.changed ? ' (enabled by this install)' : ' (already enabled)'} — this flag only acts through the plugin/hook channel, so it has no effect until the plugin is enabled in WorkBuddy`;
  const keywordState = state.keywordExplicitOff
    ? 'four-term keyword Pain detection is OFF — the OFF setting was preserved (an explicit Owner opt-out is never overridden)'
    : 'four-term keyword Pain detection is OFF — automatic detection is unavailable in WorkBuddy, so it is kept OFF';
  return `${hostState}; ${keywordState}. ${manualIntake}`;
}

/**
 * Generic line-targeted flag editor (flag id + registry category are
 * parameters). Writes only the flag's `enabled`/`category` lines, keeps every
 * other byte intact, and fails closed when the block cannot be located safely.
 */
export function setWorkbuddyFeatureFlag(
  governanceDir: string,
  flag: { flagId: string; enabled: boolean; category: string },
): FlagOverrideResult {
  const { flagId, enabled, category } = flag;
  const configDir = path.join(governanceDir, '.pd');
  const configPath = path.join(configDir, 'config.yaml');
  let raw: string;
  if (existsSync(configPath)) {
    try {
      raw = readFileSync(configPath, 'utf-8');
    } catch (error) {
      return { ok: false, reason: `config_read_failed: ${configPath} (${error instanceof Error ? error.message : String(error)})`, nextAction: 'Fix file permissions and retry.' };
    }
    // A config that cannot parse is a hard stop (rc-3) — never edited blind.
    try {
      yaml.load(raw);
    } catch (error) {
      return {
        ok: false,
        reason: `config_unparsable: ${configPath} is not valid YAML (${error instanceof Error ? error.message : String(error)}). No write was performed.`,
        nextAction: 'Fix or delete the malformed config.yaml by hand, then retry.',
      };
    }
  } else {
    raw = generateConfigYamlContent();
  }

  const outcome = applyFeatureFlagLineEdit(raw, { flagId, enabled, category, configPath });
  if (!outcome.ok) return outcome;

  try {
    mkdirSync(configDir, { recursive: true });
    atomicReplaceTextFile(configPath, outcome.next);
  } catch (error) {
    return { ok: false, reason: `config_write_failed: ${configPath} (${error instanceof Error ? error.message : String(error)})`, nextAction: 'Fix permissions/free the file and retry.' };
  }
  return { ok: true, configPath, enabled };
}

export function setWorkbuddyGovernanceFlag(governanceDir: string, enabled: boolean): FlagOverrideResult {
  return setWorkbuddyFeatureFlag(governanceDir, { flagId: 'host.workbuddy', enabled, category: WORKBUDDY_FLAG_CATEGORY });
}

/** Read the explicit host.workbuddy override state (null = no explicit override → the registry default applies; default ON since 2026-12-22, see WORKBUDDY_GOVERNANCE_FLAG_DEFAULTS). */
export function readWorkbuddyGovernanceFlagOverride(governanceDir: string): boolean | null {
  const configPath = path.join(governanceDir, '.pd', 'config.yaml');
  if (!existsSync(configPath)) return null;
  try {
    const parsed: unknown = yaml.load(readFileSync(configPath, 'utf-8'));
    if (!isRecord(parsed) || !isRecord(parsed.features)) return null;
    const entry = parsed.features['host.workbuddy'];
    if (!isRecord(entry) || typeof entry.enabled !== 'boolean') return null;
    return entry.enabled;
  } catch {
    return null;
  }
}

// ─── Governance LLM runtime profile (round-3 remediation P1) ────────────────

/**
 * Profile id the installer writes — the same id `generateConfigYamlContent`
 * pre-fills for the project config (Fix-4 shape), so the WorkBuddy governance
 * profile and the other hosts' project profile have ONE shape.
 */
export const GOVERNANCE_PROFILE_ID = 'pd.default';

type GovernanceProfileApplyResult =
  | {
    ok: true;
    configPath: string;
    writtenContent: string;
    profileId: string;
    /** The model actually written (explicit, preserved, or per-provider default). */
    model: string;
    /** Agents whose EXPLICIT per-agent runtimeProfile still points elsewhere
     *  after the override (legacy init rows / Owner rows). Reported, never
     *  silently overridden (round-4 S1). */
    pendingAgents: string[];
  }
  | {
    ok: false;
    reason: string;
    nextAction: string;
    /** True when the rename committed but temp-dir cleanup failed: bytes ARE live. */
    committed?: boolean;
    writtenContent?: string;
    configPath?: string;
  };

/**
 * Apply the install-collected LLM runtime profile (--provider/--api-key-env/
 * --model/--base-url) to the GOVERNANCE workspace's .pd/config.yaml — the
 * single config the WorkBuddy worker/console/hook chain reads (round-3 P1:
 * the main installer previously wrote the profile into the PROJECT
 * config.yaml while this host's governance workspace kept the runtime-init
 * defaults, so the diagnostician had no usable profile).
 *
 * Semantics (frozen remediation contract):
 * - explicit install profile ⇒ override `runtimeProfiles.pd.default` (same
 *   write shape as generateConfigYamlContent; unknown extra fields of an
 *   existing pd.default such as baseUrl/maxTokens are preserved) and point
 *   `internalAgents.defaultRuntime` + the diagnostician binding at it.
 *   Other profiles and every other agent binding are preserved; the
 *   diagnostician's `enabled` kill switch is never touched (PRI-638: Owner
 *   capability authority stays with the Owner).
 * - Model (round-4 S2): an explicit non-empty --model wins; when --model is
 *   omitted, an existing non-empty pd.default model is PRESERVED
 *   (existing-coverage contract) and otherwise the shared per-provider
 *   default (resolveDefaultModelForProvider) is applied so the profile is
 *   genuinely ready. An explicit BLANK --model fails loud — it never passes
 *   validation and never writes an empty model.
 * - Pending-config honesty (round-4 S1): agents whose EXPLICIT per-agent
 *   runtimeProfile still points elsewhere after the override (legacy init
 *   rows indistinguishable from Owner choices) are returned as
 *   `pendingAgents` for the installer result — kept as-is, never silently
 *   rebound.
 * - Only `apiKeyEnv` (an environment variable NAME) is ever written — no key
 *   material reaches config, logs or errors.
 * - The leading comment header of the existing config is preserved; the
 *   rewrite carries an explicit installer marker so the provenance of the
 *   override stays observable. (Inline comments inside the rewritten nested
 *   blocks cannot survive a parse-mutate-dump edit; the previous content is
 *   only ever replaced atomically AFTER a full round-trip verification.)
 * - Round-trip verified loader-grade (JSON_SCHEMA parse + non-empty
 *   provider/model/apiKeyEnv + binding assertions) BEFORE the atomic replace;
 *   any mismatch or write failure leaves the file untouched and fails the
 *   install loudly (rc-3/rc-9).
 *
 * Module-private: the only writer/reader is install() below (step 6.5); the
 * regression suite exercises it through the REAL install() boundary.
 */
export function applyWorkbuddyGovernanceRuntimeProfile(
  governanceDir: string,
  profile: { readonly provider?: string; readonly model?: string; readonly apiKeyEnv?: string; readonly baseUrl?: string },
  atomicReplace: typeof atomicReplaceTextFile = atomicReplaceTextFile,
): GovernanceProfileApplyResult {
  // rc-1/rc-3: validate here — upstream CLI validation is not trusted as a
  // substitute for a guard at the write boundary.
  const provider = typeof profile.provider === 'string' ? profile.provider.trim() : '';
  const apiKeyEnv = typeof profile.apiKeyEnv === 'string' ? profile.apiKeyEnv.trim() : '';
  if (provider.length === 0 || apiKeyEnv.length === 0) {
    return {
      ok: false,
      reason: `workbuddy_governance_profile_invalid: --provider/--api-key-env must both be non-empty (got provider=${JSON.stringify(provider || undefined)}, apiKeyEnv=${JSON.stringify(apiKeyEnv || undefined)}).`,
      nextAction: 'Re-run the installer with both --provider <openai|anthropic|deepseek> and --api-key-env <ENV_VAR_NAME>.',
    };
  }
  // Round-4 R3 / round-5 S3: an explicit --base-url must be a usable http(s)
  // endpoint — pi-ai treats its PRESENCE as "custom endpoint, skip the model
  // catalog", so a junk value would silently break every governance LLM call.
  // EXPLICIT blank fails loud (same rule as blank --model); validity is real
  // URL parsing via the ONE shared validation (a prefix regex let `https://`
  // through — round-5 independent repro round5-badurl-results.json).
  const baseUrlRaw = typeof profile.baseUrl === 'string' ? profile.baseUrl : undefined;
  const baseUrl = baseUrlRaw !== undefined ? baseUrlRaw.trim() : '';
  if (baseUrlRaw !== undefined && baseUrl.length === 0) {
    return {
      ok: false,
      reason: `workbuddy_governance_profile_invalid: --base-url was given but blank. Pass a valid http(s) endpoint URL, or omit --base-url to use the provider default.`,
      nextAction: 'Re-run the installer with --base-url <https endpoint> (or omit it).',
    };
  }
  if (baseUrl.length > 0 && !isValidHttpBaseUrl(baseUrl)) {
    return {
      ok: false,
      reason: `workbuddy_governance_profile_invalid: --base-url "${baseUrl}" is not a valid http(s) URL with a hostname.`,
      nextAction: 'Re-run the installer with --base-url <https endpoint> (or omit it to use the provider default).',
    };
  }
  // Round-4 S2: a blank --model is an EXPLICIT invalid value — reject it
  // instead of silently treating it as omitted (an empty written model would
  // fail the resolver later with needs_setup).
  if (typeof profile.model === 'string' && profile.model.trim().length === 0) {
    return {
      ok: false,
      reason: `workbuddy_governance_profile_invalid: --model was given but blank. Pass a non-empty model id, or omit --model to keep the existing configured model (or apply the per-provider default).`,
      nextAction: 'Re-run the installer with --model <model-id> (or without --model).',
    };
  }
  const modelArg = typeof profile.model === 'string' ? profile.model.trim() : '';

  const configPath = getConfigYamlPath(governanceDir);
  if (!existsSync(configPath)) {
    return {
      ok: false,
      reason: `workbuddy_governance_profile_read_failed: ${configPath} does not exist after governance initialization.`,
      nextAction: `Re-run the installer; if it repeats, run "pd runtime init --confirm --workspace ${governanceDir}" manually to see the underlying error.`,
    };
  }
  let raw: string;
  try {
    raw = readFileSync(configPath, 'utf-8');
  } catch (error) {
    return {
      ok: false,
      reason: `workbuddy_governance_profile_read_failed: ${configPath} (${error instanceof Error ? error.message : String(error)}).`,
      nextAction: 'Close other tools holding the config file, check permissions, then re-run the installer.',
    };
  }
  // A config that cannot parse is a hard stop (rc-3) — never edited blind.
  let parsed: unknown;
  try {
    parsed = yaml.load(raw);
  } catch (error) {
    return {
      ok: false,
      reason: `workbuddy_governance_profile_unparsable: ${configPath} is not valid YAML (${error instanceof Error ? error.message : String(error)}). No write was performed.`,
      nextAction: 'Fix or delete the malformed governance config.yaml, then re-run the installer.',
    };
  }
  // rc-2: structural guards with explicit narrowing — the sections the edit
  // touches must already exist (a loader-valid config always carries them).
  const configRecord = isRecord(parsed) ? parsed : undefined;
  const runtimeProfiles = configRecord !== undefined && isRecord(configRecord.runtimeProfiles) ? configRecord.runtimeProfiles : undefined;
  const internalAgents = configRecord !== undefined && isRecord(configRecord.internalAgents) ? configRecord.internalAgents : undefined;
  const agentBindings = internalAgents !== undefined && isRecord(internalAgents.agents) ? internalAgents.agents : undefined;
  if (runtimeProfiles === undefined || internalAgents === undefined || agentBindings === undefined) {
    return {
      ok: false,
      reason: `workbuddy_governance_profile_invalid_structure: ${configPath} is missing runtimeProfiles/internalAgents (the loader would reject it). No write was performed.`,
      nextAction: `Restore a loader-valid governance config ("pd runtime init --confirm --workspace ${governanceDir}" never overwrites an existing file — fix the sections manually), then re-run the installer.`,
    };
  }

  // Preserve unknown extra fields of an existing pd.default (baseUrl,
  // timeoutMs, maxTokens, …); the install-collected fields win.
  const existingProfile = isRecord(runtimeProfiles[GOVERNANCE_PROFILE_ID]) ? runtimeProfiles[GOVERNANCE_PROFILE_ID] : {};
  // Round-4 S2 model resolution: explicit --model wins; omitted → preserve
  // the existing valid model (existing-coverage contract); otherwise apply
  // the shared per-provider default. No path writes an empty model.
  const existingModel = typeof existingProfile.model === 'string' ? existingProfile.model.trim() : '';
  let model = modelArg;
  if (model.length === 0) {
    if (existingModel.length > 0) {
      model = existingModel;
    } else {
      model = resolveDefaultModelForProvider(provider);
      if (model.length === 0) {
        return {
          ok: false,
          reason: `workbuddy_governance_profile_model_unresolvable: --model was omitted and provider '${provider}' has no known default model.`,
          nextAction: 'Re-run the installer with --model <model-id> for the selected provider.',
        };
      }
    }
  }
  runtimeProfiles[GOVERNANCE_PROFILE_ID] = {
    ...existingProfile,
    type: 'pi-ai',
    provider,
    model,
    apiKeyEnv,
    // Custom endpoint only when collected; an existing pd.default.baseUrl
    // survives via the spread above when the arg is omitted.
    ...(baseUrl.length > 0 ? { baseUrl } : {}),
  };
  internalAgents.defaultRuntime = GOVERNANCE_PROFILE_ID;
  // Preserve the diagnostician's other binding fields (its `enabled` kill
  // switch stays Owner-authoritative — PRI-638 — never re-enabled here).
  const existingBinding = isRecord(agentBindings.diagnostician) ? agentBindings.diagnostician : {};
  agentBindings.diagnostician = { ...existingBinding, runtimeProfile: GOVERNANCE_PROFILE_ID };
  // Round-4 S1 pending-config honesty: agents whose EXPLICIT per-agent row
  // still points elsewhere (legacy init rows / Owner rows — indistinguishable
  // here, so never overridden) keep resolving to their own profile. Report
  // them; the installer result carries the honest state and the rebind path.
  // Data-driven from the config's own agents map — no second agent-name list.
  const pendingAgents = Object.keys(agentBindings).filter((name) => {
    const binding = agentBindings[name];
    return isRecord(binding)
      && typeof binding.runtimeProfile === 'string'
      && binding.runtimeProfile !== GOVERNANCE_PROFILE_ID;
  });

  // Preserve the leading comment header (the "single source of truth" banner
  // pd runtime init writes) and mark the installer override.
  const headerLines: string[] = [];
  for (const line of raw.split('\n')) {
    const trimmed = line.trim();
    if (trimmed === '' && headerLines.length === 0) continue;
    if (trimmed.startsWith('#')) headerLines.push(line);
    else break;
  }
  const marker = '# runtimeProfiles.pd.default + internalAgents default/diagnostician binding written by the Principles Disciple installer (--provider/--api-key-env/--model/--base-url).';
  const body = yaml.dump(parsed, { lineWidth: -1, quoteStyle: 'double' });
  const next = headerLines.length > 0 ? `${headerLines.join('\n')}\n${marker}\n${body}` : `${marker}\n${body}`;

  // Round-trip verification, loader-grade: parse with the SAME schema the
  // production loader uses and assert exactly what the install promised
  // before anything touches the disk.
  let verify: unknown;
  try {
    verify = yaml.load(next, { schema: yaml.JSON_SCHEMA });
  } catch (error) {
    return {
      ok: false,
      reason: `workbuddy_governance_profile_rewrite_invalid: verification parse failed (${error instanceof Error ? error.message : String(error)}). Nothing was written.`,
      nextAction: 'Report this failure — the profile edit produced invalid YAML.',
    };
  }
  const verifiedRecord = isRecord(verify) ? verify : undefined;
  const verifiedProfiles = verifiedRecord !== undefined && isRecord(verifiedRecord.runtimeProfiles) ? verifiedRecord.runtimeProfiles : undefined;
  const verifiedInternal = verifiedRecord !== undefined && isRecord(verifiedRecord.internalAgents) ? verifiedRecord.internalAgents : undefined;
  const verifiedAgentBindings = verifiedInternal !== undefined && isRecord(verifiedInternal.agents) ? verifiedInternal.agents : undefined;
  const verifiedProfile = verifiedProfiles !== undefined ? verifiedProfiles[GOVERNANCE_PROFILE_ID] : undefined;
  const verifiedBinding = verifiedAgentBindings !== undefined ? verifiedAgentBindings.diagnostician : undefined;
  const verifyOk = isRecord(verifiedProfile)
    && verifiedProfile.type === 'pi-ai'
    && verifiedProfile.provider === provider && provider.length > 0
    && verifiedProfile.model === model && typeof model === 'string' && model.length > 0
    && verifiedProfile.apiKeyEnv === apiKeyEnv && apiKeyEnv.length > 0
    // A requested custom endpoint must survive the round trip (dropping it
    // would silently reintroduce provider catalog validation).
    && (baseUrl.length === 0 || verifiedProfile.baseUrl === baseUrl)
    && verifiedInternal !== undefined
    && verifiedInternal.defaultRuntime === GOVERNANCE_PROFILE_ID
    && isRecord(verifiedBinding)
    && verifiedBinding.runtimeProfile === GOVERNANCE_PROFILE_ID;
  if (!verifyOk) {
    return {
      ok: false,
      reason: 'workbuddy_governance_profile_rewrite_mismatch: round-trip verification did not observe the requested profile + binding. Nothing was written.',
      nextAction: 'Report this failure with the governance config.yaml content.',
    };
  }

  try {
    mkdirSync(path.dirname(configPath), { recursive: true });
    atomicReplace(configPath, next);
  } catch (error) {
    // A committed rename with a failed temp cleanup is NOT "left unchanged".
    // Surface the committed bytes so the install transaction registers the
    // write and compensation can restore the previous config (P1).
    if (error instanceof AtomicReplaceCleanupError && error.committed) {
      return {
        ok: false,
        reason: `workbuddy_governance_profile_write_committed_but_cleanup_failed: ${configPath} was already replaced (${error.message}).`,
        nextAction: `Check permissions under ${path.dirname(configPath)}; the governance config was changed and must enter rollback.`,
        committed: true, writtenContent: next, configPath,
      };
    }
    return {
      ok: false,
      reason: `workbuddy_governance_profile_write_failed: could not write ${configPath} (${error instanceof Error ? error.message : String(error)}). The previous governance config was left unchanged.`,
      nextAction: `Check permissions under ${path.dirname(configPath)}, close tools holding the file, then re-run the installer.`,
    };
  }
  return { ok: true, configPath, writtenContent: next, profileId: GOVERNANCE_PROFILE_ID, model, pendingAgents };
}
