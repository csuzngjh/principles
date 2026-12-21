---
---

Release-intent declaration: no release needed. This PR reconciles the committed release locks for the vite 8.4.4 dev-toolchain bump. Vite is a devDependency in every workspace; the release payload installs run `npm ci --omit=dev`, so no shipped artifact byte changes. The reconciliation exists only to keep staging lock/spec consistency validation green.