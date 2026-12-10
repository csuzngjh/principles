/** Shared trigger-expression syntax examples used in P-5, validation repair guidance, and revision reports. Pure data. */

export const TRIGGER_NODE_SHAPE_EXAMPLES: Readonly<Record<string, string>> = Object.freeze({
  const: '{"const":true}',
  fact: '{"fact":"session.hasWrites"}',
  known: '{"known":"session.lastWriteAt"}',
  and: '{"and":[{"fact":"session.hasWrites"}]}',
  or: '{"or":[{"fact":"session.hasWrites"}]}',
  not: '{"not":{"fact":"session.hasWrites"}}',
  cmp: '{"cmp":">=","left":{"fact":"session.writeTargets"},"right":{"const":3}}',
  in: '{"in":{"fact":"action.kind"},"list":{"const":["write","execute"]}}',
  anyIn: '{"anyIn":{"fact":"action.commandClasses"},"list":{"const":["vcs_commit"]}}',
  anyUnder: '{"anyUnder":{"fact":"action.targets"},"prefixes":["src/config/"]}',
  allUnder: '{"allUnder":{"fact":"action.targets"},"prefixes":["src/"]}',
  countHistory: '{"cmp":">=","left":{"countHistory":{"kind":["execute"],"tool":["exec"]},"window":10},"right":{"const":3}}',
});

export interface TriggerSyntaxCheatSheetItem {
  readonly name: string;
  readonly use: string;
  readonly example: string;
}

export const TRIGGER_SYNTAX_CHEAT_SHEET: Readonly<{ readonly title: string; readonly items: readonly TriggerSyntaxCheatSheetItem[] }> = Object.freeze({
  title: 'Trigger syntax quick reference',
  items: Object.freeze([
    Object.freeze({ name: 'boolean fact', use: 'use a boolean fact directly; never compare it with cmp', example: '{"fact":"session.hasWrites"}' }),
    Object.freeze({ name: 'comparison', use: 'compare numbers, enum text, or two time facts', example: '{"cmp":">=","left":{"fact":"session.writeTargets"},"right":{"const":3}}' }),
    Object.freeze({ name: 'logic composition', use: 'combine boolean expressions', example: '{"and":[{"fact":"session.hasWrites"},{"not":{"fact":"action.isSensitivePath"}}]}' }),
    Object.freeze({ name: 'or composition', use: 'accept any one of several boolean expressions', example: '{"or":[{"fact":"session.hasWrites"},{"fact":"action.isSensitivePath"}]}' }),
    Object.freeze({ name: 'command class membership', use: 'test whether any version-control command class is present', example: '{"anyIn":{"fact":"action.commandClasses"},"list":{"const":["vcs_commit","vcs_publish"]}}' }),
    Object.freeze({ name: 'history count', use: 'count matching recent actions; window is beside countHistory', example: '{"cmp":">=","left":{"countHistory":{"kind":["execute"],"tool":["exec"]},"window":10},"right":{"const":3}}' }),
    Object.freeze({ name: 'known fact', use: 'test only whether a fact is available', example: '{"known":"session.lastWriteAt"}' }),
  ]),
});

export function renderTriggerSyntaxCheatSheet(): string {
  return [
    `${TRIGGER_SYNTAX_CHEAT_SHEET.title}:`,
    ...TRIGGER_SYNTAX_CHEAT_SHEET.items.map((item) => `- ${item.name}: ${item.use}; example: ${item.example}`),
  ].join('\n');
}

export function validNodeFormsText(shapes: readonly string[]): string {
  return shapes.map((shape) => `${shape}: ${TRIGGER_NODE_SHAPE_EXAMPLES[shape] ?? '{}'}`).join('; ');
}
