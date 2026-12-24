# file-storage-gcs

The Google Cloud Storage implementation of `@antelopejs/interface-file-storage`, published as `@antelopejs/file-storage-gcs`.

## Layout

- `src/index.ts` holds the module config types and lifecycle (`construct`, `destroy`, `getStorage`); `src/lifecycle.ts` applies the optional staging expiry rule.
- `src/http.ts` sends requests over reused connections, with the deadline, the retries and the stall check. Every request it sends must be safe to repeat.
- `src/credentials.ts` provides access tokens and URL signatures, from a service account key or from the application default credentials. `src/signed-url.ts` is the V4 signing process.
- `src/client.ts` holds every Cloud Storage call. `src/json.ts` reads the answers.
- `src/implementations/file-storage/` implements the interface. `ImplementInterface` picks its `internal` namespace by convention, so `knip.config.ts` lists it as an entry.
- `UPLOADS.md` documents the create-only upload, promotion and visibility contract, and `TESTING.md` the stand-in, the run on a real account and the benchmark. Update them with any behaviour change there.

## Versioning

- Every 0.x `@antelopejs/*` and 1.x range uses `~`, because a new minor can add required handlers. The `dependency:ranges` step of `pnpm run checks` rejects any other range.
- When a dependency range changes, update the compatibility table in `README.md` too.
- A release that needs action from users gets an `### Upgrade notes` section in `CHANGELOG.md`, above the generated entries.

## Tests

- No test needs a service. `src/test/gcs/` is a local stand-in for Cloud Storage, the OAuth, IAM and metadata endpoints. Each behaviour it models links the page of Google's documentation it follows: add the link with the behaviour, and never model what the documentation does not say.
- `pnpm test` builds, runs the shared conformance suite of `@antelopejs/interface-file-storage` with `ajs module test`, then the module's own `src/test/*.spec.ts` with `node --test`. `ajs` loads every spec under `src/test/conformance/`, so keep the module's own out of it. Run one file with `pnpm run build && node --test dist/test/<name>.spec.js`.
- A create-only write relies on `x-goog-if-generation-match: 0` or `ifGenerationMatch=0`. Never use `If-None-Match` for a write: Google documents it for reads only.

<!-- antelopejs-guardrails:start -->
<!-- Managed by @antelopejs/tooling-configs. `antelopejs-sync` rewrites everything between these markers; write repository-specific guidance outside them. -->

## Guardrails

CI runs `pnpm run checks` in full on every pull request and reports what failed. The commit hook formats and lints the staged files. Locally, check only what you touched, one test file and not the suite, as the [`verify-changes`](.agents/skills/verify-changes/SKILL.md) skill says.

### Comments

Say it in code: a constraint in a type, a lint rule or a test, a public item's contract in TSDoc. Other comments are lint directives naming their rules, `@ts-expect-error <reason>`, `SAFETY: <reason>` above a type assertion, and license or tool directives. A reason states what the code does now.

### Tests

Each test names the wrong implementation it fails on, or is deleted. Drive behaviour through the public interface. An invariant over many files is a lint rule.

### Review

No tool checks these:

- A type guard checks the nested elements and values it claims.
- A no-upward import rule rejects same-tier peers; probe it with an import.
- A finding only an evasion or a patched internal can trigger goes under Attention and never blocks.

### Suppressions

`guardrails.suppressions.json` caps lint directives, `@ts-expect-error`, `SAFETY:` comments and rules a lint config turns off. Over a cap, fix the code or remove another suppression of that kind; only the operator raises a number. After removing suppressions, run `pnpm run suppressions:update` and commit the file.

### Budgets

`guardrails.budgets.json` holds performance budgets, every number a ceiling the tests read. Bring a measurement back under its budget; a pull request that raises one fails `checks` unless a commit message or the pull request body has a `Budget-Raise: <reason>` line.

<!-- antelopejs-guardrails:end -->
