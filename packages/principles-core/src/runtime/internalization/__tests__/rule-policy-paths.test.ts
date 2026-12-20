import { describe, expect, it } from 'vitest';
import fc from 'fast-check';
import {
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

// ─── SPEC-PD-FORMAL-VERIFICATION-001 T1: post-realpath boundary properties ───

const PATH_SEGMENTS = ['src', 'Docs', 'a.ts', 'x', '.', '..', ''] as const;
const tailArb = fc.array(fc.constantFrom(...PATH_SEGMENTS), { maxLength: 5 }).map((segments) => segments.join('/'));

function expectNormalizedKeyShape(key: string | null): void {
  if (key === null) return;
  expect(key.includes('\0')).toBe(false);
  expect(key.includes('\\')).toBe(false);
  if (key === '') return;
  for (const segment of key.split('/')) {
    expect(segment.length).toBeGreaterThan(0);
    expect(segment).not.toBe('.');
    expect(segment).not.toBe('..');
  }
}

describe('T1 post-realpath path containment properties', () => {
  it('posix output is null or a normalized relative key, and re-normalization is stable', () => {
    fc.assert(
      fc.property(tailArb, fc.boolean(), (tail, inside) => {
        const target = `${inside ? '/work/proj' : '/work/other'}/${tail}`;
        const key = toPolicyPathKey(target, '/work/proj', 'linux');
        expectNormalizedKeyShape(key);
        if (key !== null) {
          const rebuilt = key === '' ? '/work/proj' : `/work/proj/${key}`;
          expect(toPolicyPathKey(rebuilt, '/work/proj', 'linux')).toBe(key);
        }
      }),
      { numRuns: 500 },
    );
  });

  it('win32 output is null or a lower-case normalized relative key, and re-normalization is stable', () => {
    fc.assert(
      fc.property(tailArb, fc.boolean(), (tail, inside) => {
        const winTail = tail.split('/').join('\\');
        const target = `${inside ? 'C:\\Work\\Proj' : 'D:\\Work\\Proj'}\\${winTail}`;
        const key = toPolicyPathKey(target, 'C:\\Work\\Proj', 'win32');
        expectNormalizedKeyShape(key);
        if (key !== null) {
          expect(key).toBe(key.toLowerCase());
          const rebuilt = key === '' ? 'C:\\Work\\Proj' : `C:\\Work\\Proj\\${key.split('/').join('\\')}`;
          expect(toPolicyPathKey(rebuilt, 'C:\\Work\\Proj', 'win32')).toBe(key);
        }
      }),
      { numRuns: 500 },
    );
  });

  it('NUL anywhere in an otherwise valid absolute input rejects the path on both platforms', () => {
    fc.assert(
      fc.property(tailArb, (tail) => {
        expect(toPolicyPathKey(`/work/proj/${tail}/a\0b`, '/work/proj', 'linux')).toBeNull();
        expect(toPolicyPathKey(`C:\\Work\\Proj\\${tail.split('/').join('\\')}\\a\0b`, 'C:\\Work\\Proj', 'win32')).toBeNull();
      }),
      { numRuns: 200 },
    );
  });

  it('no string is within an empty or slash-only prefix', () => {
    fc.assert(
      fc.property(fc.string(), (key) => {
        expect(isWithinPrefix(key, '')).toBe(false);
        expect(isWithinPrefix(key, '///')).toBe(false);
      }),
      { numRuns: 500 },
    );
  });
});
