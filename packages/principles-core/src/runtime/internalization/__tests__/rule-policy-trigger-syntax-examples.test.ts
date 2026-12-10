import { describe, expect, it } from 'vitest';
import { renderArtificerPolicyPrompt } from '../artificer-policy-generation.js';
import { checkExpression } from '../rule-policy/rule-expression.js';
import { TRIGGER_NODE_SHAPE_EXAMPLES, TRIGGER_SYNTAX_CHEAT_SHEET } from '../rule-policy/trigger-syntax-cheatsheet.js';

function expectValidTriggerExample(label: string, json: string): void {
  let parsed: unknown;
  try {
    parsed = JSON.parse(json);
  } catch (error) {
    throw new Error(`${label}: invalid JSON: ${error instanceof Error ? error.message : String(error)}`, { cause: error });
  }
  const checked = checkExpression(parsed);
  expect(checked.ok, `${label}: ${checked.ok ? '' : checked.errors.map((error) => `${error.path}: ${error.message}`).join('; ')}`).toBe(true);
}

describe('trigger syntax examples', () => {
  it('validates every canonical node-shape and cheat-sheet example with the production expression checker', () => {
    for (const [shape, example] of Object.entries(TRIGGER_NODE_SHAPE_EXAMPLES)) {
      expectValidTriggerExample(`node shape ${shape}`, example);
    }
    for (const item of TRIGGER_SYNTAX_CHEAT_SHEET.items) {
      expectValidTriggerExample(`cheat sheet ${item.name}`, item.example);
    }
  });

  it('validates the trigger examples embedded inline in the rendered P-5 prompt', () => {
    const rendered = renderArtificerPolicyPrompt();
    const examples: [string, string][] = [];
    for (const match of rendered.matchAll(/^- (numeric threshold|command class plus boolean fact|history count with tool filter|boolean fact alone): (\{.*\})$/gm)) {
      examples.push([`P-5 diverse example ${match[1]}`, match[2] ?? '']);
    }
    for (const match of rendered.matchAll(/^- (Large change|Hard to undo|Delivering|Stuck): .*trigger (\{.*\})$/gm)) {
      examples.push([`P-5 standard pattern ${match[1]}`, match[2] ?? '']);
    }
    const countHistory = /countHistory keeps window beside countHistory, not inside the filter:\n {2}(\{.*\})/.exec(rendered);
    if (countHistory?.[1]) examples.push(['P-5 countHistory placement example', countHistory[1]]);
    const output = /Use this complete minimal shape:\n\n(\{.*\})\n\ntests contract:/.exec(rendered);
    if (output?.[1]) {
      const parsedOutput = JSON.parse(output[1]) as { policy?: { trigger?: unknown } };
      examples.push(['P-5 complete policy trigger', JSON.stringify(parsedOutput.policy?.trigger)]);
    }
    expect(examples.map(([label]) => label)).toEqual(expect.arrayContaining([
      'P-5 diverse example numeric threshold',
      'P-5 diverse example command class plus boolean fact',
      'P-5 diverse example history count with tool filter',
      'P-5 diverse example boolean fact alone',
      'P-5 standard pattern Large change',
      'P-5 standard pattern Hard to undo',
      'P-5 standard pattern Delivering',
      'P-5 standard pattern Stuck',
      'P-5 countHistory placement example',
      'P-5 complete policy trigger',
    ]));
    for (const [label, example] of examples) expectValidTriggerExample(label, example);
  });
});
