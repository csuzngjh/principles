import { describe, expect, it } from 'vitest';
import {
  IS_WITHIN_PREFIX_SOURCE,
  isWithinPrefix,
  matchesAnyPrefix,
  toPolicyPathKey,
} from '../rule-policy/rule-policy-paths.js';

describe('toPolicyPathKey (posix)', () => {
  const root = '/work/proj';
  it('returns the relative key', () => {
    expect(toPolicyPathKey('/work/proj/src/a.ts', root, 'linux')).toBe('src/a.ts');
  });
  it('maps the root itself to the empty key, with or without trailing separator', () => {
    expect(toPolicyPathKey('/work/proj', root, 'linux')).toBe('');
    expect(toPolicyPathKey('/work/proj/', root + '/', 'linux')).toBe('');
  });
  it('collapses duplicate separators, "." and ".." segments, trailing separators', () => {
    expect(toPolicyPathKey('/work//proj/./src/../src//a.ts/', root, 'linux')).toBe('src/a.ts');
  });
  it('returns null when ".." escapes the root, a sibling or the parent', () => {
    expect(toPolicyPathKey('/work/proj/../other/a.ts', root, 'linux')).toBeNull();
    expect(toPolicyPathKey('/work', root, 'linux')).toBeNull();
    expect(toPolicyPathKey('/work/project/a.ts', root, 'linux')).toBeNull();
    expect(toPolicyPathKey('/../etc/passwd', root, 'linux')).toBeNull();
  });
  it('is case sensitive on posix', () => {
    expect(toPolicyPathKey('/work/proj/Src/A.ts', root, 'linux')).toBe('Src/A.ts');
    expect(toPolicyPathKey('/WORK/proj/a.ts', root, 'linux')).toBeNull();
  });
  it('rejects relative, empty and NUL-containing input', () => {
    expect(toPolicyPathKey('src/a.ts', root, 'linux')).toBeNull();
    expect(toPolicyPathKey('', root, 'linux')).toBeNull();
    expect(toPolicyPathKey('/work/proj/a\0b', root, 'linux')).toBeNull();
    expect(toPolicyPathKey('/work/proj/a', 'relative/root', 'linux')).toBeNull();
  });
  it('does not treat a drive-letter path as absolute on posix', () => {
    expect(toPolicyPathKey('C:\\proj\\a.ts', 'C:\\proj', 'linux')).toBeNull();
  });
  it('is idempotent: re-normalizing root + key returns the key', () => {
    const key = toPolicyPathKey('/work/proj/a/./b//c/', root, 'linux');
    expect(key).toBe('a/b/c');
    expect(toPolicyPathKey(`${root}/${key}`, root, 'linux')).toBe(key);
  });
  it('never contains a backslash', () => {
    expect(toPolicyPathKey('/work/proj/a\\b/c', root, 'linux')).toBe('a/b/c');
  });
});

describe('toPolicyPathKey (win32)', () => {
  const root = 'C:\\Work\\Proj';
  it('unifies separators and lowercases the whole key', () => {
    expect(toPolicyPathKey('C:\\Work\\Proj\\Src\\A.ts', root, 'win32')).toBe('src/a.ts');
    expect(toPolicyPathKey('C:/Work/Proj/Src/A.ts', root, 'win32')).toBe('src/a.ts');
  });
  it('treats drive letter and segment case as equivalent', () => {
    expect(toPolicyPathKey('c:\\WORK\\proj\\SRC\\a.ts', root, 'win32')).toBe('src/a.ts');
    expect(toPolicyPathKey('C:\\work\\PROJ\\src\\A.TS', 'c:\\Work\\Proj', 'win32')).toBe('src/a.ts');
  });
  it('maps the root to the empty key and handles dot segments', () => {
    expect(toPolicyPathKey('C:\\Work\\Proj\\', root, 'win32')).toBe('');
    expect(toPolicyPathKey('C:\\Work\\Proj\\x\\..\\.\\y', root, 'win32')).toBe('y');
  });
  it('returns null for a different drive, outside root, or escaping ".."', () => {
    expect(toPolicyPathKey('D:\\Work\\Proj\\a.ts', root, 'win32')).toBeNull();
    expect(toPolicyPathKey('C:\\Work\\Proj2\\a.ts', root, 'win32')).toBeNull();
    expect(toPolicyPathKey('C:\\Work\\Proj\\..\\Other', root, 'win32')).toBeNull();
    expect(toPolicyPathKey('C:\\..\\x', root, 'win32')).toBeNull();
  });
  it('refuses drive-relative and root-relative paths', () => {
    expect(toPolicyPathKey('C:Work\\Proj\\a.ts', root, 'win32')).toBeNull();
    expect(toPolicyPathKey('\\Work\\Proj\\a.ts', root, 'win32')).toBeNull();
  });
  it('accepts the extended-length drive prefix, refuses \\\\?\\UNC\\', () => {
    expect(toPolicyPathKey('\\\\?\\C:\\Work\\Proj\\A.ts', root, 'win32')).toBe('a.ts');
    expect(toPolicyPathKey('\\\\?\\UNC\\srv\\share\\a.ts', root, 'win32')).toBeNull();
  });
  it('UNC: matches only inside the same server/share root; never matches a drive root', () => {
    const unc = '\\\\Srv\\Share\\Proj';
    expect(toPolicyPathKey('\\\\srv\\SHARE\\proj\\Sub\\A.ts', unc, 'win32')).toBe('sub/a.ts');
    expect(toPolicyPathKey('\\\\srv\\other\\proj\\a.ts', unc, 'win32')).toBeNull();
    expect(toPolicyPathKey('\\\\srv\\share\\a.ts', unc, 'win32')).toBeNull();
    expect(toPolicyPathKey('C:\\Work\\Proj\\a.ts', unc, 'win32')).toBeNull();
    expect(toPolicyPathKey('\\\\srv\\share\\proj\\a.ts', root, 'win32')).toBeNull();
    expect(toPolicyPathKey('\\\\srv', unc, 'win32')).toBeNull();
    expect(toPolicyPathKey('\\\\srv\\share\\..\\x', unc, 'win32')).toBeNull();
  });
  it('is idempotent', () => {
    const key = toPolicyPathKey('C:\\Work\\Proj\\A\\.\\B\\\\C\\', root, 'win32');
    expect(key).toBe('a/b/c');
    expect(toPolicyPathKey(`${root}\\${key}`, root, 'win32')).toBe(key);
  });
});

describe('isWithinPrefix', () => {
  it('matches equality and whole-segment prefixes', () => {
    expect(isWithinPrefix('src/a', 'src/a')).toBe(true);
    expect(isWithinPrefix('src/a/b.ts', 'src/a')).toBe(true);
    expect(isWithinPrefix('src', 'src/a')).toBe(false);
  });
  it('does not let src/a contain src/ab', () => {
    expect(isWithinPrefix('src/ab', 'src/a')).toBe(false);
    expect(isWithinPrefix('src/ab/c', 'src/a')).toBe(false);
  });
  it('never matches for an empty prefix (root is not a valid scope)', () => {
    expect(isWithinPrefix('', '')).toBe(false);
    expect(isWithinPrefix('src/a', '')).toBe(false);
    expect(isWithinPrefix('src/a', '/')).toBe(false);
    expect(isWithinPrefix('src/a', '///')).toBe(false);
  });
  it('ignores trailing "/" on the prefix (directory exemptions)', () => {
    expect(isWithinPrefix('memory/x.md', 'memory/')).toBe(true);
    expect(isWithinPrefix('memory', 'memory/')).toBe(true);
    expect(isWithinPrefix('memoryx/a', 'memory/')).toBe(false);
  });
  it('handles a single-file prefix such as MEMORY.md', () => {
    expect(isWithinPrefix('memory.md', 'memory.md')).toBe(true);
    expect(isWithinPrefix('memory.md.bak', 'memory.md')).toBe(false);
  });
});

describe('matchesAnyPrefix', () => {
  it('is true when any prefix matches and false for an empty list', () => {
    expect(matchesAnyPrefix('src/a/x', ['docs', 'src/a'])).toBe(true);
    expect(matchesAnyPrefix('src/ab', ['docs', 'src/a'])).toBe(false);
    expect(matchesAnyPrefix('src/a', [])).toBe(false);
    expect(matchesAnyPrefix('src/a', [''])).toBe(false);
  });
});

describe('IS_WITHIN_PREFIX_SOURCE (sandbox inline copy)', () => {
  const inlined: (key: string, prefix: string) => boolean = new Function(
    `${IS_WITHIN_PREFIX_SOURCE}\nreturn isWithinPrefix;`,
  )();

  it('only uses plain string methods (no closure over module state)', () => {
    expect(IS_WITHIN_PREFIX_SOURCE).not.toMatch(/\b(require|import|process|globalThis|path)\b/);
  });

  it('agrees with the TypeScript implementation on seeded random inputs', () => {
    let seed = 0x2f6e2b1;
    const next = (): number => {
      seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
      return seed;
    };
    const atoms = ['a', 'ab', 'b', 'src', 'src/a', '', '/', '//', 'a/', 'memory', '.md', '-'];
    const pick = (): string => {
      const n = next() % 4;
      let s = '';
      for (let i = 0; i < n; i += 1) s += atoms[next() % atoms.length];
      return s;
    };
    for (let i = 0; i < 2000; i += 1) {
      const key = pick();
      const prefix = next() % 3 === 0 ? key + pick() : pick();
      expect(inlined(key, prefix), JSON.stringify({ key, prefix })).toBe(isWithinPrefix(key, prefix));
    }
  });
});
