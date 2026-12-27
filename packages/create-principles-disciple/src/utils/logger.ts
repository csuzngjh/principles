import pc from 'picocolors';

let _quiet = false;

export function setQuietMode(quiet: boolean): void {
  _quiet = quiet;
}

type TerminalPresentation = 'plain' | 'unicode' | 'truecolor';

/** Decoration is opt-in by terminal capability, never by an installer setting. */
export function terminalPresentation(): TerminalPresentation {
  if (process.stdout.isTTY !== true || process.env.NO_COLOR !== undefined
      || process.env.CI || process.env.TERM === 'dumb') return 'plain';
  const locale = process.env.LC_ALL || process.env.LC_CTYPE || process.env.LANG || '';
  const unicode = process.platform === 'win32'
    ? Boolean(process.env.WT_SESSION || process.env.TERM_PROGRAM === 'vscode' || process.env.TERM?.startsWith('xterm'))
    : /utf-?8/i.test(locale);
  if (!unicode) return 'plain';
  return /^(truecolor|24bit)$/i.test(process.env.COLORTERM ?? '') ? 'truecolor' : 'unicode';
}

/** Terminal approximation of the website SVG: two gates, a horizontal line,
 * and one gold point. The warm-paper plate keeps the actual blue readable on
 * dark terminals. No image protocol or font dependency. */
export function formatInstallerBanner(version?: string, presentation = terminalPresentation()): string {
  const wordmark = 'Principles Disciple (PD) - Installer' + (version ? ` ${version}` : '');
  if (presentation === 'plain') return `|--*--|  ${wordmark}`;

  const gate = (left: string, dot = '', right = ''): string => presentation === 'truecolor'
    ? `\x1b[48;2;250;250;247m\x1b[38;2;36;59;83m${left}${dot ? `\x1b[38;2;183;121;31m${dot}\x1b[38;2;36;59;83m` : ''}${right}\x1b[0m`
    : pc.blue(left) + pc.yellow(dot) + pc.blue(right);
  return [
    gate('  │   │  '),
    `${gate('──┼─', '●', '─┼──')}  ${pc.bold(wordmark)}`,
    gate('  │   │  '),
  ].join('\n');
}

function printLine(message: string, plainPrefix: string, richPrefix: () => string): void {
  if (!_quiet) console.log(`${terminalPresentation() === 'plain' ? plainPrefix : richPrefix()} ${message}`);
}

const logger = {
  info: (msg: string) => printLine(msg, '[INFO]', () => pc.blue('ℹ')),
  success: (msg: string) => printLine(msg, '[OK]', () => pc.green('✔')),
  warn: (msg: string) => printLine(msg, '[WARN]', () => pc.yellow('⚠')),
  error: (msg: string) => printLine(msg, '[ERROR]', () => pc.red('✖')),
  step: (msg: string) => {
    if (!_quiet) console.log(`\n${terminalPresentation() === 'plain' ? '--' : pc.blue('─')} ${msg}\n`);
  },
  list: (title: string, entries: { name: string; value: string }[]) => {
    if (_quiet) return;
    const plain = terminalPresentation() === 'plain';
    console.log(`\n${plain ? title : pc.bold(title)}`);
    entries.forEach(e => console.log(`  ${plain ? e.name : pc.cyan(e.name)}: ${e.value}`));
  }
};

export { logger };
