"use strict"
/* Registry perf calibration: same simple-dense workload as calibrate-simple,
 * but driven through AtomicPatternRegistry (sync atomic path + async path). */
const path = require("path")
const {performance} = require("perf_hooks")
const {AtomicPatternRegistry} = require(path.join(__dirname, "..", "..", "dist", "registry", "atomic.js"))

const count = Number(process.argv[2] || 3000)
const perSchema = Number(process.argv[3] || 16)
const mode = process.argv[4] || "sync"

function simplePattern(i, j) {
  const cls = "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789_"
  const c1 = cls[(i + j) % cls.length]
  const c2 = cls[(i * 3 + j * 7) % cls.length]
  return `^[${c1}${c2}a-z0-9_]{${2 + (j % 8)},${10 + (j % 40)}}$`
}

function build() {
  const entries = []
  for (let i = 0; i < count; i++) {
    const properties = {}
    for (let j = 0; j < perSchema; j++) properties[`p${j}`] = {type: "string", pattern: simplePattern(i, j)}
    entries.push({id: `https://r.local/s/${i}.json`, schema: {$id: `https://r.local/s/${i}.json`, type: "object", properties, additionalProperties: false}})
  }
  return entries
}

async function main() {
  const entries = build()
  console.log(`registry perf: count=${count} patterns/schema=${perSchema} total=${count * perSchema} mode=${mode}`)
  const times = []
  for (let round = 1; round <= 3; round++) {
    if (global.gc) global.gc()
    const reg = AtomicPatternRegistry.create({strict: false})
    const t0 = performance.now()
    const res = mode === "async" ? await reg.update(entries, {chunkSize: 64}) : reg.updateSync(entries)
    const ms = performance.now() - t0
    times.push(ms)
    // sanity: all validators present and callable
    let ok = 0
    for (const [id, v] of res.validators) if (typeof v === "function" && v({p0: "abc"})) ok++
    console.log(`round ${round}: ${ms.toFixed(0)} ms (reported ${res.durationMs.toFixed(0)}) validators=${res.validators.size} sampleOk=${ok} rss=${(process.memoryUsage().rss / 1048576).toFixed(0)}MiB maxRss=${(process.resourceUsage().maxRSS / 1024).toFixed(0)}MiB`)
  }
  const sorted = [...times].sort((a, b) => a - b)
  console.log(`median=${sorted[1].toFixed(0)}ms times=${times.map((t) => t.toFixed(0)).join(",")}`)
}
main().catch((e) => { console.error(e); process.exit(1) })
