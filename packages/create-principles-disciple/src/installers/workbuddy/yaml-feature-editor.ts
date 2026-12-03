import * as yaml from 'js-yaml';
import { isRecord } from './paths-and-json.js';

// ─── Feature flag override (config.yaml line-targeted edit) ─────────────────

const FEATURES_LINE = /^features:\s*(?:#.*)?$/;
const FEATURES_EMPTY_MAPPING_LINE = /^features:\s*\{\s*\}\s*(?:#.*)?$/;

/**
 * Registry-required category for the host.workbuddy flag entry. SSoT:
 * packages/principles-core/src/runtime/feature-flags/feature-flag-contract.ts
 * ({ id: 'host.workbuddy', category: 'quiet', ... }). The production config
 * validator (pd-config-validate) REJECTS feature entries without a category,
 * so an enabled-only override makes every hook invocation degrade (review R1).
 * tests/workbuddy-governance-chain.test.ts pins this literal against
 * DEFAULT_FEATURE_FLAGS to catch registry drift.
 */
export const WORKBUDDY_FLAG_CATEGORY = 'quiet';

function stripYamlComment(line: string): string {
  const hash = line.indexOf('#');
  return (hash === -1 ? line : line.slice(0, hash)).trim();
}

function leadingSpaces(line: string): number {
  return /^ +/.exec(line)?.[0].length ?? 0;
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

const FLAG_EDIT_MANUAL_GUIDANCE =
  'Edit the governance config.yaml by hand: keep the block-style mapping and change only features.<key>.enabled (or add the key under the top-level features: mapping). The installer refuses whole-file rewrites so Owner comments and unknown fields survive.';

type LineEditResult = { ok: true; next: string } | { ok: false; reason: string; nextAction: string };

/** Half-open line range: [start, end). */
type LineRange = { start: number; end: number };

type FlagEditRequest = { flagId: string; enabled: boolean; category: string; configPath: string };

function failLineEdit(configPath: string, code: string, detail: string): LineEditResult {
  return {
    ok: false,
    reason: `${code}: ${detail} (${configPath}). No write was performed.`,
    nextAction: `${FLAG_EDIT_MANUAL_GUIDANCE} Affected file: ${configPath}.`,
  };
}

function inspectFeaturesHeader(lines: string[]): { index: number; style: 'block' | 'empty' | 'flow' } | null {
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index];
    if (typeof line !== 'string' || !/^features:/.test(line)) continue;
    if (FEATURES_LINE.test(line)) return { index, style: 'block' };
    if (FEATURES_EMPTY_MAPPING_LINE.test(line)) return { index, style: 'empty' };
    return { index, style: 'flow' };
  }
  return null;
}

function findUnsafeYamlConstruct(lines: string[], start: number): { line: number; kind: string } | null {
  for (let index = start; index < lines.length; index += 1) {
    const line = lines[index];
    if (typeof line !== 'string') break;
    const body = stripYamlComment(line);
    if (index > start && body.trim() === '') continue;
    if (index > start && !/^\s/.test(line)) break;
    if (/^\s*<<:/.test(body)) return { line: index, kind: 'YAML merge key (<<:)' };
    if (/(?:^|\s)&[A-Za-z0-9_]/.test(body)) return { line: index, kind: 'YAML anchor (&)' };
    if (/(?:^|\s)\*[A-Za-z0-9_]/.test(body)) return { line: index, kind: 'YAML alias (*)' };
  }
  return null;
}

function featuresBlockEnd(lines: string[], start: number): number {
  for (let index = start + 1; index < lines.length; index += 1) {
    const line = lines[index];
    if (typeof line !== 'string') return index;
    const body = line.trim();
    if (body === '' || body.startsWith('#')) continue;
    if (!/^\s/.test(line)) return index;
  }
  return lines.length;
}

function findKeyLineIndexes(lines: string[], range: LineRange, flagId: string): number[] {
  const indexes: number[] = [];
  for (let index = range.start + 1; index < range.end; index += 1) {
    const line = lines[index];
    if (typeof line !== 'string') break;
    if (stripYamlComment(line).trim() === `${flagId}:`) indexes.push(index);
  }
  return indexes;
}

/**
 * Detect a flag entry written inline (`flagId: { enabled: true }` or
 * `flagId: [ ... ]`) inside the features block. Such an entry has no
 * independent `enabled:` line to rewrite, so it is refused explicitly rather
 * than reported as an unparsable rewrite after a duplicate key is inserted.
 */
function findInlineFlagEntry(lines: string[], range: LineRange, flagId: string): number | null {
  const pattern = new RegExp(`^${escapeRegExp(flagId)}:\\s*[\\[{]`);
  for (let index = range.start + 1; index < range.end; index += 1) {
    const line = lines[index];
    if (typeof line !== 'string') break;
    if (pattern.test(stripYamlComment(line).trim())) return index;
  }
  return null;
}

function flagBlockEnd(lines: string[], keyIndex: number, keyIndent: number): number {
  for (let index = keyIndex + 1; index < lines.length; index += 1) {
    const line = lines[index];
    if (typeof line !== 'string') return index;
    const body = line.trim();
    if (body === '' || body.startsWith('#')) continue;
    if (leadingSpaces(line) <= keyIndent) return index;
  }
  return lines.length;
}

function childIndentOf(lines: string[], keyIndex: number, options: { end: number; keyIndent: number }): number {
  for (let index = keyIndex + 1; index < options.end; index += 1) {
    const line = lines[index];
    if (typeof line !== 'string') continue;
    const body = line.trim();
    if (body === '' || body.startsWith('#')) continue;
    const indent = leadingSpaces(line);
    if (indent > options.keyIndent) return indent;
  }
  return options.keyIndent + 2;
}

/**
 * Infer the child indentation used by an existing features block, so a
 * missing flag is inserted in the file's own style (2, 4, 6 spaces …) instead
 * of a guessed `key + 2`. Returns null when the block has no nested content to
 * learn from.
 */
function inferChildIndent(lines: string[], range: LineRange, keyIndent: number): number | null {
  let parentIndent: number | null = null;
  for (let index = range.start; index < range.end; index += 1) {
    const line = lines[index];
    if (typeof line !== 'string') continue;
    const body = line.trim();
    if (body === '' || body.startsWith('#')) continue;
    const indent = leadingSpaces(line);
    if (parentIndent !== null && indent > parentIndent) return indent;
    parentIndent = indent === keyIndent ? indent : null;
  }
  return null;
}

function findFieldIndexes(lines: string[], range: LineRange, options: { field: string; indent: number }): number[] {
  const pattern = new RegExp(`^ {${options.indent}}${escapeRegExp(options.field)}:(\\s|$)`);
  const indexes: number[] = [];
  for (let index = range.start; index < range.end; index += 1) {
    const line = lines[index];
    if (typeof line !== 'string') continue;
    if (pattern.test(line)) indexes.push(index);
  }
  return indexes;
}

function rewriteScalarLine(line: string, field: string, value: string): string | null {
  const match = new RegExp(`^(\\s*)${escapeRegExp(field)}:(\\s*)(.*)$`).exec(line);
  if (!match) return null;
  const remainder = match[3] ?? '';
  const hash = remainder.indexOf('#');
  const comment = hash === -1 ? '' : remainder.slice(hash);
  const valuePart = hash === -1 ? remainder : remainder.slice(0, hash);
  const trailing = /\s*$/.exec(valuePart)?.[0] ?? '';
  const rawValue = valuePart.trim();
  if (rawValue === '') return null;
  if (/^(?:~|null|Null|NULL)$/.test(rawValue)) return null;
  const quoted = /^(['"])([^'"]*)(['"])$/.exec(rawValue);
  const quote = quoted ? quoted[1] : '';
  return `${match[1]}${field}:${match[2]}${quote}${value}${quote}${trailing}${comment}`;
}

/**
 * Locate `features.<flagId>` in block-style YAML and rewrite ONLY its
 * `enabled` line (plus, when missing, its registry `category` line). Every
 * byte outside the flag block is verified unchanged before writing; anything
 * the editor cannot locate safely fails closed instead of falling back to a
 * whole-file `yaml.dump` (which would drop Owner comments).
 *
 * KNOWN LIMITATIONS (all fail closed, never rewritten; the first two are
 * rejected by the YAML parse that runs before any edit):
 * - tab-based indentation (invalid YAML);
 * - any config that does not parse;
 * - `features:` or the flag entry written in flow style (`{ ... }` / `[ ... ]`);
 * - YAML anchors, aliases or merge keys (`&`, `*`, `<<:`) inside features;
 * - a flag appearing twice, or the same field twice inside one flag block;
 * - a field that is not a scalar (`enabled`/`category` written as a nested map).
 */
export function applyFeatureFlagLineEdit(raw: string, request: FlagEditRequest): LineEditResult {
  const { flagId, enabled, category, configPath } = request;
  // Preserve the file's own line ending: inserting "\n" into a CRLF config
  // would change every following byte's neighbourhood (mixed EOL).
  const eol = raw.includes('\r\n') ? '\r\n' : '\n';
  const lines = raw.split(eol);

  const header = inspectFeaturesHeader(lines);
  if (header?.style === 'flow') {
    return failLineEdit(configPath, 'config_features_flow_style', 'the top-level features: mapping is written inline (flow style)');
  }
  if (header) {
    const unsafe = findUnsafeYamlConstruct(lines, header.index);
    if (unsafe !== null) {
      return failLineEdit(configPath, 'config_yaml_anchor_or_merge_key', `${unsafe.kind} at line ${unsafe.line + 1}`);
    }
  }

  const featuresStart = header?.index ?? lines.length;
  const featuresEnd = header ? featuresBlockEnd(lines, header.index) : lines.length;
  const featuresRange: LineRange = { start: featuresStart, end: featuresEnd };
  if (header) {
    const inline = findInlineFlagEntry(lines, featuresRange, flagId);
    if (inline !== null) {
      return failLineEdit(configPath, 'config_flag_flow_style', `features.${flagId} is written inline at line ${inline + 1}`);
    }
  }
  const keyIndexes = header ? findKeyLineIndexes(lines, featuresRange, flagId) : [];
  if (keyIndexes.length > 1) {
    return failLineEdit(configPath, 'config_flag_block_ambiguous', `features.${flagId} appears ${keyIndexes.length} times`);
  }

  let working: string[];
  let allowedStart: number;
  let allowedEnd: number;

  if (keyIndexes.length === 1) {
    const [keyIndex] = keyIndexes;
    const keyLine = keyIndex === undefined ? undefined : lines[keyIndex];
    if (keyIndex === undefined || keyLine === undefined) {
      return failLineEdit(configPath, 'config_flag_block_ambiguous', `features.${flagId} could not be located`);
    }
    const keyIndent = leadingSpaces(keyLine);
    const blockEnd = flagBlockEnd(lines, keyIndex, keyIndent);
    const childIndent = childIndentOf(lines, keyIndex, { end: blockEnd, keyIndent });
    working = [...lines];

    const enabledIndexes = findFieldIndexes(working, { start: keyIndex + 1, end: blockEnd }, { field: 'enabled', indent: childIndent });
    if (enabledIndexes.length > 1) {
      return failLineEdit(configPath, 'config_flag_field_duplicate', `features.${flagId}.enabled appears ${enabledIndexes.length} times`);
    }
    const [existingEnabled] = enabledIndexes;
    let enabledIndex: number;
    if (existingEnabled !== undefined) {
      const enabledLine = working[existingEnabled];
      const rewritten = typeof enabledLine === 'string' ? rewriteScalarLine(enabledLine, 'enabled', String(enabled)) : null;
      if (rewritten === null) {
        return failLineEdit(configPath, 'config_flag_field_unsupported', `features.${flagId}.enabled is not a scalar boolean`);
      }
      working[existingEnabled] = rewritten;
      enabledIndex = existingEnabled;
    } else {
      enabledIndex = keyIndex + 1;
      working.splice(enabledIndex, 0, `${' '.repeat(childIndent)}enabled: ${enabled}`);
    }

    const blockEndAfterInsert = flagBlockEnd(working, keyIndex, keyIndent);
    const categoryIndexes = findFieldIndexes(working, { start: keyIndex + 1, end: blockEndAfterInsert }, { field: 'category', indent: childIndent });
    if (categoryIndexes.length > 1) {
      return failLineEdit(configPath, 'config_flag_field_duplicate', `features.${flagId}.category appears ${categoryIndexes.length} times`);
    }
    const [existingCategory] = categoryIndexes;
    if (existingCategory !== undefined) {
      const categoryLine = working[existingCategory];
      const rewritten = typeof categoryLine === 'string' ? rewriteScalarLine(categoryLine, 'category', category) : null;
      if (rewritten === null) {
        return failLineEdit(configPath, 'config_flag_field_unsupported', `features.${flagId}.category is not a scalar string`);
      }
      working[existingCategory] = rewritten;
    } else {
      working.splice(enabledIndex + 1, 0, `${' '.repeat(childIndent)}category: ${category}`);
    }

    allowedStart = keyIndex;
    allowedEnd = blockEnd;
  } else if (header === null) {
    working = [
      ...lines,
      'features:',
      `  ${flagId}:`,
      `    enabled: ${enabled}`,
      `    category: ${category}`,
    ];
    allowedStart = lines.length;
    allowedEnd = lines.length;
  } else {
    working = [...lines];
    let keyIndent = 2;
    const firstChild = working.slice(header.index + 1, featuresEnd).find((line) => {
      if (typeof line !== 'string') return false;
      const body = line.trim();
      return body !== '' && !body.startsWith('#');
    });
    if (typeof firstChild === 'string') keyIndent = leadingSpaces(firstChild);
    const childIndent = inferChildIndent(working, { start: header.index + 1, end: featuresEnd }, keyIndent) ?? keyIndent + 2;
    const insertAt = header.index + 1;
    if (header.style === 'empty') working[header.index] = 'features:';
    working.splice(
      insertAt,
      0,
      `${' '.repeat(keyIndent)}${flagId}:`,
      `${' '.repeat(childIndent)}enabled: ${enabled}`,
      `${' '.repeat(childIndent)}category: ${category}`,
    );
    allowedStart = header.style === 'empty' ? header.index : insertAt;
    allowedEnd = header.style === 'empty' ? header.index + 1 : insertAt;
  }

  const next = working.join(eol);
  const prefix = lines.slice(0, allowedStart).join(eol);
  const suffix = lines.slice(allowedEnd).join(eol);
  if (!next.startsWith(prefix) || !next.endsWith(suffix)) {
    return failLineEdit(configPath, 'config_edit_out_of_scope', `bytes outside features.${flagId} would change`);
  }

  let parsed: unknown;
  try {
    parsed = yaml.load(next);
  } catch {
    return failLineEdit(configPath, 'config_rewrite_invalid', `the edited YAML no longer parses`);
  }
  const features = isRecord(parsed) ? parsed.features : undefined;
  const entry = isRecord(features) ? features[flagId] : undefined;
  if (!isRecord(entry) || entry.enabled !== enabled || entry.category !== category) {
    return failLineEdit(configPath, 'config_rewrite_verification_failed', `features.${flagId} did not round-trip to enabled=${String(enabled)}, category=${category}`);
  }

  return { ok: true, next };
}
