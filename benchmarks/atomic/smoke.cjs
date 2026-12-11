"use strict"
const path = require("path")
const {AtomicPatternRegistry, AtomicBatchError} = require(path.join(__dirname, "..", "..", "dist", "registry", "atomic.js"))

async function main() {
  const reg = AtomicPatternRegistry.create({strict: false})
  const r = await reg.update([
    {id: "r1", schema: {type: "string", pattern: "^[a-z]+$"}},
    {id: "r2", schema: {type: "object", properties: {x: {type: "string", pattern: "^[0-9]{3}$"}}, required: ["x"]}},
  ])
  console.log("commit version", r.version, "ids", reg.ids(), "ms", r.durationMs.toFixed(2))
  const v1 = reg.get("r1")
  console.log("r1 abc:", v1("abc"), "r1 ABC:", v1("ABC"), "errors:", JSON.stringify(v1.errors))
  const v2 = reg.get("r2")
  console.log("r2 good:", v2({x: "123"}), "bad:", v2({x: "ab"}), "errors:", JSON.stringify(v2.errors))

  // Bad pattern later in batch -> atomic rollback, old validator stays.
  const oldV = reg.get("r1")
  const oldV2 = reg.get("r2")
  try {
    await reg.batchUpdate([
      {id: "r1", schema: {type: "string", pattern: "^[A-Z]+$"}}, // would be new rule
      {id: "bad", schema: {type: "string", pattern: "["}}, // invalid under u? "[" is SyntaxError
    ])
    console.log("ERROR: batch should have failed")
  } catch (e) {
    console.log("bad batch rejected:", e.name, e.code, e.failedId, "| cause:", e.cause && e.cause.message)
  }
  console.log("r1 still old validator:", reg.get("r1") === oldV, "validate abc:", reg.validate("r1", "abc"), "validate ABC:", reg.validate("r1", "ABC"))
  console.log("r2 intact:", reg.get("r2") === oldV2, "bad id absent:", !reg.has("bad"), "ids:", reg.ids())

  // Cancel immediately.
  const ac = new AbortController()
  const p = reg.update(Array.from({length: 500}, (_, i) => ({id: `c${i}`, schema: {type: "string", pattern: `^p${i}[a-z]{2,9}$`}})), {signal: ac.signal, chunkSize: 8})
  ac.abort()
  try {
    await p
    console.log("ERROR: cancel should reject")
  } catch (e) {
    console.log("cancel rejected:", e.name, e.code)
  }
  console.log("canceled ids absent:", reg.ids().filter((i) => i.startsWith("c")).length === 0, "size:", reg.size)

  // Snapshot + restore in a fresh registry (restart).
  const snap = reg.snapshot()
  const json = JSON.stringify(snap)
  const restored = await AtomicPatternRegistry.restore(JSON.parse(json))
  console.log("restored ids:", restored.ids().sort())
  console.log("restored r1 abc:", restored.validate("r1", "abc"), "ABC:", restored.validate("r1", "ABC"))
  console.log("SMOKE OK")
}

main().catch((e) => { console.error("SMOKE FAIL", e); process.exit(1) })
