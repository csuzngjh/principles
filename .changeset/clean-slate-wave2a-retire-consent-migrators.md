---
"@principles/host-runtime": patch
---

Clean-Slate Wave 2A: retire historical online consent-file migrators in `@principles/host-runtime`:

- Remove v2→v3 automatic migration of `.pd/codex-ingestion-consent.json` from `conversation-ingestion/consent.ts` (`readConversationIngestionConsent`, `recordConversationIngestionConsent`, and `grantConsentIfAbsent` now read/write only the canonical v3 `.state/conversation-ingestion-consent.json` ledger).
- Remove v1→v2 legacy reader/migrator (`migrateLegacyControlState`, `PRODUCT_TELEMETRY_LEGACY_CONTROL_SCHEMA_VERSION`, `LEGACY_V1_ALLOWED_KEYS`, `migrateLegacyConsentFile`, `diskSchemaVersion`) from `product-telemetry/consent-store.ts` (any non-v2 `schemaVersion` now fails loud on read and is refused on write).
