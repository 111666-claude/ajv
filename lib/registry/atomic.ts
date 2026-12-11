/*
 * AtomicPatternRegistry — transactional batch registry for Ajv regex schemas.
 *
 * Problem it solves
 * -----------------
 * Updating a large set of regex (`pattern`) schemas with the stock
 * addSchema/removeSchema API is a sequence of individually published writes:
 *   - item N is removed/re-added and becomes visible immediately;
 *   - if a later pattern is invalid (or a reference is broken/cyclic), the
 *     earlier new rules are already live and the previous validators are gone;
 *   - cancelling an in-flight push cannot restore what was already published.
 *
 * This registry compiles the ENTIRE batch against staging overlay maps that
 * chain-read the published registry, and only swaps the published maps in one
 * synchronous commit step after every schema has been meta-validated and fully
 * compiled (which is where invalid regex sources throw). Any failure, including
 * AbortSignal cancellation, discards the overlays and leaves the previous
 * registry — and every previously compiled validator function — exactly as it
 * was.
 *
 * Compiled validators are produced by the same Ajv engine and options as a cold
 * `ajv.compile`/`addSchema`+`getSchema`, so validation results, error paths,
 * defaults, `$ref` resolution and the regex dialect (`unicodeRegExp` / custom
 * `code.regExp` engine) are identical to independent cold compilation.
 *
 * Compatibility
 * -------------
 * The registry owns (or wraps) a normal Ajv instance. Entries are published
 * under their public identifiers in `ajv.schemas`/`ajv.refs`, so the existing
 * `ajv.getSchema(id)`, `ajv.validate(id, data)` and `ajv.removeSchema(...)`
 * APIs keep working with their original semantics and error messages.
 */

import type AjvCore from "../core"
import type {Options} from "../core"
import type {AnySchema, AnySchemaObject, AnyValidateFunction} from "../types"
import type {SchemaEnv} from "../compile"
import {normalizeId} from "../compile/resolve"

export const ATOMIC_REGISTRY_SNAPSHOT_KIND = "ajv.atomic-pattern-registry/snapshot@1"

// A single identified regex/schema entry in a batch.
export interface AtomicPatternEntry {
  // Public identifier (normalized key / $id). Required unless `schema` has $id.
  id?: string
  // Alias of `id` using Ajv's addSchema key terminology.
  key?: string
  // Schema document, typically `{type: "string", pattern: "..."}` or larger.
  schema: AnySchema
}

// A batch input as an array of entries or an `{id: schema}` map.
export type AtomicPatternEntriesInput = AtomicPatternEntry[] | {[id: string]: AnySchema}

// Full change set: upserts plus optional removals, committed atomically.
export interface AtomicBatchSpec {
  // Entries to insert or replace.
  upsert?: AtomicPatternEntriesInput
  // Alias of `upsert` for callers that prefer `entries`.
  entries?: AtomicPatternEntriesInput
  // Public identifiers to remove in the same transaction.
  remove?: string[]
}

export interface AtomicBatchOptions {
  // Cooperative cancellation. Checked before the transaction starts and at
  // every chunk boundary while preparing/compiling. A cancelled batch never
  // commits and rejects with {@link AtomicCanceledError} (wrapping the
  // signal's `reason` when present).
  signal?: AbortSignal
  // Number of entries processed between event-loop yields / cancellation
  // checks in the async methods. Default 64. The `*Sync` methods ignore it.
  chunkSize?: number
  // Optional label carried into error events/messages.
  name?: string
}

export interface AtomicBatchResult {
  // Registry version after the commit (monotonic, starts at 0).
  version: number
  // Per-batch sequence number (also used in events).
  batchId: number
  // Normalized identifiers upserted by this commit, in input order.
  upserted: string[]
  // Normalized identifiers removed by this commit.
  removed: string[]
  // Compiled validators keyed by normalized public id.
  validators: Map<string, AnyValidateFunction>
  // Wall-clock time of the transaction (normalize + stage + compile + commit).
  durationMs: number
  // ISO timestamp of the commit.
  committedAt: string
}

export type AtomicBatchPhase = "normalize" | "prepare" | "compile" | "commit"

// Thrown when a batch cannot be committed because an entry is invalid or its
// references cannot be resolved. The published registry is untouched.
export class AtomicBatchError extends Error {
  readonly name = "AtomicBatchError"
  readonly code = "ATOMIC_BATCH_FAILED"
  // Identifier of the entry that failed, when known.
  readonly failedId?: string
  // Transaction phase in which the failure was detected.
  readonly phase: AtomicBatchPhase
  // Original error (e.g. the RegExp SyntaxError or MissingRefError).
  readonly cause?: unknown

  constructor(
    message: string,
    init: {phase: AtomicBatchPhase; failedId?: string; cause?: unknown}
  ) {
    super(message)
    this.phase = init.phase
    this.failedId = init.failedId
    this.cause = init.cause
    if (Error.captureStackTrace) Error.captureStackTrace(this, AtomicBatchError)
  }
}

// Thrown when a batch is cancelled via its AbortSignal before commit.
// `name` is "AbortError" so generic cancellation handlers recognise it.
export class AtomicCanceledError extends Error {
  readonly name = "AbortError"
  readonly code = "ATOMIC_BATCH_CANCELED"
  readonly cause?: unknown

  constructor(message = "Atomic pattern registry batch was cancelled", cause?: unknown) {
    super(message)
    this.cause = cause
    if (Error.captureStackTrace) Error.captureStackTrace(this, AtomicCanceledError)
  }
}

// Serializable, restart-safe image of the published registry.
export interface AtomicRegistrySnapshotEntry {
  id: string
  schema: AnySchemaObject
}

export interface AtomicRegistrySnapshot {
  kind: typeof ATOMIC_REGISTRY_SNAPSHOT_KIND
  version: 1
  exportedAt: string
  // Compiler dialect that produced the validators. The RegExp engine itself
  // (e.g. a custom RE2 engine function) is not JSON-serializable; pass the same
  // `code.regExp` via options when restoring.
  compiler: {
    schemaId: "$id" | "id"
    unicodeRegExp: boolean
  }
  // JSON-safe validation options that affect observable behavior (defaults,
  // coercion, error collection, strictness). Restored automatically; explicit
  // options passed to `restore` take precedence. Non-serializable engine pieces
  // (logger, keywords, formats, `code.regExp`, loadSchema) must be supplied by
  // the restarting process exactly as before.
  engine?: AtomicRegistrySnapshotEngineOptions
  entries: AtomicRegistrySnapshotEntry[]
}

export type AtomicRegistrySnapshotEngineOptions = Pick<
  Options,
  | "allErrors"
  | "useDefaults"
  | "coerceTypes"
  | "removeAdditional"
  | "strict"
  | "strictSchema"
  | "strictNumbers"
  | "strictTypes"
  | "strictTuples"
  | "strictRequired"
  | "allowUnionTypes"
  | "messages"
  | "ownProperties"
  | "validateFormats"
>

export type AtomicRegistryEvent =
  | {
      type: "commit"
      version: number
      batchId: number
      name?: string
      upserted: string[]
      removed: string[]
      durationMs: number
    }
  | {
      type: "rollback"
      batchId: number
      name?: string
      phase: AtomicBatchPhase
      failedId?: string
      message: string
    }
  | {type: "cancel"; batchId: number; name?: string}

export type AtomicRegistryEventListener = (event: AtomicRegistryEvent) => void

interface NormalizedEntry {
  id: string
  schema: AnySchema
}

interface PendingEntry extends NormalizedEntry {
  env: SchemaEnv
  baseId: string
}

interface RegistryRecord {
  id: string
  schema: AnySchema
  env: SchemaEnv
  revision: number
}

interface TxState {
  batchId: number
  realSchemas: AjvCore["schemas"]
  realRefs: AjvCore["refs"]
  overlaySchemas: AjvCore["schemas"]
  overlayRefs: AjvCore["refs"]
  // Schema objects whose cache entry did not exist before staging.
  cacheRollbackKeys: AnySchema[]
  phase: AtomicBatchPhase
}

// Structural surface of the Ajv hooks this module relies on.
type RegistryAjv = AjvCore & {
  _atomicSetMaps(maps: {schemas: AjvCore["schemas"]; refs: AjvCore["refs"]}): void
  _atomicPrepareEnv(schema: AnySchema, baseId?: string): SchemaEnv
  _atomicCompileEnv(sch: SchemaEnv): AnyValidateFunction
  _atomicCacheGet(schema: AnySchema): SchemaEnv | undefined
  _atomicCacheSet(schema: AnySchema, sch: SchemaEnv): void
  _atomicCacheDelete(schema: AnySchema): void
}

const DEFAULT_CHUNK_SIZE = 64

function nextMacrotask(): Promise<void> {
  return new Promise((resolve) => {
    if (typeof setImmediate === "function") setImmediate(resolve)
    else Promise.resolve().then(resolve)
  })
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err)
}

function asEntryList(input: AtomicPatternEntriesInput): AtomicPatternEntry[] {
  if (Array.isArray(input)) return input
  return Object.keys(input).map((id) => ({id, schema: input[id]}))
}

function normalizeEntries(
  input: AtomicPatternEntriesInput,
  schemaId: "$id" | "id" = "$id"
): NormalizedEntry[] {
  const entries = asEntryList(input)
  const seen = new Set<string>()
  const result: NormalizedEntry[] = []
  for (const raw of entries) {
    if (!raw || typeof raw !== "object") {
      throw new AtomicBatchError("batch entry must be an object with a schema", {
        phase: "normalize",
      })
    }
    let id = raw.id ?? raw.key
    if (id === undefined || id === "") {
      if (typeof raw.schema === "object" && raw.schema !== null) {
        // AnySchemaObject has a string index signature, so this reads $id/id
        // according to the Ajv `schemaId` option (dialect identifier).
        id = raw.schema[schemaId]
      }
    }
    if (typeof id !== "string" || id === "") {
      throw new AtomicBatchError(
        `atomic registry entry requires a public id (pass id/key or a schema with ${schemaId})`,
        {phase: "normalize"}
      )
    }
    const normalized = normalizeId(id)
    if (normalized === "") {
      throw new AtomicBatchError(`atomic registry entry has an empty id: "${id}"`, {
        phase: "normalize",
      })
    }
    if (seen.has(normalized)) {
      throw new AtomicBatchError(`duplicate id in atomic batch: "${normalized}"`, {
        phase: "normalize",
        failedId: normalized,
      })
    }
    seen.add(normalized)
    if (
      raw.schema === undefined ||
      (typeof raw.schema !== "object" && typeof raw.schema !== "boolean")
    ) {
      throw new AtomicBatchError(`entry "${normalized}" must have an object or boolean schema`, {
        phase: "normalize",
        failedId: normalized,
      })
    }
    result.push({id: normalized, schema: raw.schema})
  }
  return result
}

function normalizeSpec(
  spec: AtomicBatchSpec,
  schemaId: "$id" | "id" = "$id"
): {upserts: NormalizedEntry[]; removals: string[]} {
  if (!spec || typeof spec !== "object") {
    throw new AtomicBatchError("batch spec must be an object", {phase: "normalize"})
  }
  const upsertInput = spec.upsert ?? spec.entries
  const upserts = upsertInput === undefined ? [] : normalizeEntries(upsertInput, schemaId)
  const removals = Array.isArray(spec.remove)
    ? Array.from(
        new Set(
          spec.remove
            .filter((id): id is string => typeof id === "string" && id !== "")
            .map((id) => normalizeId(id))
        )
      )
    : []
  const upsertIds = new Set(upserts.map((e) => e.id))
  for (const id of removals) {
    if (upsertIds.has(id)) {
      throw new AtomicBatchError(`id "${id}" cannot be both upserted and removed in one batch`, {
        phase: "normalize",
        failedId: id,
      })
    }
  }
  return {upserts, removals}
}

// Atomic schema/pattern registry backed by an Ajv instance.
//
// Use {@link AtomicPatternRegistry.create} for a ready-made draft-7 Ajv with
// the full keyword vocabulary (including `pattern`), or pass an existing Ajv /
// Ajv2019 / Ajv2020 instance to `new AtomicPatternRegistry(ajv)`.
export class AtomicPatternRegistry {
  readonly ajv: RegistryAjv
  private readonly records = new Map<string, RegistryRecord>()
  private readonly listeners = new Set<AtomicRegistryEventListener>()
  private versionValue = 0
  private batchSeq = 0
  // Serializes async transactions so their chunk yields can never nest the
  // staging overlay maps of two concurrent batches. A failed/cancelled run
  // does not reject the chain (each caller keeps its own result promise).
  private asyncChain: Promise<unknown> = Promise.resolve()

  // Monotonic committed-version counter.
  get version(): number {
    return this.versionValue
  }

  constructor(ajvOrOptions?: RegistryAjv | Options) {
    if (ajvOrOptions && typeof ajvOrOptions === "object" && "_atomicSetMaps" in ajvOrOptions) {
      this.ajv = ajvOrOptions
    } else {
      this.ajv = AtomicPatternRegistry.createAjv(ajvOrOptions)
    }
    this._wrapRemoveSchema()
  }

  // Create a registry with a new full draft-7 Ajv configured by `options`.
  static create(options?: Options): AtomicPatternRegistry {
    return new AtomicPatternRegistry(options)
  }

  // Wrap an existing Ajv instance (explicit factory).
  static forAjv(ajv: AjvCore): AtomicPatternRegistry {
    return new AtomicPatternRegistry(ajv as RegistryAjv)
  }

  // Restart-style reconstruction from a {@link AtomicRegistrySnapshot}.
  // The snapshot entries are applied as one atomic batch against a fresh
  // compiler configured with the captured regex dialect.
  static async restore(
    snapshot: AtomicRegistrySnapshot,
    ajvOrOptions?: AjvCore | Options
  ): Promise<AtomicPatternRegistry> {
    const registry = AtomicPatternRegistry._restoreRegistry(snapshot, ajvOrOptions)
    await registry.loadSnapshot(snapshot)
    return registry
  }

  // Synchronous variant of {@link restore}.
  static restoreSync(
    snapshot: AtomicRegistrySnapshot,
    ajvOrOptions?: AjvCore | Options
  ): AtomicPatternRegistry {
    const registry = AtomicPatternRegistry._restoreRegistry(snapshot, ajvOrOptions)
    registry.loadSnapshotSync(snapshot)
    return registry
  }

  private static _restoreRegistry(
    snapshot: AtomicRegistrySnapshot,
    ajvOrOptions?: AjvCore | Options
  ): AtomicPatternRegistry {
    if (!snapshot || snapshot.kind !== ATOMIC_REGISTRY_SNAPSHOT_KIND) {
      throw new AtomicBatchError("invalid atomic registry snapshot: unsupported kind", {
        phase: "normalize",
      })
    }
    const dialect = snapshot.compiler ?? {schemaId: "$id" as const, unicodeRegExp: true}
    if (ajvOrOptions && typeof ajvOrOptions === "object" && "_atomicSetMaps" in ajvOrOptions) {
      return new AtomicPatternRegistry(ajvOrOptions)
    }
    const callerOptions = ajvOrOptions
    const options: Options = {
      ...(snapshot.engine ?? {}),
      ...callerOptions,
      schemaId: callerOptions?.schemaId ?? dialect.schemaId,
      unicodeRegExp: callerOptions?.unicodeRegExp ?? dialect.unicodeRegExp,
    }
    return new AtomicPatternRegistry(options)
  }

  // Atomically apply a batch of upserts (and optional removals). Async and
  // cancellation-aware; yields between chunks so `signal.abort()` from another
  // task is observed promptly.
  async apply(spec: AtomicBatchSpec, options: AtomicBatchOptions = {}): Promise<AtomicBatchResult> {
    // Queue behind any in-flight async batch; see `asyncChain` above.
    const run = this.asyncChain.then(() => this._applyAsync(spec, options))
    this.asyncChain = run.then(
      () => undefined,
      () => undefined
    )
    return run
  }

  private async _applyAsync(
    spec: AtomicBatchSpec,
    options: AtomicBatchOptions
  ): Promise<AtomicBatchResult> {
    // Yield once before doing any work so an abort() issued immediately after
    // the call is observed even though normalization is synchronous.
    await nextMacrotask()
    return this._executeAsync(spec, options)
  }

  // Synchronous atomic apply — no event-loop yields; checks an already-aborted signal.
  applySync(spec: AtomicBatchSpec, options: AtomicBatchOptions = {}): AtomicBatchResult {
    return this._executeSync(spec, options)
  }

  // Atomically update the identified regex schemas. Accepts an entry array or
  // an `{id: schema}` map. This is the primary batch-update entry point.
  update(
    entries: AtomicPatternEntriesInput,
    options: AtomicBatchOptions = {}
  ): Promise<AtomicBatchResult> {
    return this.apply({upsert: entries}, options)
  }

  // Alias of {@link update} using batch terminology.
  batchUpdate(
    entries: AtomicPatternEntriesInput,
    options: AtomicBatchOptions = {}
  ): Promise<AtomicBatchResult> {
    return this.update(entries, options)
  }

  // Synchronous alias of {@link update}.
  updateSync(
    entries: AtomicPatternEntriesInput,
    options: AtomicBatchOptions = {}
  ): AtomicBatchResult {
    return this.applySync({upsert: entries}, options)
  }

  // Atomically replace the ENTIRE managed set: every current public id not
  // present in `entries` is removed in the same transaction.
  replaceAll(
    entries: AtomicPatternEntriesInput,
    options: AtomicBatchOptions = {}
  ): Promise<AtomicBatchResult> {
    return this.apply(this._replaceAllSpec(entries), options)
  }

  // Synchronous {@link replaceAll}.
  replaceAllSync(
    entries: AtomicPatternEntriesInput,
    options: AtomicBatchOptions = {}
  ): AtomicBatchResult {
    return this.applySync(this._replaceAllSpec(entries), options)
  }

  // Atomically remove several identifiers (all-or-nothing).
  removeMany(ids: string[], options: AtomicBatchOptions = {}): Promise<AtomicBatchResult> {
    return this.apply({remove: ids}, options)
  }

  // Remove one identifier through the stock Ajv API (preserves exact
  // removeSchema semantics, including cache eviction and the Ajv self return).
  // Registry revision metadata is reconciled afterwards.
  remove(id: string): this {
    this.ajv.removeSchema(id)
    this._reconcileRecords()
    return this
  }

  // Get the compiled validator for a public id. Returns `undefined` when no
  // such schema is published (same contract as `ajv.getSchema`).
  get<T = unknown>(id: string): AnyValidateFunction<T> | undefined {
    return this.ajv.getSchema<T>(normalizeId(id))
  }

  // Whether a public identifier is currently published.
  has(id: string): boolean {
    const key = normalizeId(id)
    return !!(this.ajv.schemas[key] || this.ajv.refs[key])
  }

  // Validate data against the schema registered under `id`. Throws the same
  // `no schema with key or ref` error as `ajv.validate(string, data)` when the
  // id is unknown. Detailed errors are available on the validator's
  // `.errors` property returned by {@link get}.
  validate<T = unknown>(id: string, data: unknown): boolean {
    const v = this.get<T>(id)
    if (!v) throw new Error(`no schema with key or ref "${normalizeId(id)}"`)
    // Registry entries are synchronous schemas; async ($async) validators are
    // available directly via get(id) and return a Promise.
    return v(data) as boolean
  }

  // All published public identifiers (non-meta schemas), insertion order.
  ids(): string[] {
    const ids: string[] = []
    for (const id of Object.keys(this.ajv.schemas)) {
      const env = this.ajv.schemas[id]
      if (env && !env.meta) ids.push(id)
    }
    return ids
  }

  // Number of published non-meta schemas.
  get size(): number {
    return this.ids().length
  }

  // Revision of one id (increments on every committed replacement).
  revision(id: string): number {
    return this.records.get(normalizeId(id))?.revision ?? 0
  }

  // Serialize the complete published registry as plain JSON-safe data. The
  // snapshot can be persisted and reloaded in a fresh process ("restart").
  // Serialization-safe engine options that affect behavior are captured too;
  // non-serializable engine pieces must be supplied at restore time.
  snapshot(): AtomicRegistrySnapshot {
    const entries: AtomicRegistrySnapshotEntry[] = []
    for (const id of Object.keys(this.ajv.schemas)) {
      const env = this.ajv.schemas[id]
      if (!env || env.meta || id === "") continue
      if (typeof env.schema === "object" && env.schema !== null) {
        entries.push({id, schema: env.schema as AnySchemaObject})
      }
    }
    const o = this.ajv.opts
    return {
      kind: ATOMIC_REGISTRY_SNAPSHOT_KIND,
      version: 1,
      exportedAt: new Date().toISOString(),
      compiler: {
        schemaId: o.schemaId,
        unicodeRegExp: o.unicodeRegExp,
      },
      engine: {
        allErrors: o.allErrors,
        useDefaults: o.useDefaults,
        coerceTypes: o.coerceTypes,
        removeAdditional: o.removeAdditional,
        strict: o.strict,
        strictSchema: o.strictSchema,
        strictNumbers: o.strictNumbers,
        strictTypes: o.strictTypes,
        strictTuples: o.strictTuples,
        strictRequired: o.strictRequired,
        allowUnionTypes: o.allowUnionTypes,
        messages: o.messages,
        ownProperties: o.ownProperties,
        validateFormats: o.validateFormats,
      },
      entries,
    }
  }

  // Atomically reconcile this registry with a snapshot (full replacement).
  async loadSnapshot(
    snapshot: AtomicRegistrySnapshot,
    options?: AtomicBatchOptions
  ): Promise<AtomicBatchResult> {
    return this.replaceAll(
      snapshot.entries.map((e) => ({id: e.id, schema: e.schema})),
      options
    )
  }

  // Synchronous {@link loadSnapshot}.
  loadSnapshotSync(
    snapshot: AtomicRegistrySnapshot,
    options?: AtomicBatchOptions
  ): AtomicBatchResult {
    return this.replaceAllSync(
      snapshot.entries.map((e) => ({id: e.id, schema: e.schema})),
      options
    )
  }

  // Subscribe to commit/rollback/cancel events; returns an unsubscribe fn.
  on(listener: AtomicRegistryEventListener): () => void {
    this.listeners.add(listener)
    return () => this.listeners.delete(listener)
  }

  // -------------------------------------------------------------------------
  // Transaction orchestration
  // -------------------------------------------------------------------------

  private _replaceAllSpec(entries: AtomicPatternEntriesInput): AtomicBatchSpec {
    const incoming = normalizeEntries(entries, this.ajv.opts.schemaId)
    const incomingIds = new Set(incoming.map((e) => e.id))
    return {upsert: incoming, remove: this.ids().filter((id) => !incomingIds.has(id))}
  }

  private _normalizeBatch(spec: AtomicBatchSpec): {
    batchId: number
    normalized: {upserts: NormalizedEntry[]; removals: string[]}
    started: number
  } {
    const batchId = ++this.batchSeq
    let normalized: {upserts: NormalizedEntry[]; removals: string[]}
    try {
      normalized = normalizeSpec(spec, this.ajv.opts.schemaId)
    } catch (err) {
      throw toBatchError(err, "normalize")
    }
    return {batchId, normalized, started: performanceNow()}
  }

  private _executeSync(spec: AtomicBatchSpec, options: AtomicBatchOptions): AtomicBatchResult {
    const {batchId, normalized, started} = this._normalizeBatch(spec)
    let tx: TxState | null = null
    try {
      this._checkAbort(options.signal)
      tx = this._beginTx(batchId)
      tx.phase = "prepare"
      const pending: PendingEntry[] = []
      for (const entry of normalized.upserts) pending.push(this._prepareEntry(tx, entry))
      tx.phase = "compile"
      for (const candidate of pending) this._compileEntry(candidate)
      return this._commit(tx, pending, normalized.removals, options, started)
    } catch (err) {
      if (tx) this._rollback(tx)
      this._throwTerminal(err, tx?.phase ?? "normalize", batchId, options)
    }
  }

  private async _executeAsync(
    spec: AtomicBatchSpec,
    options: AtomicBatchOptions
  ): Promise<AtomicBatchResult> {
    const chunkSize =
      options.chunkSize && options.chunkSize > 0 ? options.chunkSize : DEFAULT_CHUNK_SIZE
    const {batchId, normalized, started} = this._normalizeBatch(spec)
    let tx: TxState | null = null
    try {
      this._checkAbort(options.signal)
      tx = this._beginTx(batchId)
      const pending: PendingEntry[] = []
      const upserts = normalized.upserts
      for (let i = 0; i < upserts.length; i++) {
        this._checkAbort(options.signal)
        tx.phase = "prepare"
        pending.push(this._prepareEntry(tx, upserts[i]))
        if ((i + 1) % chunkSize === 0) {
          await nextMacrotask()
          this._checkAbort(options.signal)
        }
      }
      for (let i = 0; i < pending.length; i++) {
        this._checkAbort(options.signal)
        tx.phase = "compile"
        this._compileEntry(pending[i])
        if ((i + 1) % chunkSize === 0) {
          await nextMacrotask()
          this._checkAbort(options.signal)
        }
      }
      return this._commit(tx, pending, normalized.removals, options, started)
    } catch (err) {
      if (tx) this._rollback(tx)
      this._throwTerminal(err, tx?.phase ?? "normalize", batchId, options)
    }
  }

  // Emit the terminal event and always throw the typed batch/cancel error.
  private _throwTerminal(
    err: unknown,
    phase: AtomicBatchPhase,
    batchId: number,
    options: AtomicBatchOptions
  ): never {
    if (err instanceof AtomicCanceledError) {
      this._emit({type: "cancel", batchId, name: options.name})
      throw err
    }
    const batchErr = toBatchError(err, phase)
    this._emit({
      type: "rollback",
      batchId,
      name: options.name,
      phase: batchErr.phase,
      failedId: batchErr.failedId,
      message: batchErr.message,
    })
    throw batchErr
  }

  private _beginTx(batchId: number): TxState {
    const realSchemas = this.ajv.schemas
    const realRefs = this.ajv.refs
    // Prototype-chained overlays: reads fall through to the published maps,
    // writes (candidate envs, getSchemaRefs URI aliases) stay on the overlay
    // and are discarded wholesale on rollback.
    const overlaySchemas = Object.create(realSchemas) as TxState["overlaySchemas"]
    const overlayRefs = Object.create(realRefs) as TxState["overlayRefs"]
    this.ajv._atomicSetMaps({schemas: overlaySchemas, refs: overlayRefs})
    return {
      batchId,
      realSchemas,
      realRefs,
      overlaySchemas,
      overlayRefs,
      cacheRollbackKeys: [],
      phase: "prepare",
    }
  }

  private _prepareEntry(tx: TxState, entry: NormalizedEntry): PendingEntry {
    const cacheExisted = this.ajv._atomicCacheGet(entry.schema) !== undefined
    if (!cacheExisted) tx.cacheRollbackKeys.push(entry.schema)
    let env: SchemaEnv
    try {
      env = this.ajv._atomicPrepareEnv(entry.schema, entry.id)
    } catch (err) {
      throw new AtomicBatchError(
        `atomic registry batch rejected "${entry.id}": schema validation failed: ${errorMessage(
          err
        )}`,
        {phase: "prepare", failedId: entry.id, cause: err}
      )
    }
    const baseId = normalizeId(env.baseId || entry.id) || entry.id
    const candidate: PendingEntry = {id: entry.id, schema: entry.schema, env, baseId}
    // Register the candidate on the overlay under the canonical id and the
    // schema's own base id so intra-batch $ref resolution sees every candidate.
    tx.overlaySchemas[entry.id] = env
    tx.overlayRefs[entry.id] = env
    if (baseId !== entry.id) {
      tx.overlaySchemas[baseId] = env
      tx.overlayRefs[baseId] = env
    }
    return candidate
  }

  private _compileEntry(candidate: PendingEntry): void {
    try {
      // A candidate may already have been compiled as a $ref dependency of an
      // earlier candidate; reuse its validator (compile each env once).
      if (!candidate.env.validate) this.ajv._atomicCompileEnv(candidate.env)
    } catch (err) {
      throw new AtomicBatchError(
        `atomic registry batch rejected "${
          candidate.id
        }": compilation failed (invalid pattern or reference): ${errorMessage(err)}`,
        {phase: "compile", failedId: candidate.id, cause: err}
      )
    }
    if (!candidate.env.validate) {
      throw new AtomicBatchError(
        `atomic registry batch rejected "${candidate.id}": compiler produced no validator`,
        {phase: "compile", failedId: candidate.id}
      )
    }
  }

  private _commit(
    tx: TxState,
    pending: PendingEntry[],
    removals: string[],
    options: AtomicBatchOptions,
    started: number
  ): AtomicBatchResult {
    tx.phase = "commit"
    // Publish point: restore the original map objects. From this instant the
    // engine reads the published registry; the mutations below are synchronous
    // with no await between them, so no observer can see a half-committed id.
    this.ajv._atomicSetMaps({schemas: tx.realSchemas, refs: tx.realRefs})

    // Removals use the stock implementation exactly (cache eviction, map
    // deletion, no-throw for missing ids, Ajv self return).
    const removed: string[] = []
    for (const id of removals) {
      this.ajv.removeSchema(id)
      removed.push(id)
      this.records.delete(id)
    }

    const upserted: string[] = []
    const validators = new Map<string, AnyValidateFunction>()
    for (const candidate of pending) {
      const {id, env, schema, baseId} = candidate
      tx.realSchemas[id] = env
      tx.realRefs[id] = env
      if (baseId !== id) tx.realRefs[baseId] = env
      this.ajv._atomicCacheSet(schema, env)
      const previous = this.records.get(id)
      this.records.set(id, {id, schema, env, revision: (previous?.revision ?? 0) + 1})
      upserted.push(id)
      validators.set(id, env.validate as AnyValidateFunction)
    }

    this.versionValue += 1
    const result: AtomicBatchResult = {
      version: this.versionValue,
      batchId: tx.batchId,
      upserted,
      removed,
      validators,
      durationMs: performanceNow() - started,
      committedAt: new Date().toISOString(),
    }
    this._emit({
      type: "commit",
      version: result.version,
      batchId: result.batchId,
      name: options.name,
      upserted,
      removed,
      durationMs: result.durationMs,
    })
    return result
  }

  private _rollback(tx: TxState): void {
    try {
      this.ajv._atomicSetMaps({schemas: tx.realSchemas, refs: tx.realRefs})
    } catch {
      // Always restore the published maps; nothing else to do.
    }
    for (const schema of tx.cacheRollbackKeys) {
      this.ajv._atomicCacheDelete(schema)
    }
    // Overlay objects are now unreachable; the published maps were never
    // mutated during staging.
  }

  private _checkAbort(signal: AbortSignal | undefined): void {
    if (signal?.aborted) {
      throw new AtomicCanceledError(
        "Atomic pattern registry batch was cancelled",
        signal.reason ?? new Error("aborted")
      )
    }
  }

  private _emit(event: AtomicRegistryEvent): void {
    for (const listener of this.listeners) {
      try {
        listener(event)
      } catch {
        // Listener failures must not change transaction semantics.
      }
    }
  }

  // Keep revision metadata aligned with direct ajv.removeSchema calls.
  private _wrapRemoveSchema(): void {
    const ajv = this.ajv
    const original = ajv.removeSchema.bind(ajv)
    // Arrow wrapper keeps the registry as `this` while the bound original keeps
    // the Ajv instance as its receiver.
    ajv.removeSchema = (
      ...args: Parameters<AjvCore["removeSchema"]>
    ): ReturnType<AjvCore["removeSchema"]> => {
      const result = original(...args)
      this._reconcileRecords()
      return result
    }
  }

  private _reconcileRecords(): void {
    for (const id of Array.from(this.records.keys())) {
      const key = normalizeId(id)
      if (!this.ajv.schemas[key] && !this.ajv.refs[key]) this.records.delete(id)
    }
  }

  private static createAjv(options?: Options): RegistryAjv {
    // Lazy require keeps this module free of a load-time cycle with
    // lib/ajv.ts (which re-exports this module). At call time the package
    // entry is fully initialized and module.exports is the draft-7 Ajv class
    // with an `.Ajv` static property.
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const ajvModule = require("../ajv") as {
      Ajv?: new (opts?: Options) => AjvCore
      default?: new (opts?: Options) => AjvCore
    }
    const FullAjv = ajvModule.Ajv ?? ajvModule.default
    if (!FullAjv) throw new Error("AtomicPatternRegistry: could not load default Ajv engine")
    return new FullAjv(options) as RegistryAjv
  }
}

function performanceNow(): number {
  return typeof performance !== "undefined" && typeof performance.now === "function"
    ? performance.now()
    : Date.now()
}

function toBatchError(err: unknown, phase: AtomicBatchPhase): AtomicBatchError {
  if (err instanceof AtomicBatchError) return err
  return new AtomicBatchError(errorMessage(err), {phase, cause: err})
}

// Convenience aliases for callers that prefer the "schema registry" naming.
export const AtomicSchemaRegistry = AtomicPatternRegistry
export const PatternRegistry = AtomicPatternRegistry
