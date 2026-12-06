/**
 * A mutable, loosely typed view of a RulePolicyV2 for tests: lets a test edit a
 * valid policy one field at a time, including into invalid shapes. Imports
 * nothing from the module under test.
 */
export interface DraftCase {
  id: string;
  origin: string;
  description: string;
  facts: Record<string, unknown>;
  expect: string;
  [key: string]: unknown;
}

export interface Draft {
  version: number;
  principleId: string;
  appliesTo: string[];
  trigger: unknown;
  obligation: {
    label: string;
    acts: string[];
    customChecks: { id: string; act: string; question: string }[];
    freshAfter: string;
    scope: { enforce: boolean };
    requireEvidenceCrossCheck: boolean;
    [key: string]: unknown;
  };
  suggestedEnforcement: { start: string; escalateAfterReminders: number | null; waiverQuota: number; [key: string]: unknown };
  extraExemptPrefixes: string[];
  messages: { why: string; [key: string]: unknown };
  tests: DraftCase[];
  [key: string]: unknown;
}
