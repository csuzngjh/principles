---
"@principles/core": patch
---

Clean-Slate Wave 2C: retire `OUTPUT_SCHEMA_REF_ALIASES` versioned `outputSchemaRef` compatibility aliases (removing `output-schema-registry.ts` from `namingPolicy.exemptFiles`) and retire the graduated `artificer_output_retry` feature flag so `ArtificerRunner` unconditionally retries `output_invalid` via the base retry policy.
