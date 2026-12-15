---
"create-principles-disciple": patch
---

Sync the console release-lock for the @radix-ui/react-dialog 1.3.4 bump (PR #3061): the dependabot bump updated the root lockfile and the pd-console manifest, but the per-component release-lock still resolved react-dialog 1.3.3 and was missing its transitive deps (@radix-ui/react-compose-refs, @radix-ui/react-context, @radix-ui/react-dismissable-layer, @radix-ui/react-focus-guards), so the packaged-install smoke `npm ci` failed. Regenerated the console lock from the payload-shaped manifest; the change is confined to the radix-ui subtree plus the autoprefixer spec-sync.