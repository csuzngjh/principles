<!-- pd-error-record
{
  "schemaVersion": 1,
  "recordType": "occurrence",
  "occurrenceId": "OCC-20261215T143930Z-ajrgzkffpf",
  "patternRecordId": "P-ERR-083",
  "displayId": "ERR-083",
  "originPattern": "EP-02",
  "observedAt": "2026-12-15",
  "source": "PR #3082 CI run 49562076884",
  "invariant": "shared-test-setup-must-not-preload-consumer-mocked-modules",
  "severity": "P3",
  "escaped": "verify-merge",
  "caughtBy": "ci",
  "guard": "packages/create-principles-disciple/tests/install-layout-mock-ordering.test.ts"
}
-->

The hardened real-home sentinel imported `@principles/install-layout` from a package setup file, so the shared setup loaded the module before test-file `vi.mock('node:os')` hooks ran. The resolver retained the real `os.homedir()` binding, and the Linux CI HOME-deletion fallback test resolved `/home/runner/.pd` instead of the mocked temporary home. The fix removes install-layout from the setup module graph and uses a conservative read-only watch-candidate set, guarded by `packages/create-principles-disciple/tests/install-layout-mock-ordering.test.ts`.
