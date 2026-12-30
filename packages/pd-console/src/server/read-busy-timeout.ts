/**
 * How long a Console READ waits on a locked database before it says so.
 *
 * The Console serves every workspace of an installation from one thread, and
 * a SQLite read waits on a lock INSIDE the call: no timer can cut that wait
 * short, so while one workspace's read waits, every other workspace's request
 * waits behind it. The all-hosts budget (3 s per source) is kept only if the
 * wait itself is short — with the core default of 5 s, one locked workspace
 * held a merged read for 5.5 s and one addressed read for 27 s (SPEC §7, §9.1
 * 锁忙).
 *
 * A reader gains nothing from a long wait: in WAL mode a reader never waits
 * for a writer, and a lock that lasts (a tool, a backup, a stuck process) is
 * reported — "unread", never zero — and read again on the next refresh.
 * Writes keep the default: a writer's wait is its backpressure.
 *
 * Every read-only open under `src/server` passes this. Same bound as the
 * host's own trajectory reader (correction-trajectory-reader).
 */
export const READ_BUSY_TIMEOUT_MS = 250;
