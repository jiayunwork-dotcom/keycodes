# Source-map security regression

This directory contains the end-to-end regression for the Keycodes
source-map hardening:

- `source-map-security.js` — runs the full scenario matrix against the real
  repository pages using the existing `yarn build` / `yarn start` entry
  points (no new application entry point):
  1. root path build without Sentry upload settings (dry-run, no network);
  2. root path build uploading to a local Sentry-compatible receiver;
  3. `/lab/keys` prefix build without upload settings;
  4. `/lab/keys` prefix build uploading to the local receiver.

  For every phase it asserts that `.next/static` has no `.map` files and the
  shipped JS/CSS contain no `sourceMappingURL` / map-address references, that
  `/` and `/table` (and their prefixed counterparts) plus every referenced
  script, style and font are served, that guessed `.map` URLs 404, that
  `/api/healthcheck` answers, and that the server map for
  `pages/api/healthcheck.ts` still resolves a generated position to the exact
  repository file/line/column.

  For the upload phases it verifies with the maps captured by the receiver
  that the home and `/table` page chunks and their shared chunks resolve the
  **actually delivered script URLs** (including the `/lab/keys` prefix) back
  to repository sources and positions, and that no server-only artifact
  (`.next/server`, middleware, `healthcheck`) is uploaded.

  Run it from the repository root:

  ```bash
  node test/regression/source-map-security.js
  # or a subset of phases:
  PHASES=root-clean,prefix-upload node test/regression/source-map-security.js
  ```

  The script starts its own loopback Sentry receiver
  (`lib/local-sentry-receiver.js`, implementing the legacy release-files
  multipart protocol used by `sentry-cli` 1.x) and ephemeral `next start`
  servers, and exits non-zero if any check fails.

The fast, Jest-based unit tests for the shared configuration/cleanup logic
live in `../config/source-maps.test.ts` and run with the standard command:

```bash
yarn test:unit:ci --reporters=default
```
