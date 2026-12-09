/**
 * bash-shell-structure.ts: the shell structure layer shared by `bash-risk.ts`
 * (risk classification) and `command-class.ts` (version-control classification).
 *
 * Quote-aware tokenizer, simple-command segmentation, command-substitution
 * extraction and git global-option skipping. Moved out of `bash-risk.ts` unchanged
 * so the two consumers share one parser without widening the public surface of the
 * `bash-risk` subpath. Internal to `runtime/internalization`; not a package entry.
 */

const LITERAL_OPERATOR_MARKER = '\u0001';
const SHELL_OPERATORS = '|;&<>()';
function literalShellChar(ch: string): string {
  return SHELL_OPERATORS.includes(ch) ? `${LITERAL_OPERATOR_MARKER}${ch}` : ch;
}
function restoreLiteralShellChars(token: string): string {
  return token.replaceAll(LITERAL_OPERATOR_MARKER, '');
}

// ── 结构层 tokenizer ─────────────────────────────────────────────────────────

/** 引号感知的 tokenizer；无法解析（引号未闭合等）返回 null。 */
export function tokenize(input: string): string[] | null {
  if (input.includes(LITERAL_OPERATOR_MARKER)) return null;
  const tokens: string[] = [];
  let current = '';
  let hasCurrent = false;
  let i = 0;
  const n = input.length;
  let state: 'plain' | 'single' | 'double' = 'plain';
  while (i < n) {
    const ch = input[i];
    if (ch === undefined) break;
    if (state === 'single') {
      if (ch === "'") state = 'plain';
      else current += literalShellChar(ch);
      i += 1;
      continue;
    }
    if (state === 'double') {
      if (ch === '"') state = 'plain';
      else if (ch === '\\' && i + 1 < n && '"\\$`'.includes(input[i + 1] ?? '')) {
        current += literalShellChar(input[i + 1] ?? '');
        i += 2;
        continue;
      } else current += literalShellChar(ch);
      i += 1;
      continue;
    }
    if (ch === "'") {
      state = 'single';
      hasCurrent = true;
      i += 1;
      continue;
    }
    if (ch === '"') {
      state = 'double';
      hasCurrent = true;
      i += 1;
      continue;
    }
    if (ch === '\\' && i + 1 < n) {
      current += literalShellChar(input[i + 1] ?? '');
      hasCurrent = true;
      i += 2;
      continue;
    }
    if (ch === '\r' || ch === '\n') {
      if (hasCurrent || current) {
        tokens.push(current);
        current = '';
        hasCurrent = false;
      }
      // A physical newline terminates a simple command, unlike horizontal space.
      if (ch === '\r' && input[i + 1] === '\n') i += 1;
      tokens.push('\n');
      i += 1;
      continue;
    }
    if (' \t'.includes(ch)) {
      if (hasCurrent || current) {
        tokens.push(current);
        current = '';
        hasCurrent = false;
      }
      i += 1;
      continue;
    }
    // Structural operators become standalone tokens (newline included).
    if ('|;&<>()'.includes(ch)) {
      if (hasCurrent || current) {
        tokens.push(current);
        current = '';
        hasCurrent = false;
      }
      let op: string = ch;
      const next = input[i + 1];
      if (ch === '<' && next === '>') op = '<>';
      else if ((ch === '|' || ch === '&' || ch === '>' || ch === '<') && next === ch) op += next;
      if ((ch === '>' || ch === '<') && next === '(') op += next; // process substitution marker
      tokens.push(op);
      i += op.length;
      continue;
    }
    current += ch;
    hasCurrent = true;
    i += 1;
  }
  if (state !== 'plain') return null;
  if (hasCurrent || current) tokens.push(current);
  return tokens;
}

/** 段（一条简单命令）的结构化视图。 */
export interface Segment {
  readonly command: string | null;
  /** 输出重定向目标存在（>、>>、&>、2>、&>>）→ 确认写文件。 */
  readonly hasOutputRedirect: boolean;
  /** 输入重定向（<、<<）不影响只读性。 */
  readonly hasInputRedirect: boolean;
  /** 未支持的结构（进程替换、括号组等）。 */
  readonly unsupported: boolean;
  /** 简单命令的参数 token（含 --output x 等，未消费）。 */
  readonly args: readonly string[];
  /** 命令替换的内部命令文本（递归判定用）。 */
  readonly substitutions: readonly string[];
}

const REDIRECT_OUT_OPS = new Set(['>', '>>', '<>', '&>', '&>>', '2>', '2>>']);

/**
 * 把 token 流切成段。遇到 `|`、`;`、`&&`、`||` 结束当前段；重定向算子吞掉
 * 其目标 token。无法解释的结构（`(`、`)`、`>(`、`<(`、裸 `&`）标记
 * unsupported。命令替换在 tokenize 前已被提取（见 classifyCommandRisk）。
 */
export function splitSegments(tokens: readonly string[]): Segment[] | null {
  const segments: Segment[] = [];
  let args: string[] = [];
  let hasOut = false;
  let hasIn = false;
  let unsupported = false;
  const flush = (allowEmpty = false) => {
    if (args.length === 0 && !hasOut && !hasIn && !unsupported) {
      if (allowEmpty) unsupported = true;
      else return;
    }
    segments.push({
      command: args[0] === undefined ? null : restoreLiteralShellChars(args[0]),
      hasOutputRedirect: hasOut,
      hasInputRedirect: hasIn,
      unsupported,
      args: args.slice(1).map(restoreLiteralShellChars),
      substitutions: [],
    });
    args = [];
    hasOut = false;
    hasIn = false;
    unsupported = false;
  };
  for (let i = 0; i < tokens.length; i += 1) {
    const token = tokens[i] as string;
    if (token === '\n') {
      flush();
      continue;
    }
    if (token === '|' || token === ';' || token === '&&' || token === '||') {
      flush(true);
      continue;
    }
    if (REDIRECT_OUT_OPS.has(token)) {
      hasOut = true;
      i += 1; // swallow the redirect target token
      continue;
    }
    if (token === '<' || token === '<<' || token === '<<<') {
      hasIn = true;
      i += 1; // swallow the target word (heredoc body is data)
      continue;
    }
    if (token.startsWith('2>') || token.startsWith('&>') || token.startsWith('>>') || token.startsWith('>')) {
      // Glued forms like `2>x`, `>x`, `>>x`.
      hasOut = true;
      continue;
    }
    if (token === '(' || token === ')' || token === '>(' || token === '<(' || token === '&' || token === '>' || token === '<' || token === '>>') {
      unsupported = true;
      continue;
    }
    args.push(token);
  }
  flush();
  return segments;
}

/** git 显式全局选项集（带参 vs 布尔）。 */
const GIT_GLOBAL_WITH_VALUE = new Set(['-C', '--git-dir', '--work-tree']);
const GIT_GLOBAL_BOOLEAN = new Set([
  '--no-pager', '-P', '--no-replace-objects', '--bare', '--literal-pathspecs',
  '--glob-pathspecs', '--noglob-pathspecs', '--icase-pathspecs', '--no-optional-locks', '--no-lazy-fetch',
  '--no-advice',
]);

/** 命令替换提取：把 $(…) 与 `…` 的内部文本收集出来并替换为占位（保留结构）。 */
function extractBalanced(input: string, start: number, close: string): { inner: string; end: number } | null {
  let depth = 0;
  let inner = '';
  for (let i = start - 1; i < input.length; i += 1) {
    const ch = input[i] as string;
    if (ch === '(') depth += 1;
    if (ch === ')') {
      depth -= 1;
      if (depth === 0) return { inner, end: i + 1 };
    }
    if (depth >= 1 && i >= start) inner += ch;
  }
  void close;
  return null;
}

function findDoubleEnd(input: string, start: number): number {
  for (let i = start; i < input.length; i += 1) {
    if ((input[i] as string) === '"') return i;
  }
  return -1;
}

export function extractSubstitutions(input: string): { text: string; subs: string[]; unknownExpansion: boolean } | null {
  const subs: string[] = [];
  let out = '';
  let unknownExpansion = false;
  let i = 0;
  const n = input.length;
  let depth = 0;
  let current = '';
  let mode: 'none' | 'paren' | 'backtick' | 'single' | 'double' = 'none';
  while (i < n) {
    const ch = input[i] as string;
    if (mode === 'single') {
      if (ch === "'") mode = 'none';
      out += ch;
      i += 1;
      continue;
    }
    if (mode === 'double') {
      if (ch === '"') { mode = 'none'; out += ch; i += 1; continue; }
      if (ch === '\\' && i + 1 < n && '"\\$`'.includes(input[i + 1] ?? '')) {
        out += ch + (input[i + 1] ?? '');
        i += 2;
        continue;
      }
      if (ch === '$' && input[i + 1] === '(') {
        // command substitution inside double quotes
        const sub = extractBalanced(input, i + 2, ')');
        if (sub === null) return null;
        subs.push(sub.inner);
        out += '"SUB"';
        i = sub.end;
        continue;
      }
      if (ch === '`') {
        let end = i + 1;
        while (end < n) {
          if (input[end] === '\\') { end += 2; continue; }
          if (input[end] === '`') break;
          end += 1;
        }
        if (end >= n) return null;
        subs.push(input.slice(i + 1, end));
        out += '"SUB"';
        i = end + 1;
        continue;
      }
      if (ch === '$') unknownExpansion = true;
      out += ch;
      i += 1;
      continue;
    }
    if (mode === 'paren') {
      if (ch === "'") { current += ch; i += 1; const close = input.indexOf("'", i); if (close === -1) return null; current += input.slice(i, close + 1); i = close + 1; continue; }
      if (ch === '"') { current += ch; i += 1; const close = findDoubleEnd(input, i); if (close === -1) return null; current += input.slice(i, close + 1); i = close + 1; continue; }
      if (ch === '(') { depth += 1; current += ch; i += 1; continue; }
      if (ch === ')') {
        depth -= 1;
        if (depth === 0) { mode = 'none'; subs.push(current); out += 'SUB'; i += 1; continue; }
        current += ch;
        i += 1;
        continue;
      }
      current += ch;
      i += 1;
      continue;
    }
    if (mode === 'backtick') {
      if (ch === '\\' && i + 1 < n) { current += ch + (input[i + 1] ?? ''); i += 2; continue; }
      if (ch === '`') { mode = 'none'; subs.push(current); out += 'SUB'; i += 1; continue; }
      current += ch;
      i += 1;
      continue;
    }
    if (ch === "'" && depth === 0) { mode = 'single'; out += ch; i += 1; continue; }
    if (ch === '"') { mode = 'double'; out += ch; i += 1; continue; }
    if (ch === '\\') {
      if (i + 1 >= n || input[i + 1] === '\n' || input[i + 1] === '\r') return null;
      out += ch + (input[i + 1] ?? '');
      i += 2;
      continue;
    }
    if (ch === '$' && input[i + 1] === '(') {
      mode = 'paren';
      depth = 1;
      current = '';
      i += 2;
      continue;
    }
    if (ch === '$' || ch === '*' || ch === '?' || ch === '[' || ch === '{' || ch === '}') unknownExpansion = true;
    if (ch === '`') {
      mode = 'backtick';
      current = '';
      i += 1;
      continue;
    }
    if (ch === '>' && input[i + 1] === '(') return null; // process substitution unsupported
    if (ch === '<' && input[i + 1] === '(') return null;
    out += ch;
    i += 1;
  }
  if (mode !== 'none' && mode !== 'double' && mode !== 'single') return null;
  if (mode === 'double' || mode === 'single') return null; // unterminated quote
  return { text: out, subs, unknownExpansion };
}

/**
 * Skip git's explicit global options and return the index of the first
 * non-global token (the subcommand). `withConfigOptions` additionally recognizes
 * `-c k=v` and `--namespace`: risk classification leaves it off (a git invocation
 * with `-c` stays unknown there), the command classifier turns it on.
 */
export function skipGitGlobalOptions(args: readonly string[], withConfigOptions: boolean): number {
  let i = 0;
  while (i < args.length) {
    const a = args[i] as string;
    if (GIT_GLOBAL_WITH_VALUE.has(a) || withConfigOptions && (a === '-c' || a === '--namespace')) {
      i += 2;
      continue;
    }
    if (a.startsWith('--git-dir=') || a.startsWith('--work-tree=') || withConfigOptions && a.startsWith('--namespace=')) {
      i += 1;
      continue;
    }
    if (GIT_GLOBAL_BOOLEAN.has(a)) {
      i += 1;
      continue;
    }
    break; // first non-global token = subcommand
  }
  return i;
}

/** Segment view for the command classifier: the single exit of the splitter and git option parsing. */
export interface ShellSegmentView {
  readonly command: string | null;
  readonly args: readonly string[];
  /** Groups, process substitution, bare `&` and similar structure that cannot be interpreted reliably. */
  readonly unsupported: boolean;
}

/**
 * Split command text into simple-command segments, including command-substitution
 * bodies (same recursion limit as risk classification). Unclosed quotes,
 * unsupported substitutions and excessive nesting return null. Empty text returns an empty array.
 */
export function parseShellSegments(command: string): readonly ShellSegmentView[] | null {
  const collect = (input: string, depth: number): ShellSegmentView[] | null => {
    if (depth > 3) return null;
    const extracted = extractSubstitutions(input);
    if (extracted === null) return null;
    const tokens = tokenize(extracted.text);
    if (tokens === null) return null;
    const segments = splitSegments(tokens);
    if (!Array.isArray(segments)) return null;
    const out: ShellSegmentView[] = segments.map((s) => ({ command: s.command, args: s.args, unsupported: s.unsupported }));
    for (const sub of extracted.subs) {
      const inner = collect(sub, depth + 1);
      if (inner === null) return null;
      out.push(...inner);
    }
    return out;
  };
  return collect(command, 0);
}

/** Locate the git subcommand after global options (including `-c`). Missing, or an unrecognized option in that position, returns undefined. */
export function findGitSubcommand(args: readonly string[]): { sub: string; rest: readonly string[] } | undefined {
  const i = skipGitGlobalOptions(args, true);
  const sub = args[i];
  if (sub === undefined || sub.startsWith('-')) return undefined;
  return { sub, rest: args.slice(i + 1) };
}

/**
 * Programs whose whole purpose is to run another command, a script or a shell
 * line the structure layer cannot read: whatever follows is not the command
 * that runs. The command classifier reports such a segment as unknown rather
 * than as "no version-control effect" (RulePolicy audit R1). Compared by
 * lowercase program name without a `.exe` / `.cmd` / `.bat` suffix.
 */
export const COMMAND_WRAPPERS: ReadonlySet<string> = new Set([
  'sh', 'bash', 'zsh', 'dash', 'ksh', 'powershell', 'pwsh', 'cmd', 'eval', 'source', '.', 'xargs',
  'awk', 'sed', 'perl', 'expect', 'ssh', 'env', 'sudo', 'doas', 'command', 'exec', 'nohup', 'time',
  'iex', 'invoke-expression', 'start', 'start-process', 'wscript', 'cscript',
]);
