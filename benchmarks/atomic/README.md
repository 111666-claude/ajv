# Atomic Pattern Registry

Transactional batch registry for Ajv regex (`pattern`) schemas.

The problem this solves: updating hundreds/thousands of regex schemas through
the stock `addSchema`/`removeSchema` API is a sequence of individually
published writes. A bad pattern in a late entry leaves the earlier new rules
live, the previous validators are already gone, and cancelling an in-flight
push cannot restore the old registry.

`AtomicPatternRegistry` compiles the **entire** batch against staging overlay
maps and publishes with a single synchronous map swap only after every entry
has been meta-validated and fully compiled (invalid regex sources throw during
code generation). Any failure — bad pattern, invalid schema, broken/cyclic
reference, or `AbortSignal` cancellation — discards the overlays and leaves
the previously published registry and every old validator function exactly as
they were.

## Usage

```js
const {AtomicPatternRegistry} = require("ajv")
// or: const {AtomicPatternRegistry} = require("ajv/dist/registry/atomic")

const registry = AtomicPatternRegistry.create({strict: false}) // full draft-7 Ajv

// Atomic batch: all entries compile before any of them becomes visible.
const result = registry.updateSync([
  {id: "email-pattern", schema: {type: "string", pattern: "^[\\w.-]+@[\\w.-]+\\.[a-z]{2,}$"}},
  {id: "zip-pattern",   schema: {type: "string", pattern: "^[0-9]{5}(-[0-9]{4})?$"}},
])

registry.validate("email-pattern", "a@b.co") // true
registry.get("zip-pattern") // compiled ValidateFunction (with .errors)

// Async, cancellation-aware form (yields between chunks):
const controller = new AbortController()
const promise = registry.batchUpdate(entries, {signal: controller.signal, chunkSize: 64})
controller.abort() // -> rejects with AtomicCanceledError; registry unchanged

// Restart-safe snapshot (plain JSON):
const snapshot = registry.snapshot()
require("fs").writeFileSync("registry.json", JSON.stringify(snapshot))
const restarted = AtomicPatternRegistry.restoreSync(JSON.parse(require("fs").readFileSync("registry.json", "utf8")))

// Node-only atomic file persistence (temp file + rename):
const {saveSnapshotSync, loadSnapshotFileSync} = require("ajv/dist/registry/persistence")
saveSnapshotSync("registry.json", registry.snapshot())
const afterRestart = AtomicPatternRegistry.restoreSync(loadSnapshotFileSync("registry.json"))
```

You can also wrap an existing Ajv / Ajv2019 / Ajv2020 instance:

```js
const registry = AtomicPatternRegistry.forAjv(new Ajv2020({strict: false}))
```

## API

| Member | Description |
| --- | --- |
| `new AtomicPatternRegistry(ajvOrOptions?)` | Wrap an existing Ajv-compatible instance or construct one from Ajv options (full draft-7 engine). |
| `AtomicPatternRegistry.create(options?)` | Create a registry with a fresh draft-7 Ajv. |
| `AtomicPatternRegistry.forAjv(ajv)` | Wrap an existing Ajv/Ajv2019/Ajv2020. |
| `update(entries, opts?)` / `batchUpdate(...)` | Async atomic upsert of an entry array or `{id: schema}` map; supports `signal`, `chunkSize`, `name`. |
| `updateSync(entries, opts?)` | Synchronous atomic upsert (no yields; checks an already-aborted signal). |
| `apply({upsert, entries, remove}, opts?)` / `applySync(...)` | Full change set with upserts and removals in one transaction. |
| `replaceAll(entries, opts?)` / `replaceAllSync(...)` | Atomically reconcile the whole managed set (unlisted ids are removed). |
| `removeMany(ids, opts?)` | Atomic all-or-nothing removal of several ids. |
| `remove(id)` | Remove one id through the stock `ajv.removeSchema` (identical semantics/cache eviction). |
| `get(id)` | Compiled validator (`undefined` when unknown), same contract as `ajv.getSchema`. |
| `validate(id, data)` | Boolean validation; throws the stock `no schema with key or ref` error for unknown ids. |
| `has(id)`, `ids()`, `size`, `revision(id)`, `version` | Read model / versioning. |
| `snapshot()` | JSON-safe image incl. ids, schemas, regex dialect and behavior options. |
| `restore(snapshot, options?)` / `restoreSync(...)` | Reconstruct a registry from a snapshot (fresh engine, captured dialect/options). |
| `loadSnapshot(snapshot)` / `loadSnapshotSync(snapshot)` | Atomically replace this registry with a snapshot. |
| `on(listener)` | Subscribe to `commit` / `rollback` / `cancel` events; returns unsubscribe. |
| `AtomicBatchError` | Typed failure with `code`, `phase` (`normalize|prepare|compile|commit`), `failedId`, `cause`. |
| `AtomicCanceledError` | Cancellation rejection (`name = "AbortError"`, `code = "ATOMIC_BATCH_CANCELED"`). |
| `AtomicSchemaRegistry` / `PatternRegistry` | Class aliases. |

Compatibility notes:

- Entries are published under their normalized public ids in the wrapped
  Ajv's `schemas`/`refs` maps, so stock `ajv.getSchema(id)`,
  `ajv.validate(id, data)` and `ajv.removeSchema(...)` keep working with
  their original behavior and error messages.
- Compilation uses the wrapped Ajv's own options and engine
  (`unicodeRegExp`, custom `code.regExp`, strictness, `allErrors`,
  `useDefaults`, …), so results, error paths, defaults, `$ref` resolution
  and regex dialect match independent cold compilation.
- `dist/registry/persistence` is Node-only (atomic file writes); the core
  module has no Node built-in imports and stays bundle-safe.

## Acceptance gates

From the repository root (after `npm install && npm run build`):

```bash
# Gate 1 + 3 + 4: differential parity vs independent cold compilation,
# lifecycle (bad patterns / cycles / dangling refs / cancel / restart / chaos),
# and stock-API compatibility. Runs each gate in an isolated child process.
node benchmarks/atomic/verify.cjs

# Gate 2: 3000 schemas x 16 dense patterns (48,000 regex keywords).
# Three fresh cold-process timings -> median must be <= 5000 ms;
# two memory children measure extra peak RSS -> must be <= 256 MiB.
# Writes artifacts/atomic-registry-gate.json.
node benchmarks/atomic/perf-gate.cjs
```

The repository-native Mocha suite is in `spec/atomic-registry.spec.ts`
(`npm run test-spec -- spec/atomic-registry.spec.ts` via the repo's mocha
setup).

Supporting scripts:

- `workload.cjs` — deterministic dense regex schema generator and probes.
- `baseline.cjs` — stock `addSchema` + `getSchema` cold-compile reference.
- `registry-perf.cjs`, `calibrate-*.cjs`, `smoke.cjs`, `regex-safety.cjs` —
  calibration/smoke tools used while tuning the gate workload.

Latest measured result on the fixed WSL2 Linux cell
(Ubuntu 26.04, AMD Ryzen 7 9700X, Node 22): median ≈ 3.7–4.1 s for 3000
schemas / 48k pattern keywords (stock reference ≈ 3.8–4.1 s — the atomic
transaction adds only map/bookkeeping overhead), extra peak RSS ≈ 190–212 MiB.
See `artifacts/atomic-registry-gate.json` for the machine-generated report.
