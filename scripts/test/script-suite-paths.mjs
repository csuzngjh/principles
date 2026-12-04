// One naming boundary for both runner discovery and the CI impact resolver.
// Product-side packaging/export guards and the mixed CLI/SQLite ingress suite
// (cli-pain-lab-runtime-safety-regression) keep product names and stay core.
const LAB_PREFIXES = ['principle-learning-lab-', 'pd-lab-', 'prr-', 'aa-'];
export const SCRIPT_TEST_GLOBS = ['__tests__/**/*.test.ts', '__tests__/**/*.test.mjs'];
const LAB_SCRIPT_TEST_GLOBS = LAB_PREFIXES.flatMap((prefix) =>
  ['ts', 'mjs'].map((ext) => `__tests__/**/${prefix}*.test.${ext}`),
);
const PROMPT_EXPERIMENT_TESTS = ['ts', 'mjs'].map(
  (ext) => `../experiment/prompt-v2/scripts/__tests__/**/*.test.${ext}`,
);

export const LAB_TEST_GLOBS = [...LAB_SCRIPT_TEST_GLOBS, ...PROMPT_EXPERIMENT_TESTS];

export function isLabImpactPath(file) {
  if (file.startsWith('experiment/')) return true;
  if (!file.startsWith('scripts/')) return false;
  const rel = file.slice('scripts/'.length);
  if (rel.startsWith('__tests__/')) {
    const name = rel.split('/').at(-1);
    return LAB_PREFIXES.some((prefix) => name.startsWith(prefix));
  }
  const source = rel.replace(/^dev\//, '');
  return LAB_PREFIXES.some((prefix) => source.startsWith(prefix) || source.startsWith(prefix.slice(0, -1) + '/'));
}
