"use strict"

/*
 * Baseline measurement: stock Ajv cold-compiling the dense regex workload
 * the way a hand-rolled per-schema registry would (addSchema + getSchema,
 * i.e. compile every schema eagerly). Three fresh Ajv instances -> median.
 *
 * Run: node --expose-gc benchmarks/atomic/baseline.cjs
 */
const path = require("path")
const {performance} = require("perf_hooks")
const Ajv = require(path.join(__dirname, "..", "..", "dist", "ajv.js")).Ajv
const {generateEntries} = require("./workload.cjs")

function median(values) {
  const sorted = [...values].sort((a, b) => a - b)
  const mid = Math.floor(sorted.length / 2)
  return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2
}

function rssMiB() {
  return process.memoryUsage().rss / 1024 / 1024
}
function maxRssMiB() {
  // ru_maxrss is reported in kilobytes on Linux.
  return process.resourceUsage().maxRSS / 1024
}

function runRound(entries) {
  if (global.gc) global.gc()
  const rssBefore = rssMiB()
  const maxBefore = maxRssMiB()
  const ajv = new Ajv({strict: false})
  const t0 = performance.now()
  for (const entry of entries) {
    ajv.addSchema(entry.schema, entry.id)
    const v = ajv.getSchema(entry.id)
    if (typeof v !== "function") throw new Error(`failed to compile ${entry.id}`)
  }
  const ms = performance.now() - t0
  // Touch every validator once so compilation is genuinely usable.
  let checks = 0
  for (const entry of entries.slice(0, 50)) {
    const v = ajv.getSchema(entry.id)
    checks += v(entry.schema ? probeInstance(entry) : {}) ? 1 : 0
  }
  return {ms, rssBefore, rssAfter: rssMiB(), maxRssAfter: maxRssMiB(), maxExtra: maxRssMiB() - maxBefore, checks, ajv}
}

function probeInstance(entry) {
  // Minimal valid-ish instance; exact parity is checked by the verifier.
  const props = entry.schema.properties
  const data = {items_list: []}
  for (const name of Object.keys(props).slice(0, 4)) data[name] = "abc"
  return data
}

function main() {
  const count = Number(process.argv[2] || 3000)
  const rounds = Number(process.argv[3] || 3)
  const entries = generateEntries(count)
  const patternCount = entries.reduce((n, e) => {
    const p = e.schema.properties
    return n + Object.keys(p).length + Object.keys(e.schema.patternProperties).length + 3
  }, 0)
  // Warmup module/JIT? First round is a cold Ajv but V8 already warmed on require.
  const results = []
  for (let r = 0; r < rounds; r++) {
    const res = runRound(entries)
    results.push({ms: Number(res.ms.toFixed(1)), maxRssMiB: Number(res.maxRssAfter.toFixed(1)), maxExtraMiB: Number(res.maxExtra.toFixed(1)), rssAfterMiB: Number(res.rssAfter.toFixed(1))})
    console.log(`round ${r + 1}/${rounds}: ${res.ms.toFixed(1)} ms  maxRSS=${res.maxRssAfter.toFixed(1)} MiB  maxRSS delta=${res.maxExtra.toFixed(1)} MiB  rss=${res.rssAfter.toFixed(1)} MiB`)
  }
  const times = results.map((r) => r.ms)
  console.log(JSON.stringify({kind: "stock-ajv-addSchema-getSchema", count, patternCount, rounds, times, medianMs: Number(median(times).toFixed(1)), gateMs: 5000, maxRssMiB: Math.max(...results.map((r) => r.maxRssMiB)), maxExtraMiB: Math.max(...results.map((r) => r.maxExtraMiB))}, null, 2))
}

main()
