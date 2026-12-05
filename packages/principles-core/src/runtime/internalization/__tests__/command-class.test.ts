import { describe, expect, it } from 'vitest';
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
  ])('%s', (command, expected) => {
    expect(classes(command)).toEqual(expected);
  });

  it('counts a forced push as rewrite only, even next to a plain push', () => {
    expect(classes('git push --force')).not.toContain('vcs_publish');
    expect(classes('git push && git push -f')).toEqual(['vcs_publish', 'vcs_rewrite']);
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
