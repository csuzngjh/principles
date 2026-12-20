/** Page-level state, not a property of any one active rule.
 * Only a configured Owner who can release receives the exact binding. */
export type GlobalPauseControl =
  | { status: 'paused'; release: { pauseId: string; version: number } | null }
  | { status: 'clear' | 'unknown'; canPause: boolean };
