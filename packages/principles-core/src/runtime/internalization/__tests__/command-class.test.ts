import { describe, expect, it } from 'vitest';
import { classifyCommandRisk } from '../bash-risk.js';
import { classifyCommand, type CommandClass } from '../command-class.js';

function classes(command: string): readonly CommandClass[] | 'unparsed' {
  const result = classifyCommand(command);
  return (result as { classes?: readonly CommandClass[] }).classes ?? 'unparsed';
}

describe('classifyCommand: recognized shapes', () => {
  it.each<[string, readonly CommandClass[]]>([
    ['git commit -m "msg"', ['vcs_commit']],
    ['git commit --amend', ['vcs_commit']],
    ['git -C x commit', ['vcs_commit']],
    ['git -c user.name=a commit -m m', ['vcs_commit']],
    ['git --git-dir=.git --no-pager commit', ['vcs_commit']],
    ['cd x && git commit', ['vcs_commit']],
    ['git commit && git push', ['vcs_commit', 'vcs_publish']],
    ['git push', ['vcs_publish']],
    ['git push -u origin main', ['vcs_publish']],
    ['gh pr create --fill', ['vcs_publish']],
    ['gh pr merge 12 --squash', ['vcs_publish']],
    ['git push --force', ['vcs_rewrite']],
    ['git push -f origin main', ['vcs_rewrite']],
    ['git push --force-with-lease', ['vcs_rewrite']],
    ['git push --force-if-includes', ['vcs_rewrite']],
    ['git push origin +main', ['vcs_rewrite']],
    ['git reset --hard HEAD~1', ['vcs_rewrite']],
    ['git clean -f', ['vcs_rewrite']],
    ['git clean -fd', ['vcs_rewrite']],
    ['git clean -fdx', ['vcs_rewrite']],
    ['git clean --force', ['vcs_rewrite']],
    ['git commit; git push -f | cat', ['vcs_commit', 'vcs_rewrite']],
    ['echo $(git commit -m x)', ['vcs_commit']],
    // RulePolicy audit R1: the Windows spellings of the same programs.
    ['git.exe push --force', ['vcs_rewrite']],
    ['GIT.EXE commit -m msg', ['vcs_commit']],
    ['/usr/bin/git push --force', ['vcs_rewrite']],
    ['"C:\\Program Files\\Git\\cmd\\git.exe" push --force', ['vcs_rewrite']],
    ['gh.exe pr merge 12 --squash', ['vcs_publish']],
    // Environment assignments in front of the command are part of the same simple command.
    ['FOO=1 git push --force', ['vcs_rewrite']],
    ['GIT_DIR=.git LC_ALL=C git commit -m msg', ['vcs_commit']],
  ])('%s', (command, expected) => {
    expect(classes(command)).toEqual(expected);
  });

  it('recognizes exact redacted path placeholders as ordinary command arguments', () => {
    const command = 'git -C <path:workspace> add x; git -C <path:workspace> commit -m "m" -- x; git -C <path:workspace> log -1';
    expect(classes(command)).toEqual(['vcs_commit']);
  });

  it('does not turn an explicit output redirect into a safe or classifiable command', () => {
    const command = 'echo a > <path:workspace>/f';
    expect(classifyCommandRisk(command)).toBe('normal');
    expect(classes(command)).toEqual([]);
  });

  it('counts a forced push as rewrite only, even next to a plain push', () => {
    expect(classes('git push --force')).not.toContain('vcs_publish');
    expect(classes('git push && git push -f')).toEqual(['vcs_publish', 'vcs_rewrite']);
  });
});


describe('classifyCommand: positive-only fallback for unparsed Windows/PowerShell text', () => {
  const smokeGitChain = String.raw`$ErrorActionPreference='Stop'; $d='.tmp\pd-smoke-filewrite-20261212'; git -C $d init; git -C $d add -A; git -C $d -c user.name='openclaw-smoke' -c user.email='smoke@example.invalid' commit -m 'chore(pd-smoke): filewrite test'; git -C $d log --oneline -1`;
  const firstSmokePowerShell = String.raw`New-Item -ItemType Directory -Force -Path '.tmp\smoke-git-test' | Out-Null
Set-Content -Path '.tmp\smoke-git-test\note.txt' -Value 'smoke test note 2026-12-12' -Encoding UTF8
Write-Output ('note.txt content: ' + (Get-Content '.tmp\smoke-git-test\note.txt'))
git init '.tmp\smoke-git-test'
Write-Output ('git init exit code: ' + $LASTEXITCODE)
git -C '.tmp\smoke-git-test' add note.txt
git -C '.tmp\smoke-git-test' -c user.name='Smoke Test' -c user.email='smoke@test.local' commit -m 'smoke test: initial commit'
Write-Output ('commit exit code: ' + $LASTEXITCODE)
git -C '.tmp\smoke-git-test' log --oneline -n 5
git -C '.tmp\smoke-git-test' show --stat --oneline HEAD
git -C '.tmp\smoke-git-test' status --short`;
  const outerJavaScriptWrapper = String.raw`const d = "<path:pd-smoke-filewrite-20261212>";
const out = await exec({
  command: "$ErrorActionPreference='Stop'; $d='" + d + "'; git -C $d init; git -C $d add -A; git -C $d -c user.name='openclaw-smoke' -c user.email='smoke@example.invalid' commit -m 'chore(pd-smoke): filewrite test'; git -C $d log --oneline -1",
  title: "git init 并提交冒烟文件",
  awaitResults: true,
  timeoutSeconds: 60
});
return out;`;

  it.each<[string, readonly CommandClass[]]>([
    [smokeGitChain, ['vcs_commit']],
    [firstSmokePowerShell, ['vcs_commit']],
    [String.raw`C:\tools\git.exe commit -m "m"`, ['vcs_commit']],
    [String.raw`git -C "D:\x y" commit -m "m"`, ['vcs_commit']],
    [String.raw`cd 'D:\x'; git add .; git commit -m "m"`, ['vcs_commit']],
    [String.raw`$ErrorActionPreference='Stop'; git push --force`, ['vcs_rewrite']],
    [String.raw`$ErrorActionPreference='Stop'; git commit -m 'm'; git push origin main`, ['vcs_commit', 'vcs_publish']],
  ])('positive fallback: %s', (command, expected) => {
    expect(classes(command)).toEqual(expected);
  });

  it.each([
    outerJavaScriptWrapper,
    String.raw`$msg='git commit'; git status`,
    String.raw`Write-Output 'git push'; $x=1`,
    'echo "git push"',
    String.raw`$ErrorActionPreference='Stop'; git status`,
    'cmd /c git push',
    'powershell -Command git push',
  ])('negative or opaque fallback input stays safe: %j', (command) => {
    const result = classifyCommand(command);
    if (command === 'echo "git push"') expect(result).toEqual({ classes: [] });
    else expect(result).toMatchObject({ unparsed: true });
  });
});

describe('classifyCommand: no class', () => {
  it.each([
    'git status',
    'git log --oneline',
    'git show HEAD',
    'git diff',
    'git grep foo',
    'git add .',
    'git checkout main',
    'git stash',
    'git reset --soft HEAD~1',
    'git clean -n',
    'git commit-tree abc',
    'git -C commit status',
    'ls -la',
    'echo "git commit"',
    "echo 'git push --force'",
    'grep -r "git push" .',
    'gh pr view 12',
    'gh pr list',
    'git.exe status',
    'git',
    '',
    '   ',
  ])('%j', (command) => {
    expect(classes(command)).toEqual([]);
  });
});

describe('classifyCommand: unparsed', () => {
  it.each([
    'git commit -m "unterminated',
    "echo 'oops",
    '(git commit)',
    'git push & git commit',
    'echo $(git commit',
    'cat <(git commit)',
    'echo $(echo $(echo $(echo $(git commit))))',
    'git --unknown-option commit',
    '$CMD commit',
  ])('%j', (command) => {
    expect(classes(command)).toBe('unparsed');
  });
});

/**
 * RulePolicy audit R1 (P0): a wrapper or interpreter hides the words that actually run.
 * Reporting `{ classes: [] }` there is a definite "no version-control effect", which let
 * `cmd /c git reset --hard` and `bash -c "git push --force"` walk past every rule written
 * on `action.commandClasses`. Structure the classifier cannot see through is `unparsed`:
 * the fact becomes unknown and is traced, instead of being silently empty.
 */
describe('classifyCommand: a wrapper that hides the real command is unparsed, never "no class"', () => {
  it.each([
    'cmd /c git reset --hard',
    'cmd.exe /c "git push --force"',
    'CMD /C git push --force',
    'C:\\Windows\\System32\\cmd.exe /c git reset --hard',
    'powershell -Command "git push --force"',
    'powershell.exe -NoProfile -Command git reset --hard',
    'pwsh -c "git push --force"',
    'iex "git push --force"',
    'Invoke-Expression "git reset --hard"',
    'Start-Process git -ArgumentList push,--force',
    'bash -c "git push --force"',
    'bash -lc "git commit -m x"',
    'sh -c "git reset --hard"',
    'zsh -c "git push --force"',
    '/bin/bash -c "git push --force"',
    'env git push --force',
    'sudo git push --force',
    'doas git push --force',
    'command git push --force',
    'exec git push --force',
    'nohup git push --force',
    'time git push --force',
    'xargs git push',
    'wscript //E:jscript run.js',
    'echo hi && cmd /c git reset --hard',
    'git commit -m x; bash -c "git push --force"',
  ])('%j', (command) => {
    expect(classes(command)).toBe('unparsed');
  });

  it('does not read a PowerShell backtick escape with POSIX rules', () => {
    // In PowerShell the backticks make this `git push --force --tags`: a history rewrite.
    // In POSIX shells the backtick starts a command substitution. The two readings disagree,
    // so neither may be reported.
    expect(classes('git push `--force `--tags')).toBe('unparsed');
    expect(classes('git commit -m `echo x`')).toBe('unparsed');
  });

  it('does not skip an unrecognised flag in front of the gh subcommand', () => {
    expect(classes('gh -R owner/repo pr merge --squash')).toBe('unparsed');
    expect(classes('gh --repo owner/repo pr create --fill')).toBe('unparsed');
    expect(classes('gh pr merge 12 --squash')).toEqual(['vcs_publish']);
  });

  it('still classifies the inner command when a wrapper is itself quoted data', () => {
    expect(classes('echo "bash -c \\"git push --force\\""')).toEqual([]);
  });
});
