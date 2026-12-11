"use strict"

/*
 * Acceptance verifier for the Atomic Pattern Registry.
 *
 * Covers acceptance gates 1 (functional parity with independent cold
 * compilation), 3 (state lifecycle: bad patterns, circular/broken refs,
 * cancellation, restart, no half-updated ids) and 4 (compatibility with
 * removeSchema / public ids / error semantics). Gate 2 (performance & memory)
 * is benchmarked by perf-gate.cjs.
 *
 * Run: node benchmarks/atomic/verify.cjs
 * Exit code 0 iff every check passes.
 */

const fs = require("fs")
const os = require("os")
const path = require("path")
const {spawnSync} = require("child_process")
const assert = require("assert")

const ROOT = path.join(__dirname, "..", "..")
const {Ajv} = require(path.join(ROOT, "dist", "ajv.js"))
const {
  AtomicPatternRegistry,
  AtomicBatchError,
  AtomicCanceledError,
} = require(path.join(ROOT, "dist", "registry", "atomic.js"))
const {saveSnapshotSync, loadSnapshotFileSync} = require(path.join(ROOT, "dist", "registry", "persistence.js"))
const {generateEntries} = require("./workload.cjs")

const failures = []
let checks = 0
function check(name, cond, detail) {
  checks++
  if (cond) {
    console.log(`  ✓ ${name}`)
  } else {
    failures.push({name, detail})
    console.error(`  ✗ ${name}${detail ? `\n      ${typeof detail === "string" ? detail : JSON.stringify(detail)}` : ""}`)
  }
}

function section(title) {
  console.log(`\n== ${title} ==`)
}

// Normalize errors for differential comparison (drop nothing structural).
function errSig(errors) {
  if (!errors) return []
  return errors.map((e) => ({
    instancePath: e.instancePath,
    schemaPath: e.schemaPath,
    keyword: e.keyword,
    params: e.params,
    message: e.message,
  }))
}

function deepClone(v) {
  return JSON.parse(JSON.stringify(v))
}

function randomString(rand) {
  const alphabet = "abcABC012_-/ .@:你好αβγ😊[](){}^$*+?\\"
  const len = Math.floor(rand() * 14) + 1
  let s = ""
  for (let i = 0; i < len; i++) s += alphabet[Math.floor(rand() * alphabet.length)]
  return s
}

function makeRand(seed) {
  let a = seed >>> 0
  return () => {
    a |= 0
    a = (a + 0x6d2b79f5) | 0
    let t = Math.imul(a ^ (a >>> 15), 1 | a)
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

function buildProbeData(entry, rand) {
  const schema = entry.schema
  const data = {}
  const props = schema.properties || {}
  for (const name of Object.keys(props)) {
    const sub = props[name]
    if (sub && sub.type === "string" && sub.pattern) {
      data[name] = rand() < 0.45 ? randomString(rand) : ["abc", "12345", "ABC_99", "x-y_z", "2024-01-02"][Math.floor(rand() * 5)]
    } else if (sub && sub.type === "array") {
      data[name] = [
        {n_0: randomString(rand), n_1: randomString(rand), n_2: randomString(rand)},
        {n_0: "Abc_123", n_1: "12:30:00", n_2: "baz_x"},
      ]
    } else if (sub && sub.type === "object") {
      data[name] = {}
    }
  }
  if (schema.patternProperties) {
    data.pp_sample = randomString(rand)
  }
  return data
}

function buildSimpleEntries(count, perSchema) {
  const entries = []
  for (let i = 0; i < count; i++) {
    const properties = {}
    for (let j = 0; j < perSchema; j++) {
      const cls = "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789_"
      const c1 = cls[(i + j) % cls.length]
      const c2 = cls[(i * 3 + j * 7) % cls.length]
      properties[`p${j}`] = {
        type: "string",
        pattern: `^[${c1}${c2}a-z0-9_]{${2 + (j % 8)},${10 + (j % 40)}}$`,
      }
    }
    entries.push({
      id: `https://simple.local/s/${i}.json`,
      schema: {$id: `https://simple.local/s/${i}.json`, type: "object", properties, additionalProperties: false},
    })
  }
  return entries
}

function buildSimpleData(entry, rand) {
  const data = {}
  const pool = ["abc", "AB12", "x_y", "99", "", "!!!", "Z", "a1b2c3", "00000", "mixed-Case_7"]
  for (const name of Object.keys(entry.schema.properties)) {
    data[name] = rand() < 0.6 ? pool[Math.floor(rand() * pool.length)] : randomString(rand)
  }
  return data
}

// ---------------------------------------------------------------------------
// Gate 1: differential parity vs independent cold compilation
// ---------------------------------------------------------------------------

function gate1ComplexParity() {
  section("Gate 1a — complex dense regex schemas vs independent cold compile")
  const entries = generateEntries(120, {fields: 12, patternProperties: 4, nested: 2})
  const registry = AtomicPatternRegistry.create({strict: false, allErrors: true})
  const res = registry.updateSync(entries)
  check("batch committed all 120 complex entries", res.upserted.length === 120 && registry.size === 120)

  // Independent cold compiler: separate Ajv instance, fresh compile per schema,
  // no shared cache or scope with the registry.
  const oracle = new Ajv({strict: false, allErrors: true})
  const rand = makeRand(12345)
  let compared = 0
  const mismatchSamples = []
  for (const entry of entries) {
    const vReg = registry.get(entry.id)
    const vCold = oracle.compile(entry.schema)
    for (let probe = 0; probe < 4; probe++) {
      const data = buildProbeData(entry, rand)
      const rReg = vReg(deepClone(data))
      const rCold = vCold(deepClone(data))
      compared++
      if (rReg !== rCold || JSON.stringify(errSig(vReg.errors)) !== JSON.stringify(errSig(vCold.errors))) {
        if (mismatchSamples.length < 3) {
          mismatchSamples.push({
            id: entry.id,
            probe,
            reg: {valid: rReg, errors: errSig(vReg.errors)},
            cold: {valid: rCold, errors: errSig(vCold.errors)},
          })
        }
      }
    }
  }
  check(`complex differential probes agree (${compared} runs)`, mismatchSamples.length === 0, mismatchSamples)
}

function gate1ScaleParity() {
  section("Gate 1b — 3000-schema scale differential vs cold compile")
  const entries = buildSimpleEntries(3000, 16)
  const registry = AtomicPatternRegistry.create({strict: false, allErrors: true})
  const t0 = Date.now()
  const res = registry.updateSync(entries)
  check("registry batch committed 3000 entries", res.upserted.length === 3000 && registry.size === 3000)

  const oracle = new Ajv({strict: false, allErrors: true})
  const rand = makeRand(999)
  let mismatches = 0
  const samples = []
  for (const entry of entries) {
    const vReg = registry.get(entry.id)
    const vCold = oracle.compile(entry.schema)
    const data = buildSimpleData(entry, rand)
    const rReg = vReg(deepClone(data))
    const rCold = vCold(deepClone(data))
    if (rReg !== rCold || JSON.stringify(errSig(vReg.errors)) !== JSON.stringify(errSig(vCold.errors))) {
      mismatches++
      if (samples.length < 3) samples.push({id: entry.id, reg: rReg, cold: rCold, regErr: errSig(vReg.errors), coldErr: errSig(vCold.errors)})
    }
  }
  check("all 3000 scale validators match independent cold compile (result+errors)", mismatches === 0, samples)
  console.log(`  (scale parity phase took ${((Date.now() - t0) / 1000).toFixed(1)}s)`)
}

function gate1Parity() {
  gate1ComplexParity()
  gate1ScaleParity()
  semanticParity()
}

function semanticParity() {
  const reg = AtomicPatternRegistry.create({strict: false, allErrors: true, useDefaults: true})
  const cold = new Ajv({strict: false, allErrors: true, useDefaults: true})

  // Error path shape for nested pattern failure.
  const nestedSchema = {
    $id: "https://sem.local/nested.json",
    type: "object",
    properties: {
      profile: {
        type: "object",
        properties: {code: {type: "string", pattern: "^[0-9]{3}$"}},
        required: ["code"],
      },
    },
    required: ["profile"],
  }
  reg.updateSync([{id: nestedSchema.$id, schema: nestedSchema}])
  const vReg = reg.get(nestedSchema.$id)
  const vCold = cold.compile(nestedSchema)
  const bad = {profile: {code: "ab"}}
  const r1 = vReg(deepClone(bad))
  const r2 = vCold(deepClone(bad))
  check("nested pattern result matches cold", r1 === r2 && r1 === false)
  check(
    "nested error instancePath/schemaPath match cold",
    JSON.stringify(errSig(vReg.errors)) === JSON.stringify(errSig(vCold.errors)) &&
      vReg.errors[0].instancePath === "/profile/code" &&
      vReg.errors[0].schemaPath === "#/properties/profile/properties/code/pattern",
    errSig(vReg.errors)
  )

  // Defaults are applied identically (and mutate a fresh copy).
  const defSchema = {
    $id: "https://sem.local/defaults.json",
    type: "object",
    properties: {
      tone: {type: "string", pattern: "^(fast|slow)$", default: "fast"},
      count: {type: "integer", default: 7},
    },
  }
  reg.updateSync([{id: defSchema.$id, schema: defSchema}])
  const dvReg = reg.get(defSchema.$id)
  const dvCold = cold.compile(defSchema)
  const dReg = {}, dCold = {}
  dvReg(dReg)
  dvCold(dCold)
  check("defaults applied identically to cold compile", JSON.stringify(dReg) === JSON.stringify(dCold) && dReg.tone === "fast" && dReg.count === 7, {dReg, dCold})

  // Cross-schema $ref inside one atomic batch (absolute ids) + internal pointer
  // + recursive tree (circular reference).
  const nodeSchema = {
    $id: "https://sem.local/node.json",
    type: "object",
    properties: {
      label: {type: "string", pattern: "^[a-z]+$"},
      child: {$ref: "https://sem.local/node.json#/$defs/node"},
    },
    $defs: {
      node: {
        type: "object",
        properties: {
          label: {type: "string", pattern: "^[a-z]+$"},
          children: {type: "array", items: {$ref: "https://sem.local/node.json#/$defs/node"}},
        },
      },
    },
  }
  const aSchema = {
    $id: "https://sem.local/a.json",
    type: "object",
    properties: {b: {$ref: "https://sem.local/b.json"}},
  }
  const bSchema = {
    $id: "https://sem.local/b.json",
    type: "object",
    properties: {a: {$ref: "https://sem.local/a.json"}},
  }
  const refBatch = [
    {id: nodeSchema.$id, schema: nodeSchema},
    {id: aSchema.$id, schema: aSchema},
    {id: bSchema.$id, schema: bSchema},
  ]
  const rr = reg.updateSync(refBatch)
  check("batch with recursive + mutually cyclic refs commits", rr.upserted.length === 3)
  const tree = {label: "root", child: {label: "kid", children: [{label: "grand"}]}}
  const treeBad = {label: "Root", child: {label: "kid"}}
  const vn = reg.get(nodeSchema.$id)
  const vnCold = cold.compile(nodeSchema)
  check("recursive tree validates like cold (good)", vn(deepClone(tree)) === vnCold(deepClone(tree)) && vn(tree) === true)
  check("recursive tree rejects like cold (bad pattern)", vn(deepClone(treeBad)) === vnCold(deepClone(treeBad)) && vn(treeBad) === false)
  const va = reg.get(aSchema.$id)
  check("mutual cycle validates without stack overflow", va({b: {a: {}}}) === true)

  // New batch schema referencing a PRE-EXISTING published id (old registry).
  const oldBase = {
    $id: "https://sem.local/old-base.json",
    type: "string",
    pattern: "^OLD-[0-9]+$",
  }
  reg.updateSync([{id: oldBase.$id, schema: oldBase}])
  // The independent cold oracle must know the same previously published base.
  cold.addSchema(oldBase, oldBase.$id)
  const consumer = {
    $id: "https://sem.local/consumer.json",
    type: "object",
    properties: {ref: {$ref: "https://sem.local/old-base.json"}},
  }
  reg.updateSync([{id: consumer.$id, schema: consumer}])
  const vc = reg.get(consumer.$id)
  const coldConsumer = cold.compile(consumer)
  check("ref to previously published schema matches cold", vc({ref: "OLD-42"}) === coldConsumer({ref: "OLD-42"}) && vc({ref: "new"}) === false)

  // Regex dialect: unicode property escapes require the `u` flag (ajv default).
  const greek = {$id: "https://sem.local/greek.json", type: "string", pattern: "^\\p{Script=Greek}+$"}
  reg.updateSync([{id: greek.$id, schema: greek}])
  const vg = reg.get(greek.$id)
  const vgCold = cold.compile(greek)
  check("unicode regex dialect matches cold (Greek)", vg("αβγ") === true && vg("abc") === false && vg("αβγ") === vgCold("αβγ"))

  // Custom RegExpEngine is honored by the registry and matches a cold compile
  // using the same engine (dialect injection parity).
  const calls = []
  const countingEngine = (pattern, flags) => {
    calls.push({pattern, flags})
    return new RegExp(pattern, flags)
  }
  countingEngine.code = "new RegExp"
  const reg2 = AtomicPatternRegistry.create({strict: false, code: {regExp: countingEngine}})
  const engSchema = {id: undefined, $id: "https://sem.local/engine.json", type: "string", pattern: "^[a-z]{2}$"}
  reg2.updateSync([{id: engSchema.$id, schema: engSchema}])
  const vEng = reg2.get(engSchema.$id)
  const coldEngAjv = new Ajv({strict: false, code: {regExp: countingEngine}})
  const vEngCold = coldEngAjv.compile(engSchema)
  check("custom regExp engine used with u flag", calls.some((c) => c.pattern === "^[a-z]{2}$" && c.flags === "u"), calls.slice(-3))
  check("custom engine results match cold", vEng("ab") === true && vEng("ABC") === false && vEng("ab") === vEngCold("ab"))
}

// ---------------------------------------------------------------------------
// Gate 3: state lifecycle
// ---------------------------------------------------------------------------

async function gate3Lifecycle() {
  section("Gate 3 — state lifecycle (failure / cycle / cancel / restart)")

  // --- Headline scenario: sequential-looking batch where a late bad pattern
  // must not leave earlier new rules, and old validators stay visible.
  const reg = AtomicPatternRegistry.create({strict: false})
  const oldPatterns = {}
  const oldValidators = {}
  const seed = []
  for (let i = 1; i <= 5; i++) {
    const id = `rule-${i}`
    oldPatterns[id] = {type: "string", pattern: `^old-${i}-[0-9]+$`}
    seed.push({id, schema: oldPatterns[id]})
  }
  reg.updateSync(seed)
  for (const id of Object.keys(oldPatterns)) oldValidators[id] = reg.get(id)

  let rollbackEvents = 0
  reg.on((e) => { if (e.type === "rollback") rollbackEvents++ })

  const versionBefore = reg.version
  const headlineBatch = [
    {id: "rule-1", schema: {type: "string", pattern: "^new-1-[a-z]+$"}}, // earlier good update
    {id: "rule-2", schema: {type: "string", pattern: "^new-2-[a-z]+$"}},
    {id: "rule-3", schema: {type: "string", pattern: "^new-3-[a-z]+$"}},
    {id: "rule-6", schema: {type: "string", pattern: "^brand-new$"}}, // earlier good new id
    {id: "rule-7", schema: {type: "string", pattern: "("}}, // late BAD pattern
  ]
  let headlineErr = null
  try {
    reg.updateSync(headlineBatch)
  } catch (e) {
    headlineErr = e
  }
  check("headline batch rejects with AtomicBatchError", headlineErr instanceof AtomicBatchError)
  check("error names the failing id (rule-7)", headlineErr && headlineErr.failedId === "rule-7" && headlineErr.phase === "compile", headlineErr && {failedId: headlineErr.failedId, phase: headlineErr.phase})
  check("rollback event emitted once", rollbackEvents === 1, rollbackEvents)
  check("version did not advance", reg.version === versionBefore, {before: versionBefore, after: reg.version})
  for (let i = 1; i <= 5; i++) {
    const id = `rule-${i}`
    check(`old validator ${id} is the exact previous function`, reg.get(id) === oldValidators[id])
  }
  check("rule-1 still enforces OLD dialect behavior (old-1-42 true, new-1-x false)", reg.validate("rule-1", "old-1-42") === true && reg.validate("rule-1", "new-1-abc") === false)
  check("rule-2 old behavior intact", reg.validate("rule-2", "old-2-7") === true && reg.validate("rule-2", "new-2-x") === false)
  check("earlier new id rule-6 was not published", !reg.has("rule-6") && reg.get("rule-6") === undefined)
  check("bad id rule-7 absent", !reg.has("rule-7"))
  check("published id set exactly the seed set", JSON.stringify(reg.ids().sort()) === JSON.stringify(["rule-1", "rule-2", "rule-3", "rule-4", "rule-5"]), reg.ids())
  check("raw ajv maps have no half-updated ids", !reg.ajv.schemas["rule-6"] && !reg.ajv.refs["rule-7"])

  // --- Bad SCHEMA (meta validation) in prepare phase also rolls back.
  const beforeIds = reg.ids()
  let schemaErr = null
  try {
    reg.updateSync([
      {id: "meta-bad-good", schema: {type: "string", pattern: "^ok$"}},
      {id: "meta-bad", schema: {type: 123}}, // invalid against meta-schema
    ])
  } catch (e) { schemaErr = e }
  check("invalid schema document rejected at prepare", schemaErr instanceof AtomicBatchError && schemaErr.phase === "prepare", schemaErr && schemaErr.message)
  check("prepare failure leaves registry unchanged", JSON.stringify(reg.ids().sort()) === JSON.stringify(beforeIds.sort()) && !reg.has("meta-bad-good"))

  // --- Broken reference in a batch -> atomic failure.
  let refErr = null
  try {
    reg.updateSync([
      {id: "ref-good", schema: {type: "string", pattern: "^g$"}},
      {id: "ref-broken", schema: {$id: "https://life.local/broken.json", $ref: "https://life.local/does-not-exist.json"}},
    ])
  } catch (e) { refErr = e }
  check("dangling $ref batch fails atomically", refErr instanceof AtomicBatchError && refErr.failedId === "ref-broken", refErr && refErr.message)
  check("dangling-ref failure published nothing", !reg.has("ref-good") && reg.ids().length === 5)

  // --- Cancellation: immediate abort of a big async batch.
  const cancelReg = AtomicPatternRegistry.create({strict: false})
  cancelReg.updateSync([{id: "keep", schema: {type: "string", pattern: "^keep$"}}])
  const keepV = cancelReg.get("keep")
  const big = Array.from({length: 3000}, (_, i) => ({id: `cancel-${i}`, schema: {type: "string", pattern: `^c${i}[a-z0-9]{3,12}$`}}))
  const ac = new AbortController()
  const pCancel = cancelReg.update(big, {signal: ac.signal, chunkSize: 16})
  ac.abort()
  let cancelErr = null
  try { await pCancel } catch (e) { cancelErr = e }
  check("immediate abort rejects with cancellation error", cancelErr instanceof AtomicCanceledError && cancelErr.code === "ATOMIC_BATCH_CANCELED", cancelErr)
  check("cancelled batch published zero new ids", cancelReg.ids().every((id) => id === "keep"), cancelReg.ids().slice(0, 5))
  check("old validator still visible and identical", cancelReg.get("keep") === keepV && cancelReg.validate("keep", "keep") === true)

  // --- Cancellation mid-flight via timer.
  const ac2 = new AbortController()
  const heavy = Array.from({length: 4000}, (_, i) => ({
    id: `mid-${i}`,
    schema: {type: "object", properties: {a: {type: "string", pattern: `^m${i}[a-z]{2,9}`}, b: {type: "string", pattern: `^n${i}[0-9]{2,6}`}}, additionalProperties: false},
  }))
  const pMid = cancelReg.update(heavy, {signal: ac2.signal, chunkSize: 4})
  setTimeout(() => ac2.abort(), 15)
  let midErr = null
  try { await pMid } catch (e) { midErr = e }
  check("timer-driven mid-flight cancel rejects", midErr instanceof AtomicCanceledError, midErr && midErr.message)
  check("mid-flight cancel leaves only the pre-existing id", cancelReg.ids().every((id) => id === "keep") && cancelReg.size === 1, cancelReg.size)

  // --- Already-aborted signal on sync path throws.
  const ac3 = new AbortController()
  ac3.abort()
  let preErr = null
  try { cancelReg.updateSync([{id: "x", schema: {type: "string"}}], {signal: ac3.signal}) } catch (e) { preErr = e }
  check("sync path honors pre-aborted signal", preErr instanceof AtomicCanceledError)
  check("pre-aborted sync batch published nothing", cancelReg.size === 1)

  // --- Restart: snapshot -> atomic file -> fresh process restore.
  const restartReg = AtomicPatternRegistry.create({strict: false, allErrors: true, useDefaults: true})
  restartReg.updateSync([
    {id: "svc/a", schema: {$id: "https://svc.local/a", type: "string", pattern: "^[a-z]{3}$"}},
    {id: "svc/b", schema: {$id: "https://svc.local/b", type: "object", properties: {n: {type: "integer", default: 1}}, required: ["n"]}},
    {id: "svc/cycle", schema: {$id: "https://svc.local/cycle", type: "object", properties: {self: {$ref: "https://svc.local/cycle#"}}, pattern: undefined}},
  ])
  const snapshot = restartReg.snapshot()
  const tmpDir = fs.mkdtempSync(path.join(__dirname, ".tmp-gate-"))
  const snapPath = path.join(tmpDir, "registry-snapshot.json")
  try {
    saveSnapshotSync(snapPath, snapshot)
    const onDisk = JSON.parse(fs.readFileSync(snapPath, "utf8"))
    check("snapshot file is JSON with all entries", onDisk.kind === "ajv.atomic-pattern-registry/snapshot@1" && onDisk.entries.length === 3)

    // A failed batch after snapshot must not corrupt the persisted image.
    const hashBefore = require("crypto").createHash("sha256").update(fs.readFileSync(snapPath)).digest("hex")
    try {
      restartReg.updateSync([{id: "svc/a", schema: {type: "string", pattern: "["}}])
    } catch { /* expected */ }
    const hashAfter = require("crypto").createHash("sha256").update(fs.readFileSync(snapPath)).digest("hex")
    check("failed batch does not touch the persisted snapshot", hashBefore === hashAfter)

    // In-process restart from parsed snapshot.
    const restoredInProc = AtomicPatternRegistry.restoreSync(JSON.parse(JSON.stringify(snapshot)))
    check("in-process restore has all ids", JSON.stringify(restoredInProc.ids().sort()) === JSON.stringify(["svc/a", "svc/b", "svc/cycle"]), restoredInProc.ids())
    check("restored pattern behavior identical", restoredInProc.validate("svc/a", "abc") === true && restoredInProc.validate("svc/a", "AB") === false)
    check("restored default schema compiles", (() => { const v = restoredInProc.get("svc/b"); const d = {}; v(d); return d.n === 1 })())

    // Genuine fresh-process restart via the child entry.
    const child = spawnSync(process.execPath, [__filename, "--restart-child", snapPath], {encoding: "utf8", timeout: 60000})
    check("restart child exits 0", child.status === 0, child.stderr || child.stdout)
    let childReport = null
    try { childReport = JSON.parse(child.stdout.trim().split("\n").pop()) } catch { /* ignore */ }
    check("fresh-process restore report ok", childReport && childReport.ok === true, childReport || child.stdout.slice(-500))
    check("fresh-process restore reproduces captured defaults", childReport && childReport.bDefault === 1, childReport)
  } finally {
    fs.rmSync(tmpDir, {recursive: true, force: true})
  }

  // --- Chaos: repeated mixed batches never expose a half-updated id set.
  await chaosLoop()
}

async function chaosLoop() {
  section("Gate 3b — chaos: repeated commit/rollback id-set invariants")
  const reg = AtomicPatternRegistry.create({strict: false})
  let committed = new Map() // id -> validator function
  const rounds = 24
  for (let r = 0; r < rounds; r++) {
    const batch = []
    const goodIds = []
    const n = 40
    for (let j = 0; j < n; j++) {
      const id = `chaos-${r}-${j}`
      batch.push({id, schema: {type: "string", pattern: `^ch${r}_${j}[a-z0-9]{2,8}$`}})
      goodIds.push(id)
    }
    const injectFailure = r % 2 === 0
    if (injectFailure) batch.push({id: `chaos-bad-${r}`, schema: {type: "string", pattern: "[z-"}})
    try {
      const res = reg.updateSync(batch)
      if (injectFailure) {
        check(`round ${r}: expected failure`, false)
      } else {
        for (const id of goodIds) committed.set(id, reg.get(id))
        check(`round ${r}: committed ${n} ids`, res.upserted.length === n)
      }
    } catch (e) {
      if (!injectFailure) { check(`round ${r}: unexpected failure ${e.message}`, false); continue }
      // Invariant: every previously committed validator identity remains and
      // no id from the failed batch is visible.
      let identityOk = true
      for (const [id, v] of committed) if (reg.get(id) !== v) identityOk = false
      const leaked = reg.ids().some((id) => id.startsWith(`chaos-${r}-`) || id.startsWith(`chaos-bad-${r}`))
      check(`round ${r}: rollback preserves ${committed.size} validators and leaks no ids`, identityOk && !leaked)
    }
  }
  check("final id set equals committed map", reg.ids().length === committed.size)
}

// ---------------------------------------------------------------------------
// Gate 4: compatibility
// ---------------------------------------------------------------------------

function gate4Compatibility() {
  section("Gate 4 — compatibility with stock Ajv API and semantics")
  const ajv = new Ajv({strict: false})
  const reg = AtomicPatternRegistry.forAjv(ajv)

  // Schemas added directly through the stock API remain visible to the registry.
  const directSchema = {type: "string", pattern: "^direct-[0-9]+$"}
  ajv.addSchema(directSchema, "direct-id")
  check("registry sees stock addSchema entry", reg.has("direct-id") && reg.get("direct-id") === ajv.getSchema("direct-id"))
  check("registry.validate works on stock entry", reg.validate("direct-id", "direct-7") === true && reg.validate("direct-id", "nope") === false)

  // Registry-published entries are first-class Ajv schemas.
  const regSchema = {type: "string", pattern: "^reg-[a-z]+$"}
  reg.updateSync([{id: "reg-id", schema: regSchema}])
  check("ajv.getSchema resolves registry id", typeof ajv.getSchema("reg-id") === "function")
  check("ajv.validate(string, data) works on registry id", ajv.validate("reg-id", "reg-x") === true && ajv.validate("reg-id", "REG") === false)

  // removeSchema by string keeps exact cache semantics (spec/ajv.spec.ts).
  const cacheEnv = ajv._cache.get(regSchema)
  check("registry commit populated ajv._cache with the schema env", !!cacheEnv && cacheEnv.validate === ajv.getSchema("reg-id"))
  const ret = ajv.removeSchema("reg-id")
  check("ajv.removeSchema returns the Ajv instance", ret === ajv)
  check("ajv.removeSchema deletes the schema", ajv.getSchema("reg-id") === undefined)
  check("ajv.removeSchema evicts the schema cache", !ajv._cache.get(regSchema))
  check("registry reconciles after raw removeSchema", !reg.has("reg-id") && !reg.ids().includes("reg-id"))

  // removeSchema by schema object still works.
  const objSchema = {type: "integer"}
  ajv.addSchema(objSchema)
  check("removeSchema(schemaObject) works", (ajv.removeSchema(objSchema), !ajv._cache.get(objSchema)))

  // removeSchema(RegExp) and no-arg removal preserve meta-schemas.
  reg.updateSync([{id: "pat-a", schema: {type: "string", pattern: "^a$"}}, {id: "pat-b", schema: {type: "string", pattern: "^b$"}}])
  ajv.addSchema({$id: "https://keep.local/x", type: "string"}, "keep-regex")
  ajv.removeSchema(/pat-|keep-regex/)
  check("removeSchema(RegExp) removes matching user schemas", !reg.has("pat-a") && !reg.has("pat-b") && !ajv.getSchema("keep-regex"))
  const metaId = "http://json-schema.org/draft-07/schema"
  check("meta-schema present before no-arg remove", !!ajv.getSchema(metaId))
  ajv.removeSchema()
  check("removeSchema() removes user schemas", reg.size === 0 && !ajv.getSchema("direct-id"))
  check("removeSchema() keeps meta-schemas", !!ajv.getSchema(metaId))
  check("removeSchema() does not throw on empty-ish registry", (ajv.removeSchema(), true))
  check("removeSchema unknown id is a no-op (compatible)", (ajv.removeSchema("does-not-exist"), true))

  // Error semantics of the untouched stock API are unchanged.
  let dupErr = null
  try {
    ajv.addSchema({$id: "https://dup.local", type: "string"}, "dup")
    ajv.addSchema({$id: "https://dup.local2", type: "integer"}, "dup")
  } catch (e) { dupErr = e }
  check("duplicate addSchema still throws original uniqueness error", dupErr && /schema with key or id "dup" already exists/.test(dupErr.message), dupErr && dupErr.message)

  let invalidSchemaErr = null
  try {
    ajv.addSchema({type: null}, "invalid-schema")
  } catch (e) { invalidSchemaErr = e }
  check("invalid schema addSchema still throws meta-validation error", invalidSchemaErr && /schema is invalid/.test(invalidSchemaErr.message), invalidSchemaErr && invalidSchemaErr.message.slice(0, 120))

  // Registry errors are typed but preserve the underlying cause/message.
  let regErr = null
  try {
    reg.updateSync([{id: "bad-one", schema: {type: "string", pattern: "["}}])
  } catch (e) { regErr = e }
  check("registry bad-pattern error wraps the RegExp SyntaxError", regErr instanceof AtomicBatchError && regErr.cause instanceof SyntaxError && /Invalid regular expression/.test(regErr.cause.message), regErr && regErr.cause && regErr.cause.message)

  // Public identifier normalization parity with stock Ajv across odd forms.
  // Each variant gets a fresh stock Ajv and a fresh registry so stock's
  // no-overwrite uniqueness rule cannot interfere with the matrix.
  const idVariants = ["https://n.local/schema", "https://n.local/schema/", "https://n.local/schema#", "https://n.local/schema#/", "rel-id"]
  for (const id of idVariants) {
    const stockIdAjv = new Ajv({strict: false})
    const normReg = AtomicPatternRegistry.create({strict: false})
    const schema = {type: "string", pattern: "^n$"}
    stockIdAjv.addSchema(schema, id)
    normReg.updateSync([{id, schema}])
    const stockHit = !!stockIdAjv.getSchema(id)
    const regHit = !!normReg.get(id)
    check(`identifier ${JSON.stringify(id)} resolves identically to stock (${stockHit}/${regHit})`, stockHit && regHit)
    check(`registry identifier ${JSON.stringify(id)} validates`, normReg.validate(id, "n") === true && normReg.validate(id, "no") === false)
  }
  // Explicit hash normalization parity on a bare URL query.
  const hReg = AtomicPatternRegistry.create({strict: false})
  hReg.updateSync([{id: "https://h.local/s#", schema: {type: "string", pattern: "^h$"}}])
  check("registry strips trailing '#' like normalizeId", hReg.has("https://h.local/s") && hReg.validate("https://h.local/s", "h") === true)
  const hStock = new Ajv({strict: false})
  hStock.addSchema({type: "string", pattern: "^h$"}, "https://h.local/s#")
  check("stock Ajv strips trailing '#' the same way", !!hStock.getSchema("https://h.local/s"))
}

// ---------------------------------------------------------------------------
// Fresh-process restart child entry
// ---------------------------------------------------------------------------

function restartChild(snapPath) {
  const snap = loadSnapshotFileSync(snapPath)
  const reg = AtomicPatternRegistry.restoreSync(snap)
  const report = {
    ok: true,
    ids: reg.ids().sort(),
    a: reg.validate("svc/a", "abc"),
    aBad: reg.validate("svc/a", "AB"),
    bDefault: (() => { const v = reg.get("svc/b"); const d = {}; v(d); return d.n })(),
    cycle: reg.validate("svc/cycle", {self: {}}),
  }
  process.stdout.write(JSON.stringify(report))
}

function printSummary(label) {
  console.log(`\n========================================`)
  console.log(`${label}: ${checks} checks, ${failures.length} failed`)
  if (failures.length) {
    console.error("\nFAILURES:")
    for (const f of failures) console.error(`- ${f.name}: ${typeof f.detail === "string" ? f.detail : JSON.stringify(f.detail)}`)
    process.exitCode = 1
  } else {
    console.log(`${label} OK`)
  }
}

async function runSection(section) {
  if (section === "gate1") gate1Parity()
  else if (section === "gate3") await gate3Lifecycle()
  else if (section === "gate4") gate4Compatibility()
  else throw new Error(`unknown section "${section}"`)
  printSummary(section.toUpperCase())
}

const DIRECT_SECTIONS = {
  gate1: "gate1",
  functional: "gate1",
  gate3: "gate3",
  lifecycle: "gate3",
  gate4: "gate4",
  compat: "gate4",
}

async function main() {
  const arg = process.argv[2]
  if (arg === "--restart-child") {
    restartChild(process.argv[3])
    return
  }
  if (arg === "--section") {
    await runSection(process.argv[3])
    return
  }
  if (arg && DIRECT_SECTIONS[arg]) {
    await runSection(DIRECT_SECTIONS[arg])
    return
  }

  // Default ("all"): run each gate in an isolated child process so the memory
  // footprint of the large differential compile is released before the next
  // lifecycle/compatibility section.
  const sections = ["gate1", "gate3", "gate4"]
  let failedSections = 0
  for (const section of sections) {
    console.log(`\n########## section ${section} (isolated child) ##########`)
    const r = spawnSync(process.execPath, [__filename, "--section", section], {
      stdio: "inherit",
      timeout: 420000,
    })
    if (r.error) {
      console.error(`section ${section} failed to start:`, r.error)
      failedSections++
    } else if (r.status !== 0) {
      failedSections++
      console.error(`section ${section} exited with status ${r.status}`)
    }
  }
  console.log(`\nVERIFY ${failedSections === 0 ? "OK" : "FAILED"} (${sections.length - failedSections}/${sections.length} sections passed)`)
  process.exit(failedSections ? 1 : 0)
}

main().catch((e) => {
  console.error("verifier crashed:", e)
  process.exit(2)
})
