# Error Pattern Index

This compact index is the first stop for coding tasks. Use it to select the relevant pattern records in `docs/process/error-management/records/patterns/` (the ERR authority since the PRI-799 Phase C cutover) instead of loading the whole records tree into context by default.

For a task, pick the matching pattern cards, read the listed ERR records, and state how the implementation avoids recurrence. If a review finding is another instance of an existing pattern, record an occurrence against it (`npm run error:record add-occurrence`) instead of creating a new top-level error class.

## Pattern Cards

### EP-01 Trust Boundary Validation

<!-- error-pattern-routing
{
  "id": "EP-01",
  "risk": "high",
  "pathSignals": [
    "src/adapters",
    "src/io",
    "validator",
    "parse",
    "schema"
  ],
  "diffSignals": [
    "JSON.parse",
    " as Record<",
    " as unknown as",
    " as TOutput",
    "Object.hasOwn",
    " in parsed",
    "degrad",
    "fallback"
  ],
  "requiredEvidence": [
    "Untrusted values stay unknown until a runtime guard validates them (rc-1/rc-2).",
    "Required fields fail loud when missing or malformed (rc-3).",
    "Every output-emitting path (happy/degraded/fallback/exhausted) emits only validated objects.",
    "An allowlist for an untrusted producer is derived from the exact serialized prompt projection, not from broader runner context the producer never saw; reserved sentinels are capability-enabled by their owning evidence condition and cannot be supplied through generic data fields (ERR-177).",
    "Arrays of evidence references validate every element as a non-empty string after trim, not merely that the array itself is non-empty (ERR-179).",
    "A field whose authority is declared server/collector-computed (timestamp, visibility, decision boundary) is read ONLY from the server-written position (e.g. evidenceVisibility.bySourceRef or a timestamp embedded in sourceRef), never from a same-named field the model can write; persisted model output is projected to an explicit field set and server-owned top-level keys are deleted at compose time (ERR-218)."
  ],
  "enforcement": "mixed"
}
-->

- **Use when**: handling parsed JSON, LLM output, SQLite rows, CLI options, artifact metadata, YAML, or caught errors — including degradation/fallback/retry-exhausted paths. Also applies to `as` casts on known-typed objects used to silence TypeScript index-signature complaints.
- **Failure mode**: `as` casts or typed helper parameters make untrusted runtime values look validated; runtime shape checks validate wrong field names, making checks vacuous; degradation paths emit objects built from validator-rejected candidates; **or `as Record<string, T>` casts silence TypeScript's index-signature complaint on a known-typed interface when direct `obj[key] = value` is type-safe (key is `keyof T`) — this sibling flavor needs NO runtime guard, just removal of the cast (ERR-001 recurrence PR #1104)**.
- **Must check**: values stay `unknown` until runtime guards validate them; required fields fail loud; arrays validate elements; `Object.hasOwn()` is used for untrusted keys; **plain-object lookup tables indexed by external input (`table[key]`) are guarded by `Object.hasOwn(table, key)` first — `table['__proto__']` returns `Object.prototype`, not `undefined` (ERR-013 broaden); prefer `Map` or `Object.create(null)` for externally-keyed tables**; shape checks validate fields that actually exist in the target type; **every output-emitting path (happy, degraded, fallback, exhausted) emits only validated objects — degradation is a content transform, not a trust escape hatch**; **for `as Record<string, T>` on a known-typed interface, attempt direct `obj[key] = value` first — if it compiles, the cast is unnecessary and must be removed (ERR-001 recurrence PR #1104)**; **trust allowlists are built from the rendered prompt payload, never from broader runner context; reserved sentinel names cannot be supplied through ordinary evidence fields (ERR-177)**; **reference arrays validate every element after trim, not only array length (ERR-179)**; **a server-computed trust field (timestamp, visibility, decision boundary) is never read back from a model-writable position — consume it from the server-authored record only, and strip model-emitted extras at the compose boundary (ERR-218)**.
- **Representative ERRs**: ERR-001, ERR-005, ERR-009, ERR-013, archived-054, archived-057, archived-061, archived-065, ERR-069, ERR-076, ERR-142, ERR-143, ERR-158, ERR-177, ERR-179, ERR-216, ERR-218.
- **Automation target**: static scan for `as Record<string, unknown>`, `as TOutput`, `as Record<string,` (index-signature silencer pattern), and casts near parse/adapter/DB/CLI boundaries; grep degradation/fallback functions for emit-before-validate; **grep producers that derive a status enum from a persisted OBJECT's truthiness (`x ? 'resolved'` / `x ? 'enabled'` shapes over stored reference objects) — the status must be derived from the invariant's witness field (ERR-158)**.

### EP-02 Production Path Wiring and Architecture Boundaries

<!-- error-pattern-routing
{
  "id": "EP-02",
  "risk": "high",
  "pathSignals": [
    "src/main",
    "src/preload",
    "src/index.ts",
    "package.json",
    "cli",
    "server",
    "dispatcher",
    "install",
    "prompt-serializer.ts",
    "evaluator-prompt-builder.ts",
    "evaluator-runner.ts",
    "artificer-runner.ts",
    "artificer-policy-generation.ts",
    "context-budget.ts",
    "base-peer-runner.ts"
  ],
  "diffSignals": [
    "BrowserWindow",
    "preload",
    "ipcMain",
    "export ",
    "registerCommand",
    ".command(",
    "new ",
    "resolve",
    "symlink",
    "link",
    "RETIRE",
    "retired",
    "gone",
    "tombstone",
    "census",
    "prompt size",
    "capacity",
    "MAX_PROMPT_CHARS",
    "capChars",
    "retryable",
    "asyncHandler",
    "writableEnded"
  ],
  "requiredEvidence": [
    "Prove the real production/public entry point consumes the changed mechanism (production-path integration or smoke evidence).",
    "If a shared contract changed, inspect and exercise the relevant cross-package consumers.",
    "Do not use isolated helper tests as the only production-wiring evidence.",
    "When retiring/renaming a registry-published value or deleting an operator-facing artifact, ALL read/display sites of the changed value plus every doc/test/inventory reference were enumerated before claiming synced/retired; audit-deferred surfaces stayed out of delete scope (ERR-024).",
    "When deleting a migration/backfill/compat layer, the HISTORICAL PERSISTED STATES it normalized were enumerated (oldest supported state gets a fixture test) before removal, so readers keep serving pre-existing rows (ERR-024).",
    "When a whole-object load→modify→save API coexists with a locked single-writer mutator for a sub-section, the generic save path strips that sub-section (lock-time current value wins) and the regression exercises the REAL load-modify-save caller path, not a hand-edited file (ERR-168).",
    "A preflight precedes every side effect whose recovery only the normal exit path performs; a refusal that returns early must not inherit cleanup registered later in the flow (ERR-183).",
    "A HOST-DECLARED tool name is accepted only when that host's OWN ROUTING (gate entry filter / dispatch set) proves the name reaches rule evaluation; a matcher regex that merely matches text is not routing evidence, and a non-file-mutation tool is never mapped to a file-mutation canonical kind (ERR-195).",
    "A predicate a fix introduces to distinguish 'already installed' from 'first install' must not read state that the same flow deletes or rebuilds before the next step; the failure-then-retry path gets its own test (ERR-209).",
    "A route that awaits before a side effect, under a timeout wrapper that answers but does not cancel, re-checks that its request is still live after the last await and before the first side effect; the regression drives the REAL wrapper and is mutation-proven both ways — guard removed turns it red, guard always-on turns the live-request case red (ERR-211).",
    "When a refactor moves or reuses a type or result shape across a module boundary, the type is imported from the authoritative owner of the runtime contract, every optional/public field has a live production producer, and architecture/convergence tests pin both ownership and exact shape (ERR-212).",
    "Conditional automation must gate the producer and queue mutation as well as consumer execution when the feature is disabled; intentional manual overrides are separate entry contracts (ERR-222).",
    "A stage never declares its own prompt/payload size constant: the limit is resolved from the capacity authority (model window) with a named runaway ceiling as backstop, an over-limit input fails once and terminally as a structured error (never a retryable plain Error), what an upstream generator may emit is bounded by the downstream stage capacity, and capacity tests run at production scale on the worst-case repair round with a calibration tripwire for hand-set overhead constants (ERR-231)."
  ],
  "enforcement": "semantic"
}
-->

- **Use when**: adding validators, dispatchers, activation paths, CLI commands, baselines, guards, helper APIs, or PDRuntimeAdapter implementations; also when tightening a shared store/API contract by adding a rejection guard, precondition, or FK check that throws; **also when changing a shared type union, interface, or service method signature that crosses package boundaries**; **also when changing a package's `name` field in `package.json` — CI workflows and scripts reference packages by name via `--workspace=<name>`, not by directory**; **also when a browser package imports a shared package barrel that may export Node-only modules, or when a diff adds an entry to an architecture/I/O exception registry**.
- **Failure mode**: a component exists and has isolated tests, but the real user/operator path never calls it; an adapter hand-builds a return object from a remembered schema instead of the real one, masked by `as`; OR a shared store method is tightened with a new rejection guard and isolated same-package tests pass, but cross-package production paths that call it without satisfying the new precondition break (ERR-083); **OR a shared type union is changed (e.g. status enum) or a new service method is added, but UI validators, integration tests, and `vi.mock` mocks are not updated, causing CI failures in downstream packages (ERR-083 broaden)**; **OR a browser runtime import targets a Node-oriented barrel, so tree-shaking still resolves filesystem, database, crypto, or other Node-only modules and the client build fails (ERR-100)**; **OR a shared constant or default value (e.g. `PRODUCTION_WORKSPACE_PATHS`) is changed from hardcoded values to cross-platform ones, but same-package or cross-package tests that hardcode the old values are not updated, causing CI failures on platforms where the old values were valid (ERR-083 recurrence PR #1183)**; **OR a shared test fixture/environment assumption is changed in one test file, but a sibling in-process test still reads env/filesystem directly — passes on dev machines whose real artifacts mask it, fails on clean CI runners (ERR-083 recurrence PRI-526)**.
- **Must check**: tests exercise the production entry point, not only leaf helpers; new CLI commands are registered in Commander; activation writes are read by the live prompt path; adapter return objects are built from the verbatim Typebox schema (RunHandleSchema/RunStatusSchema), not memory; new public types/functions are re-exported from barrel `index.ts` at every ancestor level; **a finally-blocked per-cycle budget/cleanup must not depend on a resource constructed after an early-return branch — enumerate every early return between resource-open and the budget and prove the budget still runs on each (the idle/empty path is usually the one the budget exists for; ERR-024 recurrence PR #1358)**; **when a durable decision is persisted before side effects, EVERY re-entry path (retry, lease-expiry recovery, reconciliation, resume) must consume that decision as the authority — never re-consult a non-deterministic advisor (LLM) for a decision already durably recorded but not yet applied (ERR-024 recurrence PR #1358 round 5: verdict drift)**; **when adding optional deps/fields/handlers to a constructor/service interface, grep ALL construction sites (`new X(` / `X({`) and update each one to pass the new deps — isolated tests on the helper alone do not prove the production path uses it (ERR-024 recurrence PRI-510)**; **the mirror applies when STARTING to pass a previously-dormant optional dependency into a construction path: grep ALL of the dependency's consumption sites (e.g., every `this.eventEmitter?.…` emission) — each dormant site activates with the new wiring's channel/semantics; route every site intentionally or filter to the intended events, with a negative-control test proving unintended sites stay dormant (ERR-024 recurrence PR #1389: wiring an emitter to forward two new events re-emitted routine `candidate_admission_decision` as `degradation_triggered` and changed flag-off behavior)**; **when a pure classifier sits behind a production resolver, "absent on valid input" and "input unresolvable" are different states — collapsing them creates dead branches that direct-call tests cannot catch; add one resolver→classifier composition test with the production input shape (ERR-024 recurrence PR #1551: the v2-out-of-scope partition was unreachable for v1 rules because key-absent collapsed into unresolvable-null)**; **when adding evidence fields to a failure payload mirrored across MULTIPLE observability surfaces (error details / evidencePack / telemetry events), grep ALL emission sites of the same logical failure and assert the full field set on EACH surface — partial propagation blinds the consumers the evidence was added for, and the gap lands outside the diff (ERR-024 recurrence PR #1574 review: evidencePack + `output_extraction_failed` carried finish metadata but the terminal `output_repair_exhausted` event kept its old payload)**; **when retiring/renaming a registry-published value (flag category, enum, shared constant) or deleting an operator-facing artifact (CLI command, scenario, doc section), grep ALL read/display sites of that value (config merge functions, CLI surfaces, console summaries) plus every doc/test/inventory reference (runner loops, file trees, counts) before claiming "synced/retired" — a write-side change does not propagate itself; a surface an audit explicitly deferred to a separate Owner decision stays out of delete scope until that decision lands (ERR-024 recurrence PRI-752)**; **when deleting a migration/backfill/compat layer (not merely retiring a value), enumerate the HISTORICAL PERSISTED STATES it normalized — a pre-state table/field the layer upgraded must stay readable after removal; keep one fixture test for the oldest supported state (ERR-024 recurrence PR #1645: deleting the evolution_tasks V2 column migration broke readers on pre-V2 tables with "no such column")**; **when adding a `throw`-on-missing guard to a `principles-core` store method consumed by other packages, grep all cross-package callers, confirm each satisfies the new precondition, and run at least one test in each consuming package**; **when changing a shared type union, grep `Set<string>` validators and `as` narrowing in UI layers; when adding a new method to a service that has `vi.mock` in tests, grep `vi.mock('../../src/core/<service>.js')` and add the new method to each mock**; **when changing a shared constant or default value (e.g. `PRODUCTION_WORKSPACE_PATHS`), grep for tests that hardcode the old value (e.g. `'D:\\.openclaw\\workspace'`) and replace with a constant mirroring the production default — same-package tests can break too, not just cross-package**; **when changing a package's `name` field, grep `--workspace=<old-name>` in `.github/workflows/*.yml` and all `package.json` scripts — npm workspace resolution uses the `name` field, not the directory name (ERR-083 broaden)**; **when changing a shared test fixture or environment assumption in a test file (beforeEach setup, HOME/path redirection), audit EVERY test in the file — in-process handler tests read env/filesystem directly while subprocess tests inherit the injected env — and re-verify under the clean condition (e.g., `HOME=<bogus>` locally) before pushing; a dev machine's real artifacts (e.g. a real `~/.openclaw` install) mask the failure that CI will hit (ERR-083 recurrence PRI-526)**; **UI display copy/styling derived from a status union must use an exhaustive `Record<Union, …>` map — binary ternaries fold unhandled members into a default that misrepresents their state (ERR-106)**; **a whole-object save API (load→modify→save) must not persist sub-sections owned by a dedicated locked single-writer mutator — the caller's snapshot is stale by the time the write lock is held, so merging it back silently deletes concurrently appended rows (a lost revoke re-activates a withdrawn governance fact), and protective merges keyed on "caller lacks the field" never fire once the loader returns the field as an own key (ERR-168: saveLedger vs mutateRuleCandidateBinding, PR #2137)**; **a route with side effects that awaits anything under `asyncHandler` must check the request is still live (`res.writableEnded || res.destroyed`) after its last await — the wrapper answers 504 at its budget but does not cancel the route, and turning a blocking step into an `await` is exactly what opens that window (ERR-211: the update route started a detached update for a request the page had been told had failed)**.
- **Durable round-trip addition (ERR-083 recurrence)**: for optional strings written from UI/CLI input, test empty-input → write → read and normalize blank input to the reader's canonical absent value (`null`).
- **Representative ERRs**: ERR-011, ERR-024, ERR-025, ERR-035, ERR-048, archived-053, archived-060, ERR-063, archived-064, ERR-067, ERR-069, ERR-070, ERR-083, ERR-100, ERR-106, ERR-107, **ERR-152**, **ERR-168**, ERR-183, **ERR-195**., ERR-209, ERR-211, ERR-212, ERR-222, **ERR-231**
- **Type-owner boundary (ERR-212)**: when an extraction reuses a type or result shape across a module boundary, re-derive its owner from the authoritative runtime contract and enumerate live producers for every optional/public field; never preserve a speculative or dead field merely because it exists in the copied shape. Pin the boundary with an architecture-direction guard and exact-shape convergence test.
- **Must check (ERR-195)**: before declaring a new tool name in a host's tool-semantics layer, read that host's gate entry filter (`gate.ts` sets, dispatch tables) to confirm the name is actually routed; a regex matcher that matches the text is not routing. Then confirm the canonical kind describes what the tool mutates — a ledger write is not a file write.
- **Forecast/replica mirror (ERR-152)**: a forecast, projection, preview, dry-run or simulation that mirrors a production selector must enumerate **every** policy parameter the selector takes. A parameter the mirror cannot supply (session ordinal, cursor, seed, clock) must not be silently defaulted into a *different* policy whose result is then presented as production fact. "The default is conservative" is a claim requiring evidence — in ERR-152 the only branch that could starve the newest activation was the default one. Return the policy the replica actually ran, and when a conclusion depends on a *policy attribute* (does production rotate?) rather than one round's value, compute it under the production policy rather than under the caller's degraded round. Prove parity differentially; a comment asserting "identical logic to production" is an untested assertion.
- **Must check (ERR-231)**: no stage-local prompt/payload size constant; resolve the cap from the model window (`prompt-capacity-effective-cap.test.ts`) with a structured terminal `input_invalid` above the runaway ceiling (`prompt-capacity-serializer.test.ts`, `prompt-capacity-evaluator-runner.test.ts`: one attempt, zero model calls); bound the generator by a derived policy size budget and feed gate failures back (`prompt-capacity-size-gate.test.ts`, `prompt-capacity-artificer-size-gate.test.ts`); keep production-scale and calibration tripwires green (`prompt-capacity-production-scale.test.ts`, `prompt-capacity-production-scale-small-window.test.ts`, `prompt-capacity-overhead-calibration.test.ts`); register new telemetry names (`npm run check:telemetry-events`, `workspace-telemetry-prompt-size.test.ts`). Tests live in `packages/principles-core/src/runtime/**/__tests__/` and `packages/host-runtime/tests/`.
- **Automation target**: command-tree tests, production-path smoke tests, fixture evidence that names the real dispatcher/facade, and schema-field cross-checks for adapter return shapes; cross-package CI tests that exercise store methods after a guard is added.

### EP-03 Fail Loud and Observable Degradation

<!-- error-pattern-routing
{
  "id": "EP-03",
  "risk": "high",
  "pathSignals": [
    "src/main",
    "server",
    "install",
    "cli",
    "runtime"
  ],
  "diffSignals": [
    "safeStorage",
    "saveState",
    "restart",
    "catch",
    "rollback",
    "nextAction",
    "reason",
    "persist",
    "success: true",
    "return true",
    "npm ci",
    "headersSent",
    "writableEnded"
  ],
  "requiredEvidence": [
    "Persistence/failure cannot become success: every refusal or degradation carries a structured reason + nextAction (rc-9).",
    "A cleanup/retirement pass that runs AFTER the primary side effect (the install is already committed) isolates each item's failure into a warning; one unreadable entry never turns a successful install into a reported failure (ERR-197).",
    "No empty catch blocks and no assertions hidden behind truthy conditionals.",
    "Failed stages do not report success or partial results as complete.",
    "A package-manager/installer exit code is never the evidence that the build needs are present — between `npm ci` and the first exec of a platform-specific tool, prove runnability by executing it (ERR-150).",
    "A status line describing N gates/checks derives each clause from its own witness field and is tested in the DISAGREEING combinations, not only all-on and all-off (ERR-182).",
    "A completeness claim over a date-partitioned log derives its candidate files from the producer's actual flush/naming behavior, counts every extra candidate file against the same file/byte budget, and degrades to partial + omitted files + a lower bound when a candidate is dropped (ERR-187).",
    "A duration computed from a monotonic clock (performance.now() arithmetic) that crosses into a runtime API with an integer/range contract (AbortSignal.timeout, setTimeout minimums, TTL windows) is clamped to the API's domain at the producer, and the contract is proven under the PRODUCTION default parameters — not only under an explicitly oversized test budget (ERR-191); integer-domain count config values are truncated before use (PR #3142).",
    "A bounded-loop aggregate preserves a failed later step's ok and skippedReason before breaking on a zero-count step; a partial failure is never reported as ok: true (ERR-236).",
    "A failure the code deliberately re-interprets as an acceptable state (an optional probe's 5xx read as \"nothing new\") must still surface that decision on the SUCCESS path as a returned field / event / structured log, and the assertion must be mutation-proven — otherwise a permanently broken dependency silently freezes a security-relevant decision with zero trace (ERR-204).",
    "Every diagnostic branch split by input shape gets its own test, and transport-class inputs assert that the underlying error code (ECONNREFUSED / ENOTFOUND / ETIMEDOUT) survives into the final message — Node/undici and most SDKs put the actionable text in `error.cause`, one level below `error.message` (ERR-206).",
    "A classifier that returns a collection represents \"could not classify\" separately from \"classified as none\" (the contract's unknown marker), with tests for the wrapper interpreters and the platform spellings of every program it knows (ERR-224).",
    "A contradiction or evidence validator scans only the authoritative field that carries the contradiction (for RulePolicy unsupported fact requests, factRequest.observe), never explanatory provenance prose; regression tests cover both honest mention of insufficient existing facts and a request to observe an existing catalog fact (ERR-226).",
    "A timeout budget built on a timer (Promise.race + setTimeout) bounds only waits that yield the thread — a synchronous resource wait (better-sqlite3 busy timeout) inside a single-threaded server that serves many workspaces starves the event loop so the budget never fires; bound the wait at the resource itself (a per-read busy timeout) and prove it with a real-lock regression (ERR-243).",
    "A record that cannot be applied inside a retryable ingest loop reaches a terminal, observable disposition: it is decided automatically when the host supplies enough evidence, otherwise it is held with a pointer naming the exact stored row and the ready-to-run operator command; the branch that stops a loop is proven by driving the same input twice (zero work and no new diagnostics on the second pass) red against the pre-fix state, and a condition the code re-interprets as acceptable (a rollout the host archived) is still returned on the success path as a field (ERR-244)."
  ],
  "enforcement": "mixed"
}
-->

- **Use when**: adding catch blocks, validators, degraded modes, installer results, JSON output, or fallback behavior.
- **Failure mode**: invalid input, failed cleanup, malformed config, or incomplete delivery silently becomes success or an unexplained fallback; **or a stricter optional authority is enabled but unavailable and the UI falls through to a legacy allow decision (ERR-102)**; **or a missing required fact is substituted with a sentinel value that satisfies a downstream structural check (non-empty/non-null), while the operator-facing success criterion measures an upstream dimension (generated/submitted) instead of the outcome dimension (admitted/delivered) — three individually-correct layers then compound into silently losing the Owner's input AND reporting success (ERR-112)**; **or a duration derived from monotonic-clock float arithmetic (budget remainder) reaches a runtime API whose contract requires an integer (`AbortSignal.timeout`) — it throws synchronously before any I/O, the catch path converts it into a retryable failure verdict that consumes a durable attempt, and every cycle repeats until the bounded-retry budget abandons the candidate without a single real upstream call; the instant-failure signature (1–5 ms, no network) masquerades as a provider outage (ERR-191)**.
- **Must check**: every refusal/degradation includes a structured reason and next action; no `catch {}`; no `if (valid) { assert }` tests that pass when data is absent; **for any sentinel/placeholder substitution on a semantically-required field, name the downstream consumer that performs a structural check the sentinel satisfies — if one exists, the substitution is a bug; classify missing facts as a discriminated `unavailable{reasonCode}` result instead (ERR-112)**; **every branch of a multi-path degradation (happy / V1-fallback / exhausted) applies the SAME failure guard — an alternate/degraded code path that skips the try/catch its siblings use will throw past a never-throws contract (PRI-428 recurrence: the V1 branch of runAdversarialLoop called createEvaluatorTask unguarded while the V2 branch wrapped it; the loop documented "never throws" but the V1 path could)**; **a concurrency primitive's failure/contention path (lock eviction, retry backoff) is itself a degradation path — it must be hardened so it cannot re-open the data-loss/race class the primitive was added to close (ERR-079: age-based lock eviction stole a live holder's lock after lockStaleMs, re-introducing the lost-update class the lock existed to prevent)**; **when FIXING a bug in a multi-branch failure path (happy / !ok / catch-throw / degraded), audit ALL sibling branches for the same defect — fixing only the primary failure path leaves sibling branches with stale state, wrong command paths, or CLI contract violations (ERR-089: the fix-side sibling of ERR-074)**; **new-guard placement audit: a fail-loud guard added to a multi-step mutating flow must execute BEFORE the first irreversible mutation of the thing it protects — a guard that runs after the swaps/copies has nothing left to protect and its own failure path exits on an already-mutated state (PRI-561 recurrence, PR #1379 review round: the host-runtime link check was originally placed AFTER plugin/console/core/pd-cli were swapped, so its early return reported requiresRestart:false over a half-updated install; fixed by moving delivery+links ahead of every package swap)**; **when one concept (workspace, session, store) is resolved through TWO entry-point chains, diff their priority orders and require a convergence test plus a divergence warning on each chain — a silent priority asymmetry between hook-side and command-side resolvers split state trees across two PD instances for days with all gates "correctly" rejecting (ERR-117, PRI-686)**; **reserve-then-fill resource creation must not publish the reserved handle (path/ID/registry entry) until the fill phase completes inside its own error boundary — a mid-fill failure otherwise advertises an incomplete resource as valid (ERR-118: a reserved backup dir was recorded as backupPath before the copy finished, so a mid-copy EPERM made /rollback eligible to restore a fragment as if complete)**; **an install/update pipeline that swaps runtime components must end with a post-apply boot smoke of the swapped entrypoint BEFORE recording success, and component node_modules materialization must be data-driven over the SAME component list everywhere it exists — the resolution-gap class recurred a third time (PRI-561 host-runtime links; the 2026-08-29 install-layout component gap; PRI-711 codex-adapter: the release-locks component list omitted codex-adapter so the payload shipped it bare, and pd-cli's eager import graph — health-codex statically importing it since PRI-625 Slice D — crashed every pd command at startup while the update still recorded success)**; **an external tool's exit code proves only that the command ran, never that its side effects are complete — for a best-effort dependency install (`optionalDependencies` are skipped silently by npm with exit 0), the pipeline must probe the capability by executing it before relying on it, and name the missing artifact in the failure (ERR-150: a macOS release leg lost `@typescript/typescript-darwin-arm64` and died minutes later inside TS7's native-binary resolver with an error that named neither npm nor the install)**; **before blaming a model/provider for a repeated structured output rejection, prove the obligation exists on BOTH sides of the seam — diff the gate's enforcement list against what the generating prompt actually states, and check whether the rejected payload was persisted at all; a gate-enforced obligation the prompt never mentions plus an unpersisted rejection payload yields a loud-but-undiagnosable failure that retries interpret as model instability (ERR-157: Artificer v2 echo obligation)**; **a branch that re-interprets a failure as an accepted state must emit that decision on the success path (returned field / event / log) and prove it with a mutation-checked assertion — a silent suppression of a security-relevant check is indistinguishable from the check never running (ERR-204); and a diagnostic message that branches on input shape needs one test per shape, with transport inputs asserting the `cause`-chained code (ERR-206)**; **a collection-valued classifier never encodes "could not parse" as an empty collection — it returns the contract's unknown marker, and wrapper interpreters plus platform spellings (backslash path, .exe/.cmd/.bat suffix) are tested (ERR-224)**.
- **Must check (ERR-225)**: an artifact family that participates in activation must be regression-tested against the real identity matrix — direct principle identity, derived candidate, and Owner-bound rule candidate — through assembly, envelope validation, and activation identity resolution; Owner-bound receipts must fail closed when missing, stale, or mismatched.
- **Must check (ERR-226)**: a contradiction validator scans only the authoritative field that carries the contradiction. For RulePolicy unsupported fact requests that field is `factRequest.observe`; explanatory text may mention existing facts as insufficient without failing, while observing an existing dotted fact id or quoted `history` must still fail.
- **Operator blocking verdicts must be closable**: every bucket that feeds a blocking verdict (`needsRecovery` and friends) needs a reachable operation that clears it; a bucket with no resolution op belongs in an advisory list instead, and a `nextAction` that names a precondition must be enforced by some gate — an unsatisfiable instruction on a permanently-true flag trains dismissal of the one bucket that reports real damage (ERR-192).
- **Must check (ERR-236)**: every step in a bounded aggregate loop contributes its `ok`/`skippedReason` before an early break; a zero-count failed step must turn the cycle report into `ok: false` with its reason.
- **Must check (ERR-243)**: an async timeout budget only bounds waits that yield the thread. A synchronous resource wait (SQLite busy timeout, sync file IO, native calls) inside a single-threaded server that serves many tenants/workspaces starves the event loop — the budget timer never runs, and one locked resource freezes every tenant (fingerprint: the budget exists but "never fires"; elapsed clusters near the resource layer's own default, e.g. 5 s per statement). Bound the wait at the resource (short per-connection busy timeout for reads; the writer's longer wait is its backpressure) and prove it with a regression that holds a REAL lock against the REAL handler.
- **Must check (ERR-244)**: a record that cannot be applied inside a retryable ingest loop reaches a terminal, observable disposition. Decide it automatically when the host supplies enough evidence (a transcript record written at a clearly different time is another message of the turn and is stored under its own key); otherwise hold with a pointer that names the exact stored row and the ready-to-run operator command — a conflict branch that returns before the checkpoint upsert turns every worker cycle into a replay of the same window (fingerprint: one rollout stays at the same checkpoint while coverage diagnostics grow by a constant per cycle). Prove the branch that stops the loop by driving the same input twice and asserting the second pass does zero work and writes no new diagnostics, red against the pre-fix state. A failure the code re-interprets as acceptable (a rollout the host archived) is still returned on the success path as a field.
- **Representative ERRs**: ERR-002, ERR-009, ERR-014, ERR-017, ERR-029, archived-041, archived-062, ERR-070, ERR-071, ERR-072, ERR-074, ERR-079, ERR-082, ERR-089, ERR-102, ERR-109, ERR-112, ERR-114, ERR-117, ERR-118, ERR-130, ERR-136, ERR-150, ERR-157, **ERR-176**, ERR-182, ERR-187, ERR-191, ERR-192, **ERR-197**, **ERR-204**, **ERR-206**, **ERR-213**, **ERR-224**, **ERR-225**, **ERR-226**, **ERR-227**, **ERR-236**, **ERR-243**, **ERR-244**.
- **Automation target**: grep/static guard for empty catch blocks and test assertions hidden behind truthy conditionals; for any function with a documented never-throws/degrades contract, diff-check that EVERY branch (including alternate-type/V1/early-exit branches) wraps the same external calls that the primary branch wraps; for fix PRs touching multi-branch failure paths, diff-check that the same CLI/rollback/exit contract is applied to every sibling branch (happy / !ok / catch / throw); review checklist: for each newly added guard in a diff, name the first mutation below its insertion point — if any exists, move the guard above it or prove the mutation is reversible; **for merges over tri-state facts (`boolean | null` where null = unavailable), require the Kleene test rows (false+null→null and null+false→null) alongside true+unknown — a definite `false` from one source must never resolve another source's unknown (ERR-109)**.

### EP-04 CLI and Operator Contract

<!-- error-pattern-routing
{
  "id": "EP-04",
  "risk": "medium",
  "pathSignals": [
    "packages/pd-cli",
    "commands",
    "installer",
    "pd-hook"
  ],
  "diffSignals": [
    "--json",
    "process.exit",
    "exitCode",
    "fail-open",
    "parseAsync",
    "commander",
    "dry-run",
    "dryRun",
    "--yes",
    "nonInteractive",
    "inquirer",
    "db.transaction"
  ],
  "requiredEvidence": [
    "Parser-level tests exercise the real Commander program (cli-7), not only handlers.",
    "Failed validation stops execution and does not mutate state (cli-2/cli-5).",
    "--json stdout emits exactly one parseable machine result (cli-1).",
    "A subprocess entry point whose contract is \"never block the host\" is proven fail-open from a spawned process — asserted exit code, plus exact stdout shape only in the writable-stdout cases — with stream failure forced both synchronously and as an async 'error' event, because lexical try/catch cannot reach the latter (ERR-156).",
    "Every `process.exit(...)` path is followed by `return`/`throw`, and a function annotated `never` is enforced at runtime; the exit path is asserted in-process with exit stubbed (ERR-181).",
    "A snippet described as paste-ready is parsed against a REAL file of that kind including its existing parent keys; the instruction edits the existing block instead of appending a duplicate root key (ERR-184).",
    "A guard script with an output-format flag computes its failure verdict BEFORE choosing the output format; assert the same exit code for every format combination (--strict and --strict --json), collect scan I/O errors instead of silently skipping them, and prove by mutation that the regression test fails when the verdict is moved back inside one branch (ERR-190)."
  ],
  "enforcement": "semantic"
}
-->

- **Use when**: touching `packages/pd-cli`, operator commands, installers, command registration, JSON mode, or the `pd-hook` subprocess entry.
- **Failure mode**: flags parse differently than handlers expect, `process.exit()` falls through, dry-run mutates, JSON stdout is polluted, or nextAction is unusable; **a guard's failure verdict computed inside one output-format branch lets the machine-readable mode exit 0 while still reporting every finding, silently turning the gate green (ERR-190)**.
- **Must check**: parser-level tests use the real Commander program; failed paths stop execution and do not mutate state; `--json` emits exactly one parseable object; `--no-<flag>` options are stored as the positive form (e.g., `--no-enqueue-next` → `opts.enqueueNext`), never `opts.noEnqueueNext`; **one-shot migration scripts that mutate multiple DB rows must wrap the mutation loop in `db.transaction(() => { ... })()` so partial failures roll back; docstrings claiming "default dry-run" must match `parseArgs()` actual default — verify by reading the flag-parsing code, not the docstring (ERR-023 recurrence on PR #1079)**; **interactive prompts (`inquirer` `select`/`confirm`/`input`) inside a function reachable from `--yes`/`--non-interactive`/`--json` must be gated on the real `nonInteractive` signal, not on `jsonMode`/`quiet` alone (`--yes` is non-interactive but still emits human output), and each non-interactive mode needs its own test (ERR-096)**; **an installer capability gate must be keyed on the axis the capability causally depends on, not on a co-located mode (payload/dependency mode gating a PATH-managed shim write silently dropped the global `pd` command from the recommended channel, and the suite pinned the misalignment as expected — PRI-697 then PRI-898 were the same gate judged twice by the wrong predicate); when fixing a gate's message or key, re-derive the axis itself and run the new contract test as negative control against pre-fix code (ERR-148)**; **a fail-open/host-facing subprocess must belt its PROCESS boundary, not only its pipeline: guard each exit-path write individually (one dead stream must not abort the other), attach `'error'` listeners to `stdout`/`stderr` because EPIPE arrives asynchronously, and give the entry promise a rejection handler that still emits the machine-readable object — best effort once stdout itself is the dead channel — then prove all three from a spawned process (ERR-156)**.
- **Representative ERRs**: ERR-021, ERR-022, ERR-023, ERR-029, archived-043, archived-053, ERR-063, ERR-066, ERR-089, ERR-096, ERR-140, ERR-148, ERR-156, ERR-181, ERR-184, ERR-190, ERR-215.
- **Automation target**: command wiring tests that call `program.parseAsync()` with full command paths; for migration scripts, grep the script for `db.transaction` and assert it wraps every `db.prepare(...).run()` call in the apply/mutate phase.

### EP-05 Loop State Freshness

<!-- error-pattern-routing
{
  "id": "EP-05",
  "risk": "medium",
  "pathSignals": [
    "retry",
    "repair",
    "loop",
    "runner",
    "lock"
  ],
  "diffSignals": [
    "attempt",
    "retry",
    "repair",
    "iteration",
    "maxAttempts",
    "for (",
    "while (",
    "takeover",
    "stale"
  ],
  "requiredEvidence": [
    "Each iteration reads fresh errors/current state, not a stale prior-iteration result (rc-7).",
    "Records are written with current-iteration data; next-attempt state is not stored as current evidence.",
    "Tests cover two distinct failing attempts with per-attempt assertions.",
    "Every path of a retry loop that made no progress (a failed cleanup or takeover inside it) falls through to the wait and the deadline check; a `continue` after a failed side effect is a synchronous endless loop (ERR-239)."
  ],
  "enforcement": "semantic"
}
-->

- **Use when**: implementing retries, repairs, multi-attempt validation, evidence timelines, or iterative LLM repair.
- **Failure mode**: current, next, and recorded state are conflated, so telemetry and repair prompts use stale errors.
- **Must check**: each iteration reads fresh errors; records are written with current-iteration data; next-attempt state is not stored as current-attempt evidence; **and the loop must be able to change the REQUEST, not only wait: an error class whose branches choose only "back off" or "give up" re-sends a payload the callee deterministically rejected, so N attempts are N copies of the same failure and the terminal error reads like instability (ERR-163)**; **and a failed cleanup or takeover inside a retry loop is no progress: it falls through to the bounded wait and the deadline check, never `continue` — its failure test drives a real unremovable object under an external hard time limit (ERR-239)**.
- **Representative ERRs**: ERR-018, ERR-067, ERR-163, ERR-239.
- **Automation target**: tests with two distinct failing attempts and assertions on per-attempt recorded errors.

### EP-06 Source of Truth and Generated Artifacts

<!-- error-pattern-routing
{
  "id": "EP-06",
  "risk": "high",
  "pathSignals": [
    "dist/",
    "generated",
    "create-principles-disciple",
    "package.json",
    ".github/workflows",
    "lockfile",
    "package-lock.json",
    "src/ui/pages",
    "src/ui/utils",
    "src/ui/components"
  ],
  "diffSignals": [
    "npm pack",
    "workspace:",
    "uses:",
    "spawn(",
    "process.exit",
    "main\":",
    "exports",
    "webServer",
    "port",
    "lstatSync",
    "import { format",
    "import { validate",
    "from \"../../utils/",
    "from '../utils/"
  ],
  "requiredEvidence": [
    "The source of truth was edited and the generator/artifact rebuilt, not the generated copy patched.",
    "A SCOPE change (host count, default value, gate threshold) edits each stale fact line in the spec/design doc; a blanket \"this section is superseded by revision N\" disclaimer is NOT synchronization — the old line is still what an operator reads (ERR-199).",
    "The lockfile CI consumes is the one updated; smoke installs run from packed output.",
    "Dependency-bump PRs state which package test/typecheck jobs CI path-filters skip and attach local evidence covering them: targeted vitest/tsc in consumer packages, default-import scan, npm ls single-copy check (ERR-131).",
    "New/changed entry points exist in ALL build paths (tsc, esbuild) that reference them.",
    "Before adding a NEW import of a shared utility (formatting/validation/logging/hashing), sibling implementations of the same purpose were searched (rg) and the one whose contract documents the needed guardrails was reused — two live implementations are a retirement signal, not a third-consumer license (ERR-126).",
    "Serving or executing from a repo build artifact proves freshness first — rebuild immediately before launch or use the canonical installed runtime path; servable packages stay covered by the root build authority so repo-wide builds refresh them (ERR-166).",
    "An artifact installed into a location shared by several checkouts (git common dir, core.hooksPath, global config) contains no environment-specific absolute path or per-checkout name; every install/bootstrap re-establishes it from the tracked template, and the shared entry resolves its toolchain from the CALLING worktree and fails loud when it is missing instead of falling back to PATH or exiting 0 (ERR-185).",
    "a frozen evidence package that hashes its producer's own source is rebound with the sanctioned rebinder in the same PR as the source edit, and the rebind proves the reviewed outcomes did not move (executionsHash/report rows/gold hashes); the drift gate stays blocking and names the drifted files plus the exact command (ERR-186)",
    "A code comment or architecture doc may only assert `X caused Y` when THIS round produced direct evidence for it, and the write-up lists the observations that contradict the claim; a remedy whose causality is unproven is labelled a mitigation with the experiment that would confirm it (ERR-205)"
  ],
  "enforcement": "semantic"
}
-->

- **Use when**: editing bundled packages, generated copies, package manifests, installer payloads, lockfiles, files under `packages/create-principles-disciple`, creating GitHub Actions workflows, writing test infrastructure scripts (e.g., Playwright webServer launchers), or launching/serving a dev console (or any long-lived service) from a repo checkout's build output.
- **Failure mode**: fixes are applied to generated copies or source-tree tests pass while the published artifact is incomplete; or the wrong package manager's lockfile is updated so CI's install step fails; **or an auxiliary/release lockfile outside the bump author's (and dependabot's) view — e.g. `release-locks/*/package-lock.json` — is left stale by a manifest bump, failing the release-bundle `npm ci` (ERR-068 recurrence 2026-09-14)**; **or `package.json` entry point (`main`/`exports`) is changed to reference a file that only one build tool generates (e.g., esbuild's `bundle.js`), breaking CI paths that use a different build tool (e.g., tsc generates `index.js`) (ERR-090)**; **or an E2E harness reuses any process already listening on a shared fixed port, so the browser tests an installed/stale build instead of the current worktree (ERR-101)**; **or a test hard-fails on a host network capability (e.g., IPv6 loopback) that a VPN/WFP filter silently blocks — `connect('::1')` returns EACCES while the IPv6 stack itself is healthy, so the test must probe-and-skip optional capabilities instead of assuming them (ERR-111)**; **or a repo-checkout build artifact (`packages/*/dist`) left OUTSIDE the root build authority is executed/served as if current — the artifact has no freshness owner (git ignores it, repo-wide builds skip it, the install chain never touches repo workspaces), so a stale pre-fix dist survives until someone launches it and the fixed bug appears to "reappear" (ERR-166: a 2026-10-16 pre-fix console dist survived 7 days in the primary checkout and was then served to the Owner)**.
- **Must check**: edit the source of truth and rerun the generator; package runtime dependencies are declared in the package that imports them; the lockfile CI consumes is the one updated; smoke tests install from packed output; **a dependency-bump PR names which package test/typecheck jobs CI path-filters skip and attaches local evidence covering them — targeted `vitest run` + `tsc --noEmit` in consumer packages, a default-import scan (`rg "\.default"` at the bumped package's import sites), and `npm ls <pkg>` single-copy check (a nested second copy = 0.x semver pairing conflict — pair-bump the sibling); regenerate auxiliary lockfiles the repo owns (`release-locks`) on any manifest bump (ERR-131, ERR-068)**; **a PR that adds or changes network-egress / privacy-boundary capability in a shipped package must update that package's published README disclosure (and root README absolute claims) in the same diff, locked by a disclosure-contract test (ERR-110)**; **when changing `package.json` entry points, verify the referenced file exists in ALL build paths (tsc, esbuild, webpack) — if not, add a re-export shim or post-build copy step**; **when creating new GitHub Actions workflows, grep existing workflows (e.g., ci.yml) for the `uses:` pinning convention and match it (commit SHA with `# vX` comment); when using `child_process.spawn()` in test scripts, avoid `shell: true` on Linux/CI (signals only kill the shell wrapper, orphaning the subprocess) and never call `process.exit()` in signal handlers before `child.on('exit')` fires**; **when adding LFS-tracked binary assets that tests read in CI, ensure every `actions/checkout` job running those tests has `lfs: true` (default is `false`, producing 132-byte pointer files that fail size/content assertions), and extend any pre-deploy LFS-pointer guard to cover the new asset paths (ERR-091)**; **Playwright `webServer` must use a test-only configurable port with `reuseExistingServer: false`; a port collision must fail loud rather than select an unidentified server (ERR-101)**; **on Windows, directory-ness checks that gate path canonicalization/containment must use stat-following semantics (`statSync().isDirectory()`), not `lstatSync()` — junctions and directory symlinks report as non-directories under lstat, silently skipping canonicalization and defeating lexical containment guards (ERR-090 recurrence)**; **a single-rename atomic directory publication issued right after a mass file write needs a bounded EPERM/EACCES retry with immutable-destination re-checks — antivirus/indexer handles transiently deny the rename on Windows (ERR-090 recurrence)**; **lexical path-containment guards must normalize BOTH sides (`path.resolve`) before comparing — a resolved read path never prefix-matches a raw env/workflow-provided root on Windows, where `${{ runner.temp }}` mixes `\` and `/` separators (ERR-090 recurrence 2026-08-28)**; **any serve/execute of a repo build artifact proves freshness first — rebuild immediately before launch or use the canonical installed runtime path (`~/.pd/runtime/...`); servable packages stay covered by the root `build` authority so every repo-wide build and worktree bootstrap refreshes their dist, and stale unserviced dists in a control-plane checkout are deleted on sight (ERR-166)**.; **when refactoring moves a DOM/composition element to a new container, the old instance is deleted in the same edit and the assembled file is checked for duplicate ids before commit — animation frameworks (GSAP) resolve target selectors with querySelectorAll semantics and drive every same-id copy, so a survivor renders as a duplicated, misplaced artifact (ERR-169)**; **when an installer or dependency postinstall writes a file into a location shared by every checkout (git common dir, `core.hooksPath`), the installed content must be environment-independent and re-established after the third-party step, and the shared runtime entry must resolve its toolchain from the calling worktree and fail loud when missing — never borrow another checkout's binary or exit 0 (ERR-185)**; **a frozen evidence package that hashes its producer's own source must be rebound with the sanctioned rebinder in the same PR as the source edit, and the rebind must prove the reviewed outcomes did not move (executionsHash / report rows / gold hashes); the drift gate stays blocking and its message names the drifted files plus the exact command (ERR-186)**.
- **Representative ERRs**: ERR-040, archived-041, archived-050, ERR-068, ERR-084, ERR-090, ERR-091, ERR-101, ERR-110, ERR-111, ERR-113, ERR-126, ERR-131, ERR-133, ERR-139, ERR-141, ERR-144, ERR-166, ERR-169, ERR-185, ERR-186, **ERR-199**, **ERR-205**.
- **Automation target**: generated-artifact checks plus clean `npm pack` install smoke tests; CI lockfile-consistency gate; entry-point resolution check after both tsc and bundler builds; **for generators that reset+rewrite a tree, a rebuild test with a planted rogue file (must vanish) and a post-run `git status` cleanliness assertion (ERR-113)**; **before importing a utility (formatting/validation/logging/hashing), rg-search for sibling implementations of the same purpose and reuse the one whose contract documents the needed guardrails — two live implementations are a retirement signal, not a third-consumer license (ERR-126)**; **a bounded-wait/retry timeout must never be reported as a deterministic data error — keep the last raw answer, classify it, and say what was actually waited for (ERR-144)**; **`scripts/__tests__/git-hooks-dispatcher.test.ts` pins the installed hook bytes against `_worktrees`/`node_modules`, byte-identity after a second worktree installs, per-worktree binary+config, loud failure without local deps, `LEFTHOOK_BIN` precedence and `LEFTHOOK=0` (ERR-185)**.

### EP-07 Runtime State Source Alignment

<!-- error-pattern-routing
{
  "id": "EP-07",
  "risk": "medium",
  "pathSignals": [
    "resolver",
    "config",
    "state",
    "cache"
  ],
  "diffSignals": [
    "let cached",
    "let last",
    "{...output",
    "timeout",
    "Timeout",
    "deadline",
    "AbortSignal",
    "headersTimeout",
    "issuedAt",
    "validUntil"
  ],
  "requiredEvidence": [
    "Returned state is read from the canonical source after writes; lineage fields come from one authority (rc-6).",
    "Module-level caches keyed by input use Map<string, T>, not single-valued slots.",
    "A configured deadline is proven to be the tightest timer on the actual wire path.",
    "Index-correlated collections cross every boundary (getters, `list*`, caches, serialization) on the SAME terms — if one member of a pair is cloned, all are, and the mutation test mutates each member as handed out and asserts the consequence at the persisted record (ERR-147).",
    "Identity/equality predicates are computed over the complete canonical source data — never a display projection and never a truncated prefix; a comparison that exceeds its budget is reported as an explicit limitation, never asserted as equality or as a conflict (ERR-188).",
    "Durable lifecycle recovery derives revision, round, output, and terminal-completion facts from the authoritative persisted evidence chain; positional loop identity or one convenient run row is not proof (ERR-214).",
    "Derived exact-link evidence caches are revalidated in the same transaction when newly inserted raw evidence makes an existing association contradictory or ambiguous; withdrawal of a provenance anchor invalidates dependent conclusions without erasing still-valid exact evidence (ERR-219).",
    "A repair or retry path that re-runs a state transition performed earlier is a conditional write: it completes the transition only from the states still waiting for it, leaves every later lifecycle state untouched, reports kept-not-applied, and evaluates the precondition on the state read inside the owning store's single-writer lock (ERR-230)."
  ],
  "enforcement": "semantic"
}
-->

- **Use when**: returning config, reading disk state, resolving runtime/provider endpoints, lineage, or artifact source IDs; **also when caching per-workspace derived values (file paths, DB connections, service instances) at module scope**; **also when configuring any timeout/deadline on a layered request stack (runner budget → SDK request timeout → HTTP transport)**.
- **Failure mode**: output reports requested inputs instead of actual state, or fields from different sources are mixed into one lineage/config result; **OR a module-level cache (`let cachedX` / `let lastX`) stores a value derived from a function parameter (workspaceDir, stateDir) but is NOT keyed by that parameter — the first caller's value leaks to all subsequent callers, writing workspace B's output to workspace A's destination (ERR-092)**; **OR an "additive" envelope/annotation merged via `{...output, newKey}` reuses a field name the target output schema already declares, silently overwriting the legitimate field, OR a validator reconstructs its validated output field-by-field and omits a declared section — the transform's key set is never diffed against the target type (ERR-095); **OR two sequential read-modify-writes target one persisted record and the second is built from a pre-first-write snapshot — a lost update erasing the first write's keys (ERR-095 recurrence PR #1551: the second diagnosticJson write re-parsed the stale ctx.task snapshot and erased output_failure_details)****; **OR a configured deadline is NOT the tightest timer on the wire — an implicit library default below the configuration surface (undici headersTimeout/bodyTimeout 300s, undici connectTimeout 10s, OpenAI SDK 600s, runner 300s) aborts the request first, with an abort-family error message that makes it look like the configured authority fired early (ERR-118)**; **OR two collections are consumed as an INDEX PAIR (principle ids beside activation ids, keys beside values) while crossing a boundary on different terms — the newly added member is defensively copied and the pre-existing one stays aliased to live state, so a consumer that reorders what it was handed makes the next read pair element *i* of one array with element *j* of the other and persist state against the wrong identity. The dangerous direction is a mislink, not a missing link: an unlinked record is honest, a mislinked record is fabricated lineage (ERR-147)**; **OR an evidence record's UTC timestamp is written from the local wall clock and merely labeled `Z`, so the recorded instant is offset by the zone and can postdate the record's own expiry (ERR-173)**.
- **Must check**: returned state is read from the canonical source after writes; lineage and evidence fields come from the same source; config resolver output is consumed by callers; **before adding a convenience reader for a persistent state file that already has a strict reader, grep for existing parse sites of the same file — a second, weaker schema beside the strict one drifts silently and its corruption errors leak bare SyntaxError or a misleading reason code (PR #1413: dual ActiveRecord readers; also map every corrupt-JSON read of required state to a typed error with nextAction)**; **when one resolved value (e.g. a port base from an env var) must drive multiple derived windows, derive every window from the single resolved constant — a hardcoded sibling constant drifts the moment the env var shifts (PR #1413: autolaunch base vs verification window)**; **module-level caches for per-input-derived values use `Map<string, T>` keyed by `path.resolve(input)`, not single-valued `let` slots that only track "last seen" input**; **envelope/annotation key merges check `Object.hasOwn(output, key)` first and skip-on-collision when the target schema is not owned by the writer**; **when a timeout is configured at layer N, enumerate every timer below N on the actual wire path and assert the configured deadline is the tightest — distinguishing fingerprint: death at exactly an implicit default with an abort-family message (transport layer) vs death at exactly the configured value with an "after Nms" message (budget layer) (ERR-118)**; **when a diff introduces a SECOND array/index that is PAIRED with an existing one (anything resolved by `indexOf` / same-position lookup), audit every place the pair crosses a boundary for symmetric cloning — copy both together or neither, and extend the mutation test to mutate each member of the pair as handed out, asserting the consequence on the persisted record rather than only on the in-memory arrays (ERR-147)**; **when a diff writes any evidence timestamp, derive it from the actual UTC instant instead of relabeling the local wall clock, and assert `issuedAt < validFrom < validUntil` plus overlap between the advertised and enforced windows in the test that pins the record (ERR-173)**; **when a retry or repair path re-applies a lifecycle transition, make the write conditional on the state it repairs — a caller-side read-then-write leaves a window in which a later Owner decision is overwritten — and assert the moved-on state (activate → archive → retry) is kept and reported (ERR-230)**.
- **Representative ERRs**: ERR-004, ERR-008, ERR-034, archived-042, archived-049, archived-059, ERR-092, ERR-095, ERR-118, ERR-132, ERR-147, ERR-173, ERR-188, ERR-214, ERR-219, ERR-220, ERR-221, ERR-230.
- **Automation target**: mismatch tests where requested state differs from disk/canonical state; **static scan for `let cached` / `let last` at module scope where the cached value is derived from a function parameter — flag any that are single-valued instead of `Map`-keyed**; **1s-scale transport regression against a local slow-header server (capped Agent aborts at cap / production transport survives / outer AbortSignal still fires — `pi-ai-http-transport.test.ts`)**.

### EP-08 Security Boundary Placement

<!-- error-pattern-routing
{
  "id": "EP-08",
  "risk": "high",
  "pathSignals": [
    "security",
    "redact",
    "guard",
    "path",
    "shell"
  ],
  "diffSignals": [
    "redact",
    "execSync",
    "spawn(",
    "shell: true",
    "startsWith",
    "realpathSync",
    "statSync",
    "byteLength",
    "truncate",
    "MAX_",
    "length <= "
  ],
  "requiredEvidence": [
    "Enforcement operates on the raw/canonical input (post-transform output for bounds; canonical paths for containment).",
    "Log/telemetry fields never carry a third-party error message verbatim: a loader `reason` or `error.message` can embed absolute paths or config fragments, so the observable line records a CLOSED reason code plus a count instead (ERR-198).",
    "Shell args pass as argv, not interpolated strings; SQL binds values.",
    "Any spawn carrying shell:true proves every argument space-free (argv is joined unquoted); direct executables spawn with no shell option.",
    "Path containment canonicalizes BOTH sides before comparison.",
    "When content moves out of a bounded artifact, the bound keeps a numeric-bound assertion on what remains (not just warning emission).",
    "A command text that earns an exemption (recovery control, allowlist) is read with the grammar of the interpreter that will execute it, derived from measured behaviour of that interpreter, and the component that prints such a command is the implementation that accepts it; a round-trip test covers plain, spaced and forward-slash paths (ERR-223)."
  ],
  "enforcement": "semantic"
}
-->

- **Use when**: adding redaction, command blocking, path handling, shell execution, security validators, prompt budget guards, or file size caps; **also when a refactor relocates content out of an artifact that carries size/validation bounds**.
- **Failure mode**: a security control is placed at the wrong layer, matches the wrong scope, is bypassed by interpolation/substrings, **applies its bound to the wrong input (raw vs. escaped, metadata vs. actual content, raw param path vs. canonical `normalizedPath`)**, or has a TOCTOU window between check and use; **OR a refactor moves content out of a bounded artifact and the bound's logic is mechanically re-pointed at the relocated content — the limit stops enforcing while still emitting its warnings (ERR-123)**; **OR a peer-identity guard validates the peer's CLASS (protocol+hostname) but not its exact IDENTITY (port/origin) — any same-host service keeps the trusted bridge (ERR-128)**.
- **Must check**: enforcement input is not prematurely redacted; persistence output is redacted; shell arguments are passed as argv; SQL chooses between complete static prepared statements and binds values only; path checks use segment boundaries; **size/budget bounds are applied to the POST-transform output (escaped/encoded), not the pre-transform input**; **when a diff moves a field out of a serialized/persisted artifact, re-derive the artifact's size/validation rules against what remains and require a numeric-bound assertion (`bounded.length <= limit`), not just a warning-emission assertion (ERR-123)**; **file size caps via statSync are re-verified with `Buffer.byteLength` after readFileSync**; **new logs that include external session/user/channel identifiers apply the surrounding file's established truncation or redaction convention before emission**; **path-containment comparisons between two independently sourced paths (env-supplied root vs payload-supplied candidate) canonicalize BOTH sides first, and on Windows via `fs.realpathSync.native` — the JS `realpathSync` preserves 8.3 short-name segments (`C:\\Users\\ADMINI~1\\...`), so a short-form env root vs a long-form payload path fails containment on machines where `os.tmpdir()` (or a host-propagated env var) is short-named (caught by the Codex Slice A real smoke 2026-08-29, not by temp-dir unit tests)**; **origin/authority guards compare the sender against the ACTIVE server's full origin from the owning authority (supervisor/resolver state) and fail closed when there is no active peer — ask "what ELSE satisfies this predicate?" (other ports, sibling paths) and unit-test the different-port rejection (ERR-128)**; **a spawn that passes args as an argv array still loses per-argument safety under a `shell: true` option — the command line is joined WITHOUT quoting, so any argument containing a space (user home, plugin cache, PLUGIN_DATA, workspace) is split apart by cmd.exe; shell mode is allowed only for Windows shims whose every argument is pre-validated space-free, direct executables (`process.execPath`) spawn with no shell option, and at least one test exercises the REAL default runner with paths that contain spaces (ERR-194)**; **when code decides that a command text is "only X" for an exemption, the reader's grammar is the executing interpreter's (measured, not borrowed from another shell) and the printer of that command is the same module as its reader, with a round-trip test over plain, spaced and forward-slash paths (ERR-223)**.
- **Digest travels with the body it describes**: any payload carrying "X + digest of X" must hash the POST-transform body that is actually transmitted; a digest computed over the untruncated source makes every independent recomputation from the real request fail while the frozen-table comparison stays green (ERR-193).
- **Representative ERRs**: ERR-024, ERR-030, ERR-045, archived-051, ERR-055, archived-056, archived-058, ERR-080, ERR-081, ERR-093, ERR-103, ERR-123, ERR-128, ERR-165, ERR-193, ERR-194, **ERR-198**, **ERR-223**.
- **Automation target**: tests for composite sensitive keys, value-based redaction, raw enforcement input, sibling path false positives, escape-then-truncate ordering, and post-read byte re-verification.

### EP-09 Test Reality Gap

<!-- error-pattern-routing
{
  "id": "EP-09",
  "risk": "high",
  "pathSignals": [
    "tests/",
    "test/",
    "__tests__",
    "e2e",
    "fixtures",
    "owner-activation-decision-row.ts",
    "sqlite-activation-safety-store.ts",
    "rule-decision-selector.ts",
    "rule-activation-evaluability.ts",
    "rule-policy-active.ts",
    "ActivationsConsoleModel.ts",
    "ActivationPage.tsx"
  ],
  "diffSignals": [
    "toContain(",
    "expect(source)",
    "readFileSync",
    "not.toThrow",
    "toBeUndefined",
    "process.platform",
    "process.arch",
    "skip",
    "head -",
    "tail -",
    "grep -m",
    "rg -m",
    "zero consumers",
    "RETIRE",
    "tombstone",
    "census",
    "enforcement_json",
    "enforcement_missing",
    "continue_observing",
    "recoverToShadow",
    "latest decision",
    "sibling writer",
    "LIMIT ?",
    "reconciliation_cursor",
    "tick %"
  ],
  "requiredEvidence": [
    "A positive assertion uniquely identifies the intended execution path; indirect signals (undefined return, absence of error, zero count) are not the only proof.",
    "Regression tests for a fix include the negative control that fails against the pre-fix state.",
    "Tests exercise the production boundary (real parser/registration/route), not source-string scans.",
    "Every completeness claim in a deletion/cleanup/audit PR cites the FULL untruncated output of a re-runnable command; the owning lifecycle doc's state machine is followed as binding removal semantics; every DoD command was executed once with its real output in the PR (ERR-127).",
    "A test asserting a declared bound (cap/budget/limit) drives the input to the boundary — maximal every contributing field — and asserts the bound on the FINAL returned value; a fixture that cannot approach the bound is not a guard (ERR-134).",
    "A validation guard's enforced rule is pinned to its authority: every identifier in a hand-written field list is proven to EXIST by round-tripping it through the owning validator (dropping any one entry must make that validator reject), and every predicate whose message asserts a format/unit/bound ships a negative case that the weaker reading would accept (non-existent calendar date, non-ISO format, boundary equality) (ERR-146).",
    "A newly added fail-closed gate must not turn an existing downstream-path test green: the test positively asserts the intended predecessor stage(s) succeeded, and the pre-gate fixture remains a negative control (ERR-178).",
    "A paste-ready copy assertion parses the EMITTED string (not the source constant) through the real parser: any transform on the way to the user — whitespace collapse, length clamping, redaction — can invalidate the snippet while substring assertions stay green (ERR-180).",
    "A local build/test pass is evidence only for the physical artifact it RESOLVED: prove the resolution target of every workspace dependency (`fs.realpathSync('node_modules/@principles/<pkg>')`) lives inside the tree under test, and prove a freshly-built dependency (no pre-existing dist/) is what the pass consumed, before using \"it is green here\" to argue a CI failure is spurious (ERR-200).",
    "A timer-based test advances by the delay the scheduler actually announced, never by a magic constant chosen to cover a jittered/policy-derived backoff; the jitter source is pinned in a max-boundary regression case whose pre-fix state fails (ERR-203).",
    "A test for 'approve -> rule is enforced or observed' starts from the approval request and asserts on the rows the production path wrote; it never inserts activation_decisions or other approval state itself. Fixtures that pre-seed approval state are labelled shortcuts and are not evidence that the approval path works (ERR-228).",
    "A bounded recovery/backfill path carries an end-to-end convergence test on adversarial-but-real shapes (a gap in the middle of the sequence, an item the source recorded more than once, a session whose non-target rows exceed the window) asserting the completeness classifier reaches its terminal-good state and a second attempt is a no-op; a new producer writing a task kind an existing recovery path consumes gets a fixture of its own binding shape (ERR-229).",
    "Tightening any detection surface (an error-tolerance whitelist, stricter assertions, widened gate coverage) is a semantic change in what counts as a violation, not a pure improvement: before landing it, enumerate every legitimate refusal shape the exercised production code can throw by reading its throw sites, classify each as defect vs correct protection, and whitelist correct protections narrowly at the expecting call site with proof of non-mutation — never through a global tolerance (ERR-232).",
    "vitest/esbuild strips types without checking them, so property-shape errors (wrong field name, missing union narrowing) and assertions on nonexistent properties stay green locally and only tsc in CI catches them — vitest green is never evidence of type-level correctness: run the package's real typecheck before pushing test code, narrow union result types before asserting on them, and treat any assertion that would stay green if removed as decorative (ERR-234).",
    "Any quota, lease or budget deduction described as atomic, exclusive or a hard cap names its cross-process critical-section primitive in the same place, and its regression test starts MORE simultaneous contenders than the cap allows, from separate processes, then asserts both sides afterwards — exactly `cap` grants AND a ledger whose rows equal the grants; sequential calls or worker threads alone are not a guard, and the test must be proven red against the pre-fix module (ERR-235).",
    "Every writer of a decision-table row supplies every field the reader of the LATEST row requires, and fixing one writer sweeps every sibling writer of that table in the same change (static writer guard); the Owner-action regression starts from the real Console click and asserts the production gate decision afterwards, never seeding the field itself; a governed rule that stops running shows an Owner-visible reason and next action (ERR-237).",
    "A bounded scan that narrows what it reads pages after a DURABLE keyset position so the window moves across cycles and restarts — never a fixed LIMIT window with the filtering after it; an entry that cannot be worked never spends budget, the position lands after the last entry of the group just served, and a turn between queues or classes is a RECORDED turn, never a wall-clock tick (which aliases with the scheduler interval). Its regression drives the production entry over a frozen clock with more unworkable entries than one page, several generations of one entry, a restart and a budget matrix, asserting every continuously workable entry is SELECTED (not a processed count) within a bounded number of cycles, red against the pre-fix code (ERR-238)."
  ],
  "enforcement": "semantic"
}
-->

- **Use when**: changing tests, fixtures, baselines, smoke tests, database schemas, package installs, or UI route/action state; also when asserting indirect/non-unique signals (undefined return, timing metrics, absence of error, zero side-effect count).
- **Failure mode**: tests prove strings, helper behavior, or hand-written schemas instead of the real behavior users rely on; **OR the asserted signal is non-unique — a fail-soft / no-op / never-executed / cached-empty path also produces it, so the test passes on the unintended path without proving the claimed invariant (ERR-088)**; **OR a newly added conditional ships an alternate branch no production seam can reach — the new tests cover only the reachable side, codecov/patch fails on the dead alternate (ERR-099)**; **OR auth/splash/onboarding bootstrap renders a generic shell but overwrites the protected deep link the test and Owner actually requested (ERR-104)**; **OR implementation and tests are both written from a summarized spec interpretation, so they validate each other while both drift from the normative clauses — precedence orders and evidence requirements degrade to what the summary remembered (ERR-108)**; **OR an identity/route matcher extracted from legacy prefix code (`startsWith`) keeps the prefix form, so adjacent-but-different routes (`#/login` vs `#/login-help`) silently inherit the exemption and strand the user exactly where the fix promised not to (ERR-119)**; **OR a release-pipeline gate test drifts from the production contract it guards while its pipeline failures block nothing — a sync→async response-shape change left the train's upgrade gate asserting a field the endpoint no longer returns, and 4 consecutive train failures published nothing and alerted no one (ERR-138)**; **OR a hand-written validation guard enforces LESS than its own declared rule — a field list contains an identifier that does not exist (so the rule checks none of the fields it claims to protect and still reports a clean pass), a predicate named for a format/unit accepts values outside it (`Date.parse` is not a validity test: it accepts `2026-02-30` by silently rolling to Mar 2, and non-ISO forms like `March 1, 2026`), or a comment states an invariant the code beside it never executes (ERR-146)**; **OR an output contract publishes an extra classification tier/field filled with a literal copy of another field, so the shape looks complete while the capability is never computed and no assertion distinguishes the copy (ERR-174)**.
- **Must check**: fixtures match production schema; tests fail if expected output is absent; package tests are run when package code changes; UI tests verify route/action contracts, not just source substrings; generated media dimensions and formats are read from the final file metadata, not inferred from viewport or render settings; **when a production contract changes response shape (especially sync→async), rg the old field names across ALL test/pipeline surfaces that assert them — release-pipeline gate tests are part of the contract's blast radius and must be rewritten in the same change (acceptance → poll terminal → verify identity); a prior scenario's failure must abort later scenarios that mutate the shared environment (race guard), and pipeline failures must upload forensics artifacts (ERR-138)**; **for any test asserting an indirect signal (undefined return, timing, absence of error, zero count), enumerate all code paths that produce the same signal — if a fail-soft / no-op / never-executed path is among them, add a positive assertion (status field, probe rule with unique reason, side-effect with distinguishing payload) that uniquely identifies the intended path**; **for every new conditional in a diff, name the production seam that makes EACH side true — if none exists for one side, restructure branch-free (join/fold degrading to the legacy format) or add a test for that branch before pushing (ERR-099)**; **a regression test that proves a fix must ship with its NEGATIVE CONTROL — the same probe/assertion run against the pre-fix state must fail; without it the positive test can pass vacuously once the probe stops exercising the claimed mechanism (PRI-561 follow-up: the ERR_MODULE_NOT_FOUND negative control committed beside the host-runtime resolution probe caught two parser bugs in the delivery-parity contract test during its own development — bite-verify every contract test before trusting green)**; **for specs with numbered normative clauses, walk each ordering/forbidden-inference/evidence sentence against the final diff during self-review and name the test locking it — rewrite any test that only asserts the implementation's own output shape (ERR-108)**; **for every contract claim in a diff defined over an identity (owner/key/actor — renew/idempotent-retry/resume), run the DEFAULT identity path once in a test, not only explicit parameters — execute the documented quick-start command verbatim twice and require the documented non-conflicting behavior on the second run (ERR-116)**; **when extracting a legacy conditional into a named matcher/predicate, re-derive its semantics from the authoritative identity registry (registered routes, enum members, ID spaces) instead of carrying the form over — prefix/equality choice must be justified against near-miss identities, with a negative test proving a prefix-sharing but non-identical value does NOT match (ERR-119)**; **when a ReDoS/security flag is fixed by removing one cited trigger, enumerate the remaining backtracking contributors of the flag before declaring closure — prefer replacing the whole regex with a linear implementation when input is untrusted, prove equivalence with an old-vs-new battery, and treat "the alert closes post-merge" as acceptance evidence that must be re-checked during closeout (ERR-120)**; **for any test whose code under test reads `process.platform|arch|versions.*`, check the fixture data it feeds declares those keys hardcoded — derive them from `process.*`, and when the trap is fixed in one fixture, fix every sibling fixture feeding the same module in the same commit (ERR-121)**; **for any test that mutates a process-global singleton (`process.platform` / `process.env` / prototype patches), require save-original + `try/finally` restore — a mid-test assertion failure must not leak the mutated state into sibling tests (ERR-124)**. **for deletion/cleanup/audit PRs, every completeness claim ("zero consumers", "condition met", "only these files") must cite the FULL untruncated output of a re-runnable command, the owning lifecycle doc's state machine must be followed as binding semantics, and every DoD command must be executed once with its real output pasted into the PR (ERR-127)**. **for every guard added in a diff, name the authority each enumerated identifier comes from and add a SELF-CHECK on the guard's own list — round-trip it through the upstream validator and require that dropping any entry makes that validator reject; for every predicate whose name or message asserts a format/unit/bound, add the negative case the weaker reading would accept (non-existent calendar date, non-ISO format, boundary equality) and prove it fails against the pre-fix predicate; for every invariant stated in a comment, point at the executed line that enforces it — an unexecuted comment is a false contract (ERR-146)**. **for any timing floor derived from a timer budget, check which clock computes the timer's deadline and which clock measures the elapsed delta — when they differ (libuv's cached loop clock vs `Date.now()`), an exact `elapsed >= budget` bound is not an invariant and flakes under CI load; give the floor tolerance and carry the ownership proof in positive identifiers (abort owner / failure kind), never in the timing bound itself (ERR-154)**. **for any fixture that reconstructs an installed node_modules layout by walking dependency closures, the ancestor walk must also test the ROOT package slot (`rootNm/<dep>`) — a walk that terminates at `rootNm` without checking it can never find root-HOISTED deps, and the blind spot stays invisible until an upstream upgrade turns such a dep into an eager import on the tested path (then the spawned process dies with ERR_MODULE_NOT_FOUND and reads like a product regression); when the fix widens what resolves, re-check the closure depth bound against the new graph (ERR-164)**. **for every new output field/tier in a contract, add an assertion a sibling cannot satisfy (a differ-from-sibling case, or explicit absence) and name the criterion that separates it from the previous tier — a field filled with a copy of a sibling advertises a capability that is never computed (ERR-174)**. **after adding a fail-closed upstream validator, assert the intended predecessor stage(s) succeeded so an upstream rejection cannot satisfy a broad `failed|retried` assertion; the pre-gate fixture is the negative control (ERR-178)**. **a cross-package guard (test lives in package A, scans/constrains files under package B) must run in any PR that adds, removes or renames files in the guarded directory — run the owning suite locally, because a path-skipped CI job is not green evidence for a guard living outside your diff's packages (ERR-189: the PRI-212 plugin-core guard first ran on an unrelated version-bump PR after the violation had merged); when creating or moving such a guard, wire its CI trigger scope to include the guarded directory — trigger scope must be symmetric with scan scope; clear failures only through the guard's own rubric, never by widening the baseline or weakening the assertion**.
- **Representative ERRs**: ERR-025, ERR-040, ERR-073, ERR-077, ERR-088, ERR-094, ERR-099, ERR-104, ERR-108, ERR-115, ERR-116, ERR-117, ERR-119, ERR-120, ERR-121, ERR-122, ERR-125, ERR-127, ERR-129, ERR-134, ERR-135, ERR-138, ERR-146, ERR-154, ERR-160, ERR-161, ERR-164, ERR-172, ERR-174, ERR-178, ERR-180, ERR-189, ERR-200, ERR-203, ERR-217, ERR-228, ERR-229, ERR-235, ERR-237, ERR-238.
- **Must check (ERR-235)**: for any claim of atomicity, exclusivity or a hard cap, name the critical-section primitive and prove it with more simultaneous contenders than the cap allows, started from separate processes and released together; assert exactly `cap` grants and a ledger whose rows equal the grants (not worker threads alone, not sequential calls), and prove the test red against the pre-fix module.
- **Must check (ERR-203)**: read the announced delay from the observable scheduling event and advance fake timers by that exact value; pin the jitter source in a boundary case asserting delayMs > the old hard-coded advance still yields the next cycle; prove the case fails when the fixed advance is restored.
- **Must check (ERR-228)**: the approve-to-shadow path is covered by a test that starts from the approval request and asserts the digest-binding decision row, then that the gate evaluates the rule (`production-rulehost-gate-shadow-owner-approval.test.ts`, Console route and CLI tests); a test that inserts `activation_decisions` itself proves only the read path.
- **Must check (ERR-237)**: every writer of a decision-table row supplies every field the latest-row reader requires, and a fix to one writer sweeps its siblings (`activation-decision-writer-guard.test.ts`, `activation-decision-writer-enforcement.test.ts`); `continue_observing` inherits the latest non-null Owner enforcement or rejects with `enforcement_unavailable` and writes no row (`continue-observing-enforcement.contract.test.ts`, `.store.test.ts`); gate and evaluability share one selector (`rule-decision-selector.test.ts`, `continue-observing-enforcement.property.test.ts`); the real Console click sequence is asserted at the production gate (`continue-observing-enforcement.sequence.console.test.ts`, red on the unfixed code); a live rule that cannot be evaluated shows an Owner-visible notice (`activations-evaluability*.test.ts`, `activation-evaluability-notice.test.ts`, `activation-evaluability-page.test.ts`).
- **Must check (ERR-229)**: every bounded recovery/backfill path has a convergence property test on a mid-sequence gap, a repeated source item and a window-exceeding session, asserting the classifier's terminal-good state and a no-op second attempt (`pain-evidence-recovery.test.ts` convergence group plus the worker-cycle patrol test in `openclaw-worker.test.ts`, each red against the pre-fix implementation); when a new producer starts writing a task kind a recovery path consumes, add a fixture of the new producer's binding shape before shipping.
- **Must check (ERR-238)**: a bounded scan pages after a durable keyset position and narrows before selecting (`planWorkbuddyCatchUpCycle` in `governance-signal-admission.ts`, position in state.db `reconciliation_cursor`); a shared slot alternates by a recorded turn, never a clock tick; the production entry is driven over a frozen clock through 32+1 and 128+ unworkable keys, several generations of one session, a restart and the budget matrix, asserting every continuously workable entry is selected within a bounded number of cycles (`workbuddy-adapter/tests/ingestion/catch-up-wait-fairness.test.ts`, 14 of 15 cases red on the unfixed code).
- **Automation target**: production schema fixtures and real-path smoke tests; **static scan for assertions on `undefined` returns, timing-only assertions, and `not.toThrow()` without subsequent positive assertions — flag any that lack a companion assertion uniquely identifying the intended execution path**; **static scan for `expect(... >= ... || ... <= ...).toBe(true)` and similar `||`-joined range bounds in tests — these are tautologies when `low <= high` and must use `&&` (ERR-094)**; review checklist: for each new regression test in a diff, ask what specifically fails if the mechanism under test regresses — if the answer is "nothing else in the suite", require the pre-fix-state negative control in the same PR. **Root-cause claims about module interfaces must not rest on static text scans: rg/regex/`includes()` symbol searches are ALL blind to `export *` re-export chains — verify with a REAL Node import (scratch-process dynamic import) and first confirm WHICH physical copy Node actually resolves (nearest `node_modules` wins) before blaming the package. Multiple checks sharing one blind spot are not independent evidence (2026-09-04 PRI-665 misdiagnosis: three text-level checks converged on a nonexistent barrel defect while the real cause was stale physical dependency copies shadowing the canonical package).** **A package-suite result is only valid for the source state its resolved dependency artifacts were built from: rerun every downstream consumer suite after rebuilding any workspace dependency it resolves through dist/ — a pre-rebuild green is provisional, and merge gates that skip those suites cannot catch the stale run (ERR-161: PRI-995 codex-adapter suite passed against the pre-change host-runtime dist, failed after rebuild on an unmigrated fixture).** **A local green is only valid for the artifact it RESOLVED, which is not necessarily one from this tree: after adding a cross-package import, delete the dependency's `dist/` and confirm the build FAILS — a pass with no dist means the import resolved through a junction/stale copy pointing at another checkout, so the local run proves nothing about CI; then grep every `build --workspace=<pkg>` step in `.github/workflows/*.yml` and confirm the dependency is built before its dependent in EACH job, because per-job order (not the root `build` script's order) is what CI actually executes (ERR-200: PRI-2621 pd-mcp-server → host-runtime/pd-config shipped a TS2307 that three CI jobs caught and the developer checkout never could).**

### EP-10 Workflow and Branch Hygiene

<!-- error-pattern-routing
{
  "id": "EP-10",
  "risk": "medium",
  "pathSignals": [
    "scripts/dev",
    "scripts/check-repo-hygiene.js",
    ".github/workflows"
  ],
  "diffSignals": [
    "worktree",
    "cherry-pick",
    "rebase",
    "Remove-Item",
    "rm -rf",
    "git clean",
    "git worktree remove",
    "junction",
    "reparse point",
    "pre-existing",
    "stash",
    "checkRootScruffFiles"
  ],
  "requiredEvidence": [
    "Any 'pre-existing on main' CI-failure claim is reproduced on origin/main or proven unreachable from changed files.",
    "Registered worktree removal only: every path that removes a Git-registered worktree (per-target cleanup and the batch sweep) performs a COMPLETE reparse-point scan INSIDE one exclusive mutation-lock span before any path mutation; unreadable directories, unresolvable/non-lexical targets, and cycles whose direction cannot be proven fail closed. A self/ancestor cycle proven to resolve inside the same worktree is not UNKNOWN: both per-target cleanup and the batch sweep detach the link itself before the no-follow delete, without traversing or deleting its target separately. Every path-based unlink re-verifies the recorded dev/ino identity of its ancestor chain first: a parent swapped for a junction mid-deletion fails closed instead of redirecting the unlink outside the tree. The quarantine move is followed by a SECOND git status inside the quarantine — a writer that ignores the mutation lock can commit bytes between the pre-move check and the rename, so a single pre-move check is never proof the tree is quiet; any post-move change restores the worktree intact and refuses the deletion. Worktrees with initialized submodules (git refuses `worktree move` for them) are quarantined via a verified manual rename with re-anchored submodule admin pointers; the shared `<commonDir>/modules` area is never deleted. Deletion additionally requires a positive quiescence proof taken immediately before it — no process may hold a descriptor, working directory, root or mapping inside the quarantine (Linux /proc scan; Windows rename probe of the private quarantine parent; every other platform is refused) — and without that proof NOTHING is deleted (QUIESCENCE_UNPROVEN). The Git admin linkage is proven before anything moves and its original marker/pointer bytes kept; every rollback is git-free (never `git worktree move`), compensates each step, and reports the outcome read back from disk (RESTORE_COMPLETED / QUARANTINE_PRESERVED / RESTORE_FAILED with the tree's real location and a `git worktree repair` relink); the batch sweep skips its global prune while any relink is pending. Identity checks compare exact (bigint) dev/ino. The remaining limits (path-based identity-check-to-unlink window, point-in-time quiescence, uninspectable other-user processes on Linux, unsupported platforms) are an explicit Owner-accepted boundary recorded in ERR-098. The per-target `--detach-external-links` option snapshots each canonical external target (or the link's real probe target for non-lexical targets) before the first detach, deduplicates shared targets, and verifies each pre-existing target after success or failure; the batch sweep refuses external links instead of detaching them. The explicitly-acked `--residue` path is EXCLUDED from the registered-worktree lock/fingerprint protocol: it uses its own complete preflight plus no-follow unlink walk, with no mutation lock and no post-delete content fingerprint.",
    "PR diff scope matches the stated task; commit list inspected before cherry-pick.",
    "A review finding of the absence form ('X never deletes', 'no caller validates', 'the success path does not') is a hypothesis until the implementing layer itself has been read — inference from call sites is not proof: verify every finding against the implementation before writing the fix, since fixing correct code under the banner of a review is the worst outcome class, and publish the retraction when verification disproves a finding (ERR-233)."
  ],
  "enforcement": "semantic"
}
-->

- **Use when**: reviewing/fixing PRs, cherry-picking, recording errors, or working on stacked branches.
- **Failure mode**: comments are missed, stale main rolls back merged code, unrelated commits contaminate a PR, **or a PR body self-reports a CI failure as "pre-existing/unrelated/flaky" without verifying it against the base branch (ERR-078)** — the false classification then ships a real regression under a false exoneration; **or an agent session fabricates a commit identity inline (`git -c user.email=<guess>@users.noreply.github.com`), silently overriding the correct configured one, and every identity-blind gate lets the misattributed commits land on `main` (ERR-145)**; **or a diff-only dev security gate false-positives on every NEW line containing a subprocess API and machine-blocks legitimate test code, so a review-required regression test cannot be written at all (ERR-153)**. **or a workflow job `if` that depends on a needed job's FAILURE state omits any status-check function, so GitHub implicitly prepends `success()` and a failed dependency silently SKIPS the job — inverting a fail-open design while CI stays green on the happy path (ERR-170)**.
- **Must check**: fetch PR reviews/comments with retries; inspect source branch commit list before cherry-pick; compare diff scope against target branch; **for any "pre-existing on main" claim in a PR body, reproduce the failing test on `origin/main` (or prove the changed files can't reach the failing code) before accepting the claim — flag-flips that change `DEFAULT_FEATURE_FLAGS` defaults re-route execution paths in mocked tests**; **before ANY deletion-capable cleanup command (`Remove-Item -Recurse`, `rm -rf`, `git clean -fdx` — and `git worktree remove` too) on a directory that may contain junctions/symlinks, prove no link inside it points OUTSIDE it: `git worktree remove` is NOT junction-safe — on Windows it recursed through a MERGED, porcelain-clean worktree's gitignored fixture junctions and deleted the real global install on the FIRST non-forced removal, exit 0, stopping only when a junction-composed path exceeded MAX_PATH (ERR-098, OCC-20261106T025529Z-g9kvsgn43c). PD tools scan with `classifyReparsePoints()` / `detachExternalLinks()` in `scripts/dev/lib/residue-delete.mjs` and refuse with `EXTERNAL_LINKS_PRESENT`; an unresolvable link target counts as outside. Remove a registered worktree only through `npm run dev:worktree:cleanup` / `dev:workspace:cleanup` (never a bare `git worktree remove`): they detach EVERY link first — proven-internal ones and verified self/ancestor cycles automatically, external ones only with `--detach-external-links` — and still refuse external or unresolvable targets otherwise. PowerShell 7's recursive delete also follows junctions**; **before pushing commits authored by an agent session, read the effective identity (`git var GIT_AUTHOR_IDENT` / `GIT_COMMITTER_IDENT`, which reflect `-c` and env overrides) and require the Owner's verified email — display names are not identity sources, and GitHub noreply addresses are `<id>+<login>@users.noreply.github.com`, so a login-shaped guess maps to a foreign account (ERR-145)**; **a workspace-cleanliness guard must enumerate the working tree (`readdirSync` + tracked-set difference), not `git ls-files`/`diff --cached` — those see only tracked/index paths, so `.gitignore`d residue at the checkout root passes every gate forever ("ignored" = not committed, never not-present) (ERR-151)**; **before citing a byte-identity comparison (file sha vs git blob sha) as evidence about whether work landed — which is what gates an irreversible delete — obtain BOTH sides through git (`git hash-object --path`, `git diff`, `git log --find-object`): `.gitattributes` clean/smudge filters put a transformed representation in the object store (`filter=lfs` stores a 132-byte pointer; `text=auto` normalizes EOL), so a standalone `sha1sum` reports a guaranteed mismatch as "never committed" (ERR-155)**. **any workflow `if` consuming a `needs.*.result` failure state must carry an explicit status function and be wrapped in `${{ }}` — e.g. `${{ !cancelled() && (needs.x.result != 'success' || …) }}`: without a status function GitHub prepends implicit `success()` (dependency failure → job SKIPS, never runs), and a bare `!cancelled()` starts with YAML's tag indicator; pin the shape with a workflow-contract test parsing the YAML (ERR-170)**.
- **Representative ERRs**: ERR-012, ERR-032, ERR-052, ERR-078, ERR-145, ERR-151, ERR-153, ERR-155, ERR-159, ERR-162, ERR-170.
- **Dev-gate false positive (ERR-153)**: a diff-only static gate that flags every NEW line containing a subprocess API (`spawnSync` / `require` of a variable) as command injection — regardless of argv-array/no-shell form and while identical committed lines pass — machine-blocks all legitimate subprocess tests. Never evade by splitting strings or writing source through scripts; verify the behavior through real production-path execution instead, deliver the exact test code via the PR body or a handoff file, and report the tool defect to the Owner. A policy allowlist may belong to a different scan phase (`threatModel.exclusions` is audit-scan scope, not the diff gate) — verify against the gate's own profile before assuming an approved exemption applies.
- **Automation target**: PR pre-review checklist and `git log main..source-branch` before cherry-pick; reviewer check that reproduces each "pre-existing" failure claim against the merge-base; `npm run check:repo-hygiene` (`all` mode) root-scruff rule — fails on any untracked real file at the checkout root.

### EP-11 i18n and Accessibility String Consistency

<!-- error-pattern-routing
{
  "id": "EP-11",
  "risk": "medium",
  "pathSignals": [
    "i18n",
    "locales",
    "ui/"
  ],
  "diffSignals": [
    "aria-label",
    "placeholder=\"",
    "title=\"",
    "useTranslation",
    "t('",
    ".slice(0,",
    ".substring(0,",
    "truncateByCodePoints"
  ],
  "requiredEvidence": [
    "Every new user-facing string in an i18n-enabled component routes through t() with a key present in all locale files.",
    "Owner-visible text is shortened by code points (Array.from / truncateByCodePoints), never by UTF-16 units — a split surrogate pair renders as U+FFFD."
  ],
  "enforcement": "mixed"
}
-->

- **Use when**: adding any user-facing string (visible text, `aria-label`, `title`, `placeholder`, `alt`) in a component that already uses an i18n translation function (`t()`, `useTranslation`, `i18next`); also when shortening a user-visible string for display (preview, truncation, `…` suffix).
- **Failure mode**: new strings are hardcoded in the source language (usually English) while the rest of the component routes text through `t()`, causing screen readers, tooltips, and visible text to read in a different language than the active UI locale; **or Owner-visible text is truncated with `slice` / `substring` / `substr`, which count UTF-16 code units — cutting a supplementary character (emoji, CJK Ext-B) leaves a lone surrogate that renders as U+FFFD, so the Owner reads a damaged version of the very rule they are approving (ERR-175)**.
- **Must check**: every new string attribute in an i18n-enabled component uses `t()` with a translation key; corresponding keys are added to all locale files (`en.json`, `zh-CN.json`, etc.); interpolation parameters (e.g. `{{count}}`) are passed through `t()` options; **for any display-length limit on text, layout the value with `truncateByCodePoints(text, max)` — do not slice a string by units, and do not treat "the literal has no U+FFFD today" as protection (the corruption is produced at runtime from whatever the user typed or the model returned)**.
- **Representative ERRs**: ERR-075, ERR-175.
- **Automation target**: grep for `aria-label={`, `aria-label="`, `title="`, `placeholder="` in `.tsx` files that import `useTranslation`/`t()`; any match not using `t(...)` is a finding. `check:runtime-contract` enforces ERR-175 on added/modified lines under `packages/pd-console/src/ui/**` (`.ts`/`.tsx`): `substring(0,` / `substr(0,` unconditionally, `slice(0,` when the receiver's trailing camelCase segment names text (array slicing such as `items.slice(0, 10)` stays clean).

### EP-12 Host Environment Contract

<!-- error-pattern-routing
{
  "id": "EP-12",
  "risk": "medium",
  "pathSignals": [
    "create-principles-disciple",
    "openclaw-plugin",
    "extensions/",
    "plugin-skills"
  ],
  "diffSignals": [
    "plugins.allow",
    "skills",
    "manifest",
    "extensions/",
    "hooks",
    "commands",
    "install.mjs",
    "sync-plugin.mjs",
    "child_process",
    "execFile",
    "detached",
    "windowsHide"
  ],
  "requiredEvidence": [
    "Every write into host-managed paths/keys cites the host rule that interprets it (discovery scan, publication uniqueness, allowlist gate).",
    "PD-owned data lives outside discovery roots; shared host collections stay append-only.",
    "A sandboxed host install proves the injected home actually decides the written directory: every env override that outranks it (WORKBUDDY_CONFIG_DIR, CODEX_HOME, HOME-derived roots) points at the sandbox, and the real host config's sha256 is asserted unchanged (ERR-208).",
    "Every child process started by code that may run without a console (a detached child, a GUI parent, or a long-lived server they launch) is started with windowsHide: true; the package's child-process-windows-hide guard is green, and a package that newly starts child processes is added to the guard's coverage. Running it by hand in a terminal proves nothing — that path never shows the window (ERR-210)."
  ],
  "enforcement": "semantic"
}
-->

- **Use when**: placing files under host-managed directories (`~/.openclaw/extensions`, `~/.openclaw/plugin-skills`, workspace `skills/`), writing host config keys (`openclaw.json` `plugins.*`, `skills.*`), or declaring manifest arrays OpenClaw consumes (`skills`, `commands`, hooks) — in pd-console, create-principles-disciple, or openclaw-plugin packaging. Also when a change starts a child process from code that runs detached, from a GUI process, or from a long-lived server.
- **Failure mode**: PD treats its writes as inert data, but the host actively interprets them: backup dirs inside extensions/ are re-discovered as duplicate plugins; same-named skill roots across languages silently collapse to the first; a created `plugins.allow` silently disables every discovered plugin not on it; **a dev convenience pipeline writes through into the canonical installation — EPERM cleanup falls back to in-place overwrite (mixed trees), junction entries are realpath-resolved and their REAL targets rewritten inside `~/.pd/runtime`, and rerunning the npm installer reinstalls its bundled productVersion over what the signed update chain delivered (ERR-137: machine rolled 2.1.0 → 1.74.1 three times, gen21/22/23)**. **On Windows, a process started detached (or a GUI process) has no console, so every console program it starts without `windowsHide: true` opens a visible terminal window — an update opened a trail of them, and the auto-launched Console server's window stayed open (ERR-210).**
- **Must check**: cite the host rule that interprets the path/key (discovery scan + ignore-name conventions, publication-by-name uniqueness, allowlist hard gate that `entries.enabled` does NOT bypass) in the PR description; place PD-owned data outside discovery roots (`pd-backups`); shared host collections are append-only; manifest declares exactly one skills root with unique skill names; **only the official installer and the signed update chain may write `~/.pd` / `~/.openclaw` installation surfaces — dev verification runs from a worktree, never installs into the real home; an install/replace pipeline must ABORT when cleanup fails (no in-place-overwrite fallback) and must never follow junctions across its sanctioned root; a write-boundary guard runs before the first side effect and no flag bypasses it (ERR-137)**; **a child process started from code that may have no console carries `windowsHide: true` — enforced by the package's `child-process-windows-hide` guard, never by a hand run in a terminal (ERR-210)**.
- **Representative ERRs**: ERR-097, ERR-137, ERR-208, ERR-210.
- **Automation target**: manifest invariant test (single skills root, no cross-root name collisions); repo grep for writes creating directories under `extensions/` outside install/update flows; deactivation contract test spawning the legacy installers over the full flag matrix with a redirected HOME sentinel asserting zero writes (PRI-868); `child-process-windows-hide.test.ts` — a fail-closed AST scan (`scripts/lib/child-process-window-scan.mjs`) in the installer, CLI, plugin, Console server and Companion suites (ERR-210).

### EP-13 Theme Token Consistency

<!-- error-pattern-routing
{
  "id": "EP-13",
  "risk": "low",
  "pathSignals": [
    "pd-console/src/ui",
    "pd-companion/src/ui",
    "globals.css",
    "src/renderer",
    "components/"
  ],
  "diffSignals": [
    "#[0-9a-fA-F]",
    "rgb(",
    "style={{",
    "data-theme"
  ],
  "requiredEvidence": [
    "New visual styling uses theme tokens/CSS variables instead of raw hex/rgb literals that encode one theme's values."
  ],
  "enforcement": "advisory"
}
-->

- **Use when**: adding or changing visual styling (colors, shadows, radii) in packages with themed surfaces — pd-console (`[data-theme="dark"]` in `globals.css`) and Companion.
- **Failure mode**: raw hex/rgb literals encode one theme's values; when the theme flips, elements render with wrong or low-contrast styling (e.g., light-mode navy timeline dots nearly invisible in dark mode), and inline styles escape Tailwind's class pipeline entirely.
- **Must check**: new styles use token utilities (`bg-gov`, `text-danger`) or CSS variables; grep the diff for `#[0-9a-fA-F]{3,8}` / `rgb(` inside `.tsx` style props of themed packages; verify built CSS contains any newly referenced utility classes.
- **Representative ERRs**: ERR-105.
- **Automation target**: static scan for hex/rgb literals in style props under themed package UI directories.

## Maintenance Rules

- Every ERR in a pattern card must exist as a pattern record in `docs/process/error-management/records/` (validated by `npm run check:error-handbook`).
- Every active pattern record must be mapped to at least one pattern card. If an error is genuinely novel, add a new EP card before recording the ERR.
- Prefer updating a pattern card or recording an occurrence (`npm run error:record add-occurrence`) over adding a new top-level error class for the same root cause.
- Run `npm run check:error-handbook` after editing this file or any record.

## Routing Metadata

Each pattern card carries an `error-pattern-routing` HTML-comment JSON block. This metadata lives in this file (the pattern semantic SSoT) — there is no separate patterns database. `npm run error:context` consumes it deterministically to surface relevant patterns before/during a task; it supplements agent judgment and never replaces reading this index. Schema: `id`, `risk` (high|medium|low), `pathSignals[]`, `diffSignals[]`, `requiredEvidence[]`, `enforcement` (blocking|advisory|semantic|mixed). `npm run check:error-handbook` validates the block's syntax, enum values, and heading/ID consistency.

### EP-14 Release Artifact Content Boundary

<!-- error-pattern-routing
{
  "id": "EP-14",
  "risk": "high",
  "pathSignals": [
    "package.json",
    "tsconfig",
    "scripts/build",
    "bundle-plugin",
    "create-principles-disciple",
    "electron-builder",
    "changeset",
    "plugins/principles-disciple/",
    ".codex-plugin",
    ".github/actions/finalize-npm-release"
  ],
  "diffSignals": [
    "cpSync",
    "files",
    "outDir",
    "include",
    "exclude",
    "__tests__",
    ".test.",
    "clawhub package publish",
    "npm pack"
  ],
  "requiredEvidence": [
    "Compiled/published/installed output (dist, npm tarball, installer payload) is asserted free of non-production content (compiled tests, snapshots, fixtures, stale orphan outputs) by a mechanized check that fails the build - not by inspection or audit.",
    "When the production build excludes tests from compilation, test-file typechecking is carried by an explicit gate (e.g. tsc --noEmit wired into verify:merge) so gate strength does not silently drop.",
    "Production-owned modules whose names resemble test assets (e.g. golden-dogfood-fixtures.ts imported by a production barrel) are explicitly distinguished from test artifacts in the assertion patterns.",
    "A NEW workspace dependency is added to the bundler's staged-manifest rewrite list in the same change, so the self-contained build resolves it as `file:../<sibling>` instead of a registry range that may be absent or divergent (ERR-196).",
    "A marketplace or secondary-channel publish consumes the immutable artifact the canonical channel published (`npm pack <name>@<version>`), never a working-tree source directory whose build output is gitignored; the declared runtime entries are asserted inside that artifact before upload, and a non-blocking failure states which channels did and did not update (ERR-201).",
    "Any diff under plugins/principles-disciple/ (skill docs and scripts included) strictly increments .codex-plugin/plugin.json version; verify with sync-codex-runtime-pins.mjs --check-base <base-sha> before pushing (ERR-202).",
    "A cross-package runtime contract change (removed/renamed CLI flags, command output fields, spawn args, inter-process protocol) enumerates every production consumer AND its independent release channel; the consumer's compatible version must already be published, or the PR carries the consumer release-prep / references an explicit follow-up ticket; consumer compatibility is verified against installed artifact combinations, never repo main (ERR-207)."
  ],
  "enforcement": "mixed"
}
-->

- **Use when**: changing what gets compiled, published, bundled or installed — tsconfig build configs, package `files` whitelists, bundler/installer copy logic (bundle-plugin.mjs, electron-builder), packaging scripts, release trains.
- **Failure mode**: build scope defined by directory shape (`include: ["src/**/*"]`) instead of production semantics compiles colocated tests into dist; nothing asserts artifact content, so pollution ships silently through npm packages and the installer into user runtimes and compounds on every release (measured 2026-09: core npm tarball 57.1% test bytes, live `~/.pd/runtime` carried 1576 compiled test files; uncleaned tsc output also accumulated 73 orphan files whose source had been deleted, so dist no longer mirrored src); **or production package changes omit a changeset declaration, so release intent is incomplete and the merge gate rejects the PR (ERR-171)**.
- **Must check**: production build either excludes tests at compile time or the published surface filters them; build is clean-then-compile so dist is a pure function of current src; a fail-loud content assertion runs at the build/packaging boundary; excluding tests from build does not drop their typechecking (explicit typecheck gate); assertion patterns do not false-positive on production-owned fixture modules imported by barrels; **run the release intent guard and ensure every changed publishable package is represented in the changeset (ERR-171)**.
- **Representative ERRs**: ERR-149, ERR-171, **ERR-196**, **ERR-201**, **ERR-202**, **ERR-207**.
- **Must check (ERR-196)**: adding a cross-package workspace dependency is not done until the bundler's staged-manifest rewrite list contains it; grep the new dependency name across the bundle script and confirm every staged `package.json` that declares it was rewritten to `file:../<sibling>` before `npm ci` runs.
- **Must check (ERR-201)**: a channel sync (ClawHub/marketplace) publishes the tarball fetched by `npm pack <name>@<version>`, asserts `dist/bundle.js` (and every manifest-declared entry) exists in it, and never falls back to `clawhub package publish <source-dir>`; a degraded sync's summary names npm/tag/release as succeeded and the marketplace as NOT updated, with a recovery command that uses the same tarball and the CLI-required provenance flags.
- **Must check (ERR-202)**: any diff under plugins/principles-disciple/ carries a strict plugin.json version increase; run node scripts/release/sync-codex-runtime-pins.mjs --check-base <base-sha> locally and expect {"ok":true,"payloadChanged":true}; never hand-edit runtime-version.json in a normal PR, and keep the Version Packages PR open until last.
- **Must check (ERR-207)**: when removing/renaming a CLI flag or changing a command output contract that another RELEASED package consumes (e.g. pd-cli `console open` ↔ pd-companion), prefer additive compatibility (accept the old flag as no-op with deprecation marking) until every consumer channel has shipped a compatible build; if a pure removal is unavoidable, the same PR must carry the consumer release-prep or a referenced follow-up ticket — repo-main consumer sync is NOT release coordination (the auto-update chain ships runtime first; installed consumers break until their own release lands).
- **Automation target**: per-package build-time dist hygiene assertion (`scripts/build/check-dist-hygiene.mjs`, shipped with PR #1841 for principles-core/pd-cli/pd-console); repo-level scan of all workspace dists plus installer payload zero-test assertion (RAH-3, pending).
