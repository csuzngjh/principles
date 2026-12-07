---
'@principles/core': patch
---

Fix fractional LLM timeout crashing requests before any network I/O. The split-diagnostician parent budget uses a float monotonic clock; when the remaining budget won the min() clamp against the stage timeout, a fractional timeoutMs reached the OpenAI SDK, whose integer validation throws synchronously ("timeout must be an integer") — and the failure was text-misclassified as a provider timeout, burning all retry attempts in milliseconds. Floor the remaining budget at the producer root and floor the resolved timeout at the adapter boundary (the last PD-controlled point before the SDK). Regression test proves a fractional StartRunInput timeout still reaches the wire.
