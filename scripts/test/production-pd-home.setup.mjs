/**
 * Package-level PD home mode pin (vitest `setupFiles`).
 *
 * The shared globalSetup (temp-lifecycle.mjs) injects a run-scoped
 * PD_EXPERIMENT_ROOT into every vitest run so that ANY test driving a
 * production entry can never write the real user `~/.pd` (RulePolicy audit
 * 2026-12-08: an unisolated gate run wrote a degraded-enforcement marker into
 * the real home). A run that declares its own PD_EXPERIMENT_ROOT keeps
 * authority; the injection never overrides it.
 *
 * This file is the explicit OPT-OUT for suites that exercise the
 * PRODUCTION-default home resolution against per-test fake homes: an
 * experiment-mode PD home refuses workspaces and host overrides that sit
 * outside the lab root, so such suites fail wholesale when the injection is
 * active. Deleting the variable for the package's workers restores the exact
 * production semantics they were built against. The isolation invariant stays
 * intact because these suites pin the home authorities (HOME/USERPROFILE or
 * explicit layout homes) per test — the injection keeps protecting every
 * package that does not pin.
 *
 * An opt-out suite must ALSO register sandbox-user-home.setup.mjs after this file,
 * otherwise production-default resolution lands on the real user home;
 * scripts/check-vitest-home-isolation.cjs (verify:merge) enforces the pairing.
 *
 * Usage (package vitest config):
 *   setupFiles: ['../../scripts/test/production-pd-home.setup.mjs'],
 */
if (process.env.VITEST && !process.env.PD_TEST_KEEP_EXPERIMENT_ROOT) {
  delete process.env.PD_EXPERIMENT_ROOT;
}
