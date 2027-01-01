# S5a delivery note — finite idle audit execution and honest results

Implements S5a of SPEC-PD-STABILITY-AND-SIMPLIFICATION-001 v0.2, approved source SHA-256 37956d3381d67f7041b345e57b148653c97f00ef77109f5ebfc77c0cf51cc8a3. S5b is intentionally not implemented: a missing handle, local cancellation or elapsed time cannot prove that a provider stopped.

## Baseline evidence

The prior program with a fake HTTP transport and real SQLite, using the same production auditor and model adapter, reproduced:
- unreadable injection log and unreadable Intent: zero provider transport attempts, one daily budget charge each; Intent read error was falsely labeled hash changed;
- HTTP 404: one actual transport attempt labeled generic llm_failed;
- two concurrent cycles: two calls and two reservations for a single observation with one eventual verdict;
- a 200ms outer deadline while the inner adapter still had a 5s profile allowance; the actual wire was still unresolved after the cycle wrote timeout;
- 201st idle eligible session hidden by the 200 latest already-terminal observations, even on subsequent cycles;
- historical 15 generic failures, six timeouts, 11 no-finding labels: 32 recorded outcomes are not 32 valid judgments or measured model calls.

## Contract

The existing trajectory SQLite outcome identity remains host + root session + latest observation ID. The same short transaction obtains its one execution claim and one daily quota reservation. Local preparation is checked first, including active principles, source visibility, log and Intent reads, with no charge for failures proven to precede adapter start. A deterministic local inconclusive result can close the same observation without a model charge. A reservation that survives a crash is in-flight/unconfirmed, not a success or retry authorization. No new lock table, queue, quota expansion or independent timer.

Record finite stages and metadata-only counts in the existing outcome row. Prior prototype rows remain untouched, with nullable metadata explicitly unknown. The observer wraps the original pi-ai transport where supported, including SDK retries and the existing configured provider failover, not a separate transport/failover strategy or claim that the server received a request. Requests through SDK-only transports remain unknown. Cancellation is a local best-effort request only. Run status when terminal is observed before output fetch; ambiguous poll, pending start, timeout, process death and uncertain commit never produce a replay of the identical observation. Late data cannot replace the authoritative reservation/result.

The current grant generation is bound before reading preloaded evidence, checked before dispatch and in the short publication transaction. The latest source key and the actual owning rollout are rechecked at reservation, start and publication. A later observation can be selected independently but cannot lend its evidence or identity to the earlier observation. No raw prompts, secrets or host transcript are logged. Existing judgment and Inbox transaction semantics continue; no source verdict or Inbox is published on authorization loss or unresolved execution.

Filter current authorized, idle, unprocessed observation keys before the bounded priority-scoring window. SQLite reads only activity-associated sources, using deterministic time/host/session ordering. Existing urgent ranking is preserved and a prior elevated selection gives the next eligible selection oldest-first, using the actual recorded priority. This avoids a new cursor/ledger and keeps an ordinary session from permanent starvation by continuous new elevated arrivals. The quota is never used as a surrogate fairness cursor.

The shared summary distinguishes recorded historical outcomes, evidence-backed effective judgments, confirmed last effective judgment time, actual budget reservations, observable adapter starts and transport attempts, unknown counts, unresolved completion, and finite failure classifications. The real `pd health --json` route is the single read authority already consumed by the ingestion Console. Old CLI output without this metadata is unavailable rather than zero. Legacy verdicts are historical judgments; they are not proof of an independent model call or current S3 Intent source provenance.

## Validation

`packages/host-runtime/tests/idle-audit-stability.test.ts` covers the actual adapter + SQLite transport boundary, actual fallback and SDK retry counts, no retry ladder, two independent processes including termination/restart, write-lock contention, source replacement and revocation/regrant, deadline/late poll/unknown handle, 201 candidates, stable same timestamp and sustained urgent selection, historical counts. It uses only synthetic material and offline transports. Run the existing idle audit, auditor, Intent, effectiveness and host adapter suites as regressions. Verify real CLI command output and actual Console worker subprocess contract, validator and rendered page. No live host data, provider billing, older-result replay, or publication occurs in tests.
