import { describe, expect, it } from 'vitest';
import {
  FACT_CATALOG,
  FACT_CATALOG_VERSION,
  getFactDefinition,
  isFactId,
  isTimeFact,
  type FactId,
} from '../rule-policy/fact-catalog.js';
import type { DesignGateResolution } from '../design-gate-facts.js';

const EXPECTED_IDS: readonly FactId[] = [
  'action.kind',
  'action.tool',
  'action.targets',
  'action.commandClasses',
  'action.bashRisk',
  'action.isSensitivePath',
  'session.writeTargets',
  'session.hasWrites',
  'turn.hasWrites',
  'session.lastWriteAt',
  'session.toolFailureStreak',
  'session.toolFailureStreakStartAt',
  'session.failRate15',
  'session.spiralRiskScore',
  'session.previousHighImpactAt',
  'mode.latestSituationClass',
  'designGate.resolution',
  'history',
];

// Compile-time check: the catalog's design-gate values are exactly the runtime type.
const DESIGN_GATE_VALUES: Record<DesignGateResolution, true> = {
  approved: true,
  not_approved: true,
  not_required: true,
  unknown: true,
};

describe('FACT_CATALOG', () => {
  it('has the 18 catalog facts, keyed by their own id', () => {
    expect(Object.keys(FACT_CATALOG).sort()).toEqual([...EXPECTED_IDS].sort());
    for (const id of EXPECTED_IDS) expect(FACT_CATALOG[id].id).toBe(id);
    expect(FACT_CATALOG_VERSION).toBe(4);
  });

  it('gives every fact a non-empty zh-CN and en label', () => {
    for (const id of EXPECTED_IDS) {
      const { label } = FACT_CATALOG[id];
      expect(label['zh-CN'].trim()).not.toBe('');
      expect(label.en.trim()).not.toBe('');
    }
  });

  it('labels every enum value in both languages and nothing else', () => {
    for (const id of EXPECTED_IDS) {
      const def = FACT_CATALOG[id];
      const values = def.enumValues ?? [];
      expect(Object.keys(def.enumLabels ?? {}).sort()).toEqual([...values].sort());
      for (const value of values) {
        const labels = def.enumLabels?.[value];
        expect(labels?.['zh-CN'].trim()).toBeTruthy();
        expect(labels?.en.trim()).toBeTruthy();
      }
    }
  });

  it('only declares enums on text and textlist facts', () => {
    for (const id of EXPECTED_IDS) {
      const def = FACT_CATALOG[id];
      if (def.enumValues !== undefined) expect(['text', 'textlist']).toContain(def.type);
    }
  });

  it('matches the design-gate resolution type', () => {
    expect([...(FACT_CATALOG['designGate.resolution'].enumValues ?? [])].sort()).toEqual(
      Object.keys(DESIGN_GATE_VALUES).sort(),
    );
  });

  it('keeps the plain-language wording stable', () => {
    expect(FACT_CATALOG).toMatchSnapshot();
  });
});

describe('fact helpers', () => {
  it('isFactId accepts catalog ids only', () => {
    for (const id of EXPECTED_IDS) expect(isFactId(id)).toBe(true);
    for (const bad of ['__proto__', 'constructor', 'toString', 'hasOwnProperty', 'action', '', 'ACTION.KIND', 1, null, undefined, {}, ['history']]) {
      expect(isFactId(bad)).toBe(false);
    }
  });

  it('getFactDefinition returns the catalog entry', () => {
    expect(getFactDefinition('session.writeTargets').type).toBe('number');
  });

  it('isTimeFact is true for exactly the time facts', () => {
    const times = EXPECTED_IDS.filter((id) => isTimeFact(id));
    expect(times).toEqual(['session.lastWriteAt', 'session.toolFailureStreakStartAt', 'session.previousHighImpactAt']);
  });
});
