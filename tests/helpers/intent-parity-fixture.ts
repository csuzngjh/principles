import { createHash } from 'node:crypto';
import { buildIntentFrictionBlock } from '@principles/core/runtime';

// A synthetic five-section document. The historical 1500-character override
// cut the final section, even though its source-document hash remained correct.
const fiveSectionIntent = [
  '# INTENT.md',
  '## 1. Why', 'INTENT_FIXTURE_OWNER_GOAL: Protect time for useful work.',
  '## 2. Desired Outcome', 'Report only outcomes backed by a concrete receipt.',
  '## 3. Non-negotiables', 'Verify each actual result before claiming success.',
  '## 4. Stop / Escalation', 'If consent is unclear, stop and ask the owner.',
  '## 5. Current Strategic Focus', 'Compare observed deliveries. '.repeat(41) + 'Fifth end',
].join('\n\n') + '\n';


const allSections = ['why', 'desiredOutcome', 'nonNegotiables', 'stopEscalation', 'currentStrategicFocus'];
export const intentParityCases = [
  { label: 'complete', parityIntent: fiveSectionIntent, paritySections: allSections },
  { label: 'byte-bounded', parityIntent: fiveSectionIntent.replace('Compare observed deliveries. '.repeat(41), '') + '复核用户意图'.repeat(590), paritySections: allSections.slice(0, 4) },
  { label: 'bounded', parityIntent: fiveSectionIntent + 'Oversized focus & detail. '.repeat(180), paritySections: allSections.slice(0, 4) },
].map(entry => {
  // The canonical renderer supplies the bytes. The chapter expectations above
  // are independent: a truncated fifth clause must never count as delivered.
  const parityBlock = buildIntentFrictionBlock({ rawIntentMd: entry.parityIntent, lang: 'en' });
  return { ...entry, parityBlock, parityDigest: createHash('sha256').update(parityBlock).digest('hex') };
});
