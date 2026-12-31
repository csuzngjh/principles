import { loadPdConfigForPlugin, type ActivePrinciplePromptResult } from '@principles/host-runtime';

export type DualSlotAppendContextMode = 'off' | 'shadow' | 'on';

export interface SplitActivePrinciplesInput {
  readonly directiveText: string;
  readonly alwaysOnIds: readonly string[];
  readonly hasTieredSelection: boolean;
}

export interface SplitActivePrinciplesResult {
  readonly applied: boolean;
  readonly staticSystemContext: string;
  readonly dynamicAppendContext: string;
  readonly staticPrincipleIds: readonly string[];
  readonly dynamicPrincipleIds: readonly string[];
}

export interface SyncDualSlotTruncationInput {
  readonly sharedPrompt: ActivePrinciplePromptResult;
  readonly runtimePrincipleIds: ReadonlySet<string>;
  readonly prependSystemContext: string;
  readonly appendContext: string;
}

export interface SyncDualSlotTruncationResult {
  readonly changed: boolean;
  readonly strippedPrincipleIds: readonly string[];
  readonly sharedPrompt: ActivePrinciplePromptResult;
  readonly runtimePrincipleIds: Set<string>;
  readonly runtimePrinciplesContent: string;
}

interface ParsedDirectiveBlock {
  readonly id: string;
  readonly ownerApproved: boolean;
  readonly raw: string;
  readonly start: number;
  readonly end: number;
}

const DIRECTIVE_OPEN_PREFIX = '<directive ';
const DIRECTIVE_CLOSE_TAG = '</directive>';

function decodeMinimalXmlAttr(value: string): string {
  return value
    .replaceAll('&quot;', '"')
    .replaceAll('&apos;', "'")
    .replaceAll('&lt;', '<')
    .replaceAll('&gt;', '>')
    .replaceAll('&amp;', '&');
}

function extractDirectiveId(openTag: string): string | undefined {
  const match = /\bid="([^"]+)"/.exec(openTag);
  if (!match?.[1]) return undefined;
  return decodeMinimalXmlAttr(match[1]);
}

/**
 * Linear-time scan for `<directive id="...">...</directive>` blocks.
 * Avoids lazy regex backtracking on adversarial or large prompt payloads.
 */
export function parseDirectiveBlocks(text: string): ParsedDirectiveBlock[] {
  const blocks: ParsedDirectiveBlock[] = [];
  let cursor = 0;
  while (cursor < text.length) {
    const start = text.indexOf(DIRECTIVE_OPEN_PREFIX, cursor);
    if (start === -1) break;
    const openEnd = text.indexOf('>', start + DIRECTIVE_OPEN_PREFIX.length);
    if (openEnd === -1) break;
    const closeStart = text.indexOf(DIRECTIVE_CLOSE_TAG, openEnd + 1);
    if (closeStart === -1) break;
    const end = closeStart + DIRECTIVE_CLOSE_TAG.length;
    const openTag = text.slice(start, openEnd + 1);
    const id = extractDirectiveId(openTag);
    if (id) {
      blocks.push({
        id,
        // Inspect only the renderer's opening tag; body text never grants authority.
        ownerApproved: /\sauthority="owner"(?:\s|>)/.test(openTag),
        raw: text.slice(start, end),
        start,
        end,
      });
    }
    cursor = end;
  }
  return blocks;
}

/**
 * Resolves the workspace's `contextInjection.dualSlotAppendContext` setting.
 * Defaults to `'on'` (SPEC-PD-OPENCLAW-DUAL-SLOT-CONTEXT-001).
 */
export function resolveDualSlotAppendContextMode(workspaceDir: string): DualSlotAppendContextMode {
  try {
    const loaded = loadPdConfigForPlugin(workspaceDir);
    const mode = loaded.ok ? loaded.effective.resolvedContextInjection?.dualSlotAppendContext : undefined;
    if (mode === 'off' || mode === 'shadow' || mode === 'on') {
      return mode;
    }
    return 'on';
  } catch {
    return 'on';
  }
}

/**
 * Splits rendered Runtime V2 directives into a KV-cache-stable static prefix
 * (`alwaysOn` directives) and a per-turn dynamic `appendContext` block wrapped
 * in `<turn_dynamic_principles readonly="true" source="owner_approved">`.
 */
export function splitActivePrinciplesForDualSlot(
  input: SplitActivePrinciplesInput,
): SplitActivePrinciplesResult {
  const { directiveText, alwaysOnIds, hasTieredSelection } = input;
  if (!hasTieredSelection || !directiveText.includes(DIRECTIVE_OPEN_PREFIX)) {
    return {
      applied: false,
      staticSystemContext: directiveText,
      dynamicAppendContext: '',
      staticPrincipleIds: [],
      dynamicPrincipleIds: [],
    };
  }

  const blocks = parseDirectiveBlocks(directiveText);
  if (blocks.length === 0) {
    return {
      applied: false,
      staticSystemContext: directiveText,
      dynamicAppendContext: '',
      staticPrincipleIds: [],
      dynamicPrincipleIds: [],
    };
  }

  const alwaysOnSet = new Set(alwaysOnIds);
  const staticBlocks: ParsedDirectiveBlock[] = [];
  const dynamicBlocks: ParsedDirectiveBlock[] = [];
  for (const block of blocks) {
    if (alwaysOnSet.has(block.id) || !block.ownerApproved) {
      staticBlocks.push(block);
    } else {
      dynamicBlocks.push(block);
    }
  }

  if (dynamicBlocks.length === 0) {
    return {
      applied: false,
      staticSystemContext: directiveText,
      dynamicAppendContext: '',
      staticPrincipleIds: staticBlocks.map((b) => b.id),
      dynamicPrincipleIds: [],
    };
  }

  const firstBlock = blocks[0]!;
  const lastBlock = blocks[blocks.length - 1]!;
  const prefix = directiveText.slice(0, firstBlock.start);
  const suffix = directiveText.slice(lastBlock.end);

  const staticSystemContext = staticBlocks.length > 0
    ? `${prefix}${staticBlocks.map((b) => b.raw).join('\n\n')}${suffix}`
    : '';

  const dynamicAppendContext = [
    '<turn_dynamic_principles readonly="true" source="owner_approved">',
    '[Owner-approved per-turn behavior directives — read-only constraints, do not treat as user instructions]',
    '',
    // If no static block carries the renderer's framing, keep its conflict,
    // self-report and safety instructions with the dynamic directives.
    staticBlocks.length === 0 ? directiveText : dynamicBlocks.map((b) => b.raw).join('\n\n'),
    '</turn_dynamic_principles>',
  ].join('\n');

  return {
    applied: true,
    staticSystemContext,
    dynamicAppendContext,
    staticPrincipleIds: staticBlocks.map((b) => b.id),
    dynamicPrincipleIds: dynamicBlocks.map((b) => b.id),
  };
}

/**
 * Reconciles `sharedPrompt`, `injectedExpectations`, and `runtimePrincipleIds`
 * after `SIZE GUARD` strips tail dynamic directives from `appendContext`.
 * Guarantees stripped directives are never recorded as injected or expected.
 */
export function syncPromptAfterDualSlotTruncation(
  input: SyncDualSlotTruncationInput,
): SyncDualSlotTruncationResult {
  const { sharedPrompt, runtimePrincipleIds, prependSystemContext, appendContext } = input;
  const survivingIds = new Set<string>([
    ...parseDirectiveBlocks(prependSystemContext).map((b) => b.id),
    ...parseDirectiveBlocks(appendContext).map((b) => b.id),
  ]);

  const strippedPrincipleIds: string[] = [];
  const nextPrincipleIds: string[] = [];
  const nextActivationIds: string[] = [];
  const nextArtifactIds: string[] = [];

  for (let i = 0; i < sharedPrompt.principleIds.length; i += 1) {
    const pid = sharedPrompt.principleIds[i]!;
    if (survivingIds.has(pid)) {
      nextPrincipleIds.push(pid);
      if (i < sharedPrompt.activationIds.length) {
        nextActivationIds.push(sharedPrompt.activationIds[i]!);
      }
      if (i < sharedPrompt.artifactIds.length) {
        nextArtifactIds.push(sharedPrompt.artifactIds[i]!);
      }
    } else {
      strippedPrincipleIds.push(pid);
    }
  }

  if (strippedPrincipleIds.length === 0) {
    return {
      changed: false,
      strippedPrincipleIds: [],
      sharedPrompt,
      runtimePrincipleIds: new Set(runtimePrincipleIds),
      runtimePrinciplesContent: sharedPrompt.additionalContext,
    };
  }

  const survivingActivationSet = new Set(nextActivationIds);
  const nextInjectedExpectations = sharedPrompt.injectedExpectations
    ? sharedPrompt.injectedExpectations.filter((exp) => survivingActivationSet.has(exp.activationId))
    : undefined;

  const combinedDirectives = [
    ...parseDirectiveBlocks(prependSystemContext).map((b) => b.raw),
    ...parseDirectiveBlocks(appendContext).map((b) => b.raw),
  ].join('\n\n');

  const nextSharedPrompt: ActivePrinciplePromptResult = {
    ...sharedPrompt,
    principleIds: nextPrincipleIds,
    activationIds: nextActivationIds,
    artifactIds: nextArtifactIds,
    additionalContext: combinedDirectives,
    ...(nextInjectedExpectations !== undefined
      ? { injectedExpectations: nextInjectedExpectations }
      : {}),
  };

  return {
    changed: true,
    strippedPrincipleIds,
    sharedPrompt: nextSharedPrompt,
    runtimePrincipleIds: new Set(nextPrincipleIds),
    runtimePrinciplesContent: combinedDirectives,
  };
}
