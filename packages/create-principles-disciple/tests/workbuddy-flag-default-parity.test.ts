/**
 * Parity pin: the installer's read-only governance projection
 * (`ensureWorkbuddyGovernanceEnabled` with `persist:false`) must resolve
 * `host.workbuddy` EXACTLY the way the production runtime resolves it
 * (`computeEffectiveFlags` over `DEFAULT_FEATURE_FLAGS`), so `pd setup status`
 * never contradicts the runtime's actual gate (review finding F1, 2026-12-23:
 * the projection still assumed "absent = OFF" after host.workbuddy flipped
 * default-on).
 *
 * The installer's runtime code cannot import @principles/core (PRI-669 gate:
 * the packaged installer ships self-contained and @principles/core is NOT in
 * its dependencies), so governance-config.ts carries a pinned mirror constant
 * (WORKBUDDY_GOVERNANCE_FLAG_DEFAULTS) plus the resolver's explicit-wins /
 * default-falls shape. THIS matrix is the single-semantic-definition
 * guarantee, same discipline as workbuddy-plugin-state-parity.test.ts:
 * a future default flip in core must consciously update BOTH sides, and the
 * registry-parity assertions below fail until it does.
 *
 * `workbuddy_live_keyword_pain` is asserted with its deliberate installer-owned
 * semantics (explicit true only, absent/malformed → false), NOT the runtime
 * default: the installer writes that flag `enabled: false` unconditionally
 * (2026-11-05 Owner decision — WorkBuddy has no persisted observation writer),
 * so the projection must never claim the automatic capability.
 */
import { describe, expect, it } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import * as yaml from 'js-yaml';
import { computeEffectiveFlags, DEFAULT_FEATURE_FLAGS } from '@principles/core/runtime';
import {
  ensureWorkbuddyGovernanceEnabled,
  WORKBUDDY_GOVERNANCE_FLAG_DEFAULTS,
} from '../src/installers/workbuddy-host-installer.js';

const TMP = fs.realpathSync(os.tmpdir());

function seedGovernance(featuresYaml: string): { dir: string; configPath: string } {
  const dir = fs.mkdtempSync(path.join(TMP, 'pd-wb-flag-parity-'));
  const configPath = path.join(dir, '.pd', 'config.yaml');
  fs.mkdirSync(path.dirname(configPath), { recursive: true });
  fs.writeFileSync(configPath, `version: 1\n${featuresYaml}`, 'utf8');
  return { dir, configPath };
}

function featuresOf(configPath: string): Record<string, unknown> {
  const parsed: unknown = yaml.load(fs.readFileSync(configPath, 'utf8'));
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('fixture config is not a mapping');
  const features = (parsed as Record<string, unknown>).features;
  if (features === null || typeof features !== 'object' || Array.isArray(features)) throw new Error('fixture config has no features mapping');
  return features as Record<string, unknown>;
}

/** The production resolution for one flag id, from the SAME features mapping. */
function runtimeResolvedEnabled(userFlags: Record<string, unknown>, flagId: string): boolean {
  const effective = computeEffectiveFlags(userFlags, DEFAULT_FEATURE_FLAGS, 'memory://flag-parity');
  const flag = effective.flags[flagId];
  if (flag === undefined) throw new Error(`flag ${flagId} missing from the effective flag set`);
  return flag.enabled;
}

interface MatrixRow {
  name: string;
  featuresYaml: string;
}

// Every shape the read-only projection can observe, including the disagreeing
// combinations (explicit host value vs absent keyword value and vice versa).
const MATRIX: MatrixRow[] = [
  { name: 'both keys absent (sparse failed-install residue)', featuresYaml: 'features: {}\n' },
  {
    name: 'host explicit ON, keyword absent',
    featuresYaml: 'features:\n  host.workbuddy:\n    enabled: true\n    category: quiet\n',
  },
  {
    name: 'host explicit OFF, keyword absent',
    featuresYaml: 'features:\n  host.workbuddy:\n    enabled: false\n    category: quiet\n',
  },
  {
    name: 'host absent, keyword explicit ON',
    featuresYaml: 'features:\n  workbuddy_live_keyword_pain:\n    enabled: true\n    category: quiet\n',
  },
  {
    name: 'host explicit OFF, keyword explicit ON (disagreeing combination)',
    featuresYaml: 'features:\n  host.workbuddy:\n    enabled: false\n    category: quiet\n  workbuddy_live_keyword_pain:\n    enabled: true\n    category: quiet\n',
  },
  { name: 'host entry is a bare scalar (malformed)', featuresYaml: 'features:\n  host.workbuddy: "yes"\n' },
  { name: 'host entry has enabled: "true" (non-boolean)', featuresYaml: 'features:\n  host.workbuddy:\n    enabled: "true"\n' },
];

describe('workbuddy governance flag default parity with @principles/core', () => {
  it('pins the installer mirror to the core registry (same id, quiet category, same default)', () => {
    for (const [flagId, mirroredDefault] of Object.entries(WORKBUDDY_GOVERNANCE_FLAG_DEFAULTS)) {
      const flag = DEFAULT_FEATURE_FLAGS.find((entry) => entry.id === flagId);
      expect(flag, `core registry must still define ${flagId}`).toBeDefined();
      expect(flag?.category, `${flagId} must stay quiet`).toBe('quiet');
      expect(
        flag?.enabled,
        `WORKBUDDY_GOVERNANCE_FLAG_DEFAULTS['${flagId}'] (${mirroredDefault}) drifted from the core registry default (${flag?.enabled}) — update the installer mirror in the SAME change as the core default flip`,
      ).toBe(mirroredDefault);
    }
    // The mirror covers the host gate exactly; workbuddy_live_keyword_pain is
    // deliberately outside it (installer-owned explicit-true-only projection).
    expect(Object.keys(WORKBUDDY_GOVERNANCE_FLAG_DEFAULTS).sort()).toEqual(['host.workbuddy']);
  });

  for (const row of MATRIX) {
    it(`resolves like the runtime: ${row.name}`, () => {
      const { dir, configPath } = seedGovernance(row.featuresYaml);
      try {
        const before = fs.readFileSync(configPath, 'utf8');
        const result = ensureWorkbuddyGovernanceEnabled(dir, { persist: false });
        expect(result.ok).toBe(true);
        if (!result.ok) return;
        const userFlags = featuresOf(configPath);
        // The host gate must match the production resolver exactly.
        expect(result.enabled).toBe(runtimeResolvedEnabled(userFlags, 'host.workbuddy'));
        // The keyword gate is installer-owned (explicit true only), so it must
        // match the runtime ONLY where the runtime resolution is explicit.
        const keywordExplicit = explicitBoolean(userFlags['workbuddy_live_keyword_pain']);
        expect(result.keywordPainEnabled).toBe(keywordExplicit === true);
        // hostExplicitOff is an EXPLICIT `enabled: false` only — an absent or
        // malformed key must never look like an explicit opt-out.
        expect(result.hostExplicitOff).toBe(explicitBoolean(userFlags['host.workbuddy']) === false);
        // Read-only: no write may happen during status.
        expect(fs.readFileSync(configPath, 'utf8')).toBe(before);
      } finally {
        fs.rmSync(dir, { recursive: true, force: true });
      }
    });
  }
});

/** The explicit boolean an override entry holds (undefined = absent/malformed). */
function explicitBoolean(entry: unknown): boolean | undefined {
  if (entry === null || typeof entry !== 'object' || Array.isArray(entry)) return undefined;
  const enabled = (entry as Record<string, unknown>).enabled;
  return typeof enabled === 'boolean' ? enabled : undefined;
}
