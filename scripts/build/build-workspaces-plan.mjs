/**
 * Dependency-ordered workspace build plan. This is the single authority shared
 * by the parallel builder and the worktree-readiness probe; duplicating the
 * workspace list in either consumer would silently drift when a package is added.
 */
export const BUILD_WAVES = Object.freeze([
  Object.freeze(['@principles/core', '@principles/install-layout', '@principles/pd-skills']),
  Object.freeze(['@principles/host-runtime', 'create-principles-disciple']),
  Object.freeze(['@principles/codex-adapter', '@principles/workbuddy-adapter', 'principles-disciple', '@principles/pd-mcp-server']),
  Object.freeze(['@principles/pd-cli', '@principles/pd-console']),
]);

export const BUILD_WORKSPACE_NAMES = Object.freeze(
  BUILD_WAVES.flat().slice().sort(),
);
