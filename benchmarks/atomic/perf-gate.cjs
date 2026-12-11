"use strict"

/*
 * Gate 2 — performance & memory acceptance measurement.
 *
 * Compiles 3000 high-density regex schemas (16 distinct bounded patterns each,
 * 48,000 pattern keywords total) through AtomicPatternRegistry.
 *
 * Timing: three independent fresh Node processes each run one cold batch via
 * the public async `update()` API; the reported number is the in-process
 * wall time of the batch (module/process startup excluded). Median of the
 * three must be <= 5000 ms on the fixed WSL Linux cell.
 *
 * Memory: a dedicated child measures the high-water RSS delta caused by one
 * cold synchronous batch (ru_maxrss before vs after), must be <= 256 MiB.
 *
 * Run: node benchmarks/atomic/perf-gate.cjs [count] [density]
 * Exit 0 iff both thresholds hold. Writes artifacts/atomic-registry-gate.json.
 */

const fs = require("fs")
const path = require("path")
const {spawnSync} = require("child_process")

const ROOT = path.join(__dirname, "..", "..")
const TIME_GATE_MS = 5000
const MEM_GATE_MIB = 256

function simplePattern(i, j) {
  const cls = "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789_"
  const c1 = cls[(i + j) % cls.length]
  const c2 = cls[(i * 3 + j * 7) % cls.length]
  return `^[${c1}${c2}a-z0-9_]{${2 + (j % 8)},${10 + (j % 40)}}$`
}

function buildEntries(count, density) {
  const entries = []
  for (let i = 0; i < count; i++) {
    const properties = {}
    for (let j = 0; j < density; j++) {
      properties[`p${j}`] = {type: "string", pattern: simplePattern(i, j)}
    }
    entries.push({
      id: `https://perf.local/s/${i}.json`,
      schema: {
        $id: `https://perf.local/s/${i}.json`,
        type: "object",
        properties,
        additionalProperties: false,
      },
    })
  }
  return entries
}

function median(values) {
  const s = [...values].sort((a, b) => a - b)
  const m = Math.floor(s.length / 2)
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2
}

function lastJsonLine(stdout) {
  const lines = stdout.trim().split("\n").filter(Boolean)
  return JSON.parse(lines[lines.length - 1])
}

// --- child modes -------------------------------------------------------------

async function timeChild(count, density, mode) {
  const {AtomicPatternRegistry} = require(path.join(ROOT, "dist", "registry", "atomic.js"))
  const entries = buildEntries(count, density)
  const reg = AtomicPatternRegistry.create({strict: false})
  const t0 = process.hrtime.bigint()
  let result
  if (mode === "sync") result = reg.updateSync(entries)
  else result = await reg.update(entries, {chunkSize: 64})
  const ms = Number(process.hrtime.bigint() - t0) / 1e6
  process.stdout.write(
    JSON.stringify({
      kind: "time",
      mode,
      count,
      density,
      patterns: count * density,
      ms: Number(ms.toFixed(1)),
      reportedMs: Number(result.durationMs.toFixed(1)),
      committed: result.upserted.length,
      maxRssMiB: Number((process.resourceUsage().maxRSS / 1024).toFixed(1)),
    }) + "\n"
  )
}

function memChild(count, density) {
  const {AtomicPatternRegistry} = require(path.join(ROOT, "dist", "registry", "atomic.js"))
  const entries = buildEntries(count, density)
  const reg = AtomicPatternRegistry.create({strict: false})
  if (global.gc) global.gc()
  const baselineMaxKb = process.resourceUsage().maxRSS
  const baselineRssKb = process.memoryUsage().rss / 1024
  reg.updateSync(entries)
  const mu = process.memoryUsage()
  const peakMaxKb = process.resourceUsage().maxRSS
  process.stdout.write(
    JSON.stringify({
      kind: "mem",
      count,
      density,
      patterns: count * density,
      baselineMaxRssMiB: Number((baselineMaxKb / 1024).toFixed(1)),
      peakMaxRssMiB: Number((peakMaxKb / 1024).toFixed(1)),
      extraPeakMiB: Number(((peakMaxKb - baselineMaxKb) / 1024).toFixed(1)),
      rssAfterMiB: Number((mu.rss / 1048576).toFixed(1)),
      heapUsedMiB: Number((mu.heapUsed / 1048576).toFixed(1)),
      heapTotalMiB: Number((mu.heapTotal / 1048576).toFixed(1)),
    }) + "\n"
  )
}

async function stockChild(count, density) {
  const {Ajv} = require(path.join(ROOT, "dist", "ajv.js"))
  const entries = buildEntries(count, density)
  const ajv = new Ajv({strict: false})
  const t0 = process.hrtime.bigint()
  for (const e of entries) {
    ajv.addSchema(e.schema, e.id)
    const v = ajv.getSchema(e.id)
    if (typeof v !== "function") throw new Error("compile failed")
  }
  const ms = Number(process.hrtime.bigint() - t0) / 1e6
  process.stdout.write(JSON.stringify({kind: "stock-time", ms: Number(ms.toFixed(1)), patterns: count * density}) + "\n")
}

// --- parent ------------------------------------------------------------------

async function main() {
  const arg = process.argv[2]
  if (arg === "--time-child") {
    return timeChild(Number(process.argv[3]), Number(process.argv[4]), process.argv[5] || "async")
  }
  if (arg === "--mem-child") return memChild(Number(process.argv[3]), Number(process.argv[4]))
  if (arg === "--stock-child") return stockChild(Number(process.argv[3]), Number(process.argv[4]))

  const count = Number(arg || 3000)
  const density = Number(process.argv[3] || 16)

  console.log(`Perf gate: ${count} schemas x ${density} patterns = ${count * density} regex keywords`)
  const env = {
    ...process.env,
    // Expose gc so memory children can collect before the baseline RSS sample.
    NODE_OPTIONS: `${process.env.NODE_OPTIONS || ""} --expose-gc`.trim(),
  }

  const times = []
  for (let i = 1; i <= 3; i++) {
    const r = spawnSync(process.execPath, [__filename, "--time-child", String(count), String(density), "async"], {
      encoding: "utf8",
      timeout: 180000,
      env,
    })
    if (r.status !== 0) {
      console.error(`time child ${i} failed:\n${r.stderr || r.stdout}`)
      process.exit(2)
    }
    const report = lastJsonLine(r.stdout)
    times.push(report.ms)
    console.log(`  timing round ${i}/3 (async update): ${report.ms} ms  (batch internal ${report.reportedMs} ms, maxRSS ${report.maxRssMiB} MiB)`)
  }
  const med = median(times)

  // Two memory samples; report the conservative (larger) extra peak.
  const memReports = []
  for (let i = 1; i <= 2; i++) {
    const r = spawnSync(process.execPath, [__filename, "--mem-child", String(count), String(density)], {
      encoding: "utf8",
      timeout: 180000,
      env,
    })
    if (r.status !== 0) {
      console.error(`mem child ${i} failed:\n${r.stderr || r.stdout}`)
      process.exit(2)
    }
    const report = lastJsonLine(r.stdout)
    memReports.push(report)
    console.log(
      `  memory sample ${i}: extra peak ${report.extraPeakMiB} MiB (baseline maxRSS ${report.baselineMaxRssMiB}, peak ${report.peakMaxRssMiB}, heapUsed ${report.heapUsedMiB})`
    )
  }
  const extraPeak = Math.max(...memReports.map((m) => m.extraPeakMiB))

  // Stock comparison (single cold child) for overhead context.
  let stockMs = null
  const sr = spawnSync(process.execPath, [__filename, "--stock-child", String(count), String(density)], {
    encoding: "utf8",
    timeout: 180000,
    env,
  })
  if (sr.status === 0) {
    stockMs = lastJsonLine(sr.stdout).ms
    console.log(`  stock addSchema+getSchema cold compile (reference): ${stockMs} ms`)
  } else {
    console.warn("  stock reference child failed:", sr.stderr)
  }

  const timePass = med <= TIME_GATE_MS
  const memPass = extraPeak <= MEM_GATE_MIB
  const report = {
    generatedAt: new Date().toISOString(),
    environment: {
      platform: process.platform,
      arch: process.arch,
      node: process.version,
      cpus: require("os").cpus().length,
      loadavg: require("os").loadavg(),
    },
    workload: {count, density, patternKeywords: count * density},
    timing: {roundsMs: times, medianMs: Number(med.toFixed(1)), gateMs: TIME_GATE_MS, pass: timePass},
    memory: {samples: memReports, extraPeakMiB: extraPeak, gateMiB: MEM_GATE_MIB, pass: memPass},
    stockReferenceMs: stockMs,
    allPass: timePass && memPass,
  }

  const artifactsDir = path.join(ROOT, "artifacts")
  try {
    fs.mkdirSync(artifactsDir, {recursive: true})
    fs.writeFileSync(path.join(artifactsDir, "atomic-registry-gate.json"), JSON.stringify(report, null, 2))
  } catch (e) {
    console.warn("could not write report:", e.message)
  }

  console.log("\n================ PERF GATE ================")
  console.log(`median compile time: ${med.toFixed(1)} ms  (gate <= ${TIME_GATE_MS} ms)  -> ${timePass ? "PASS" : "FAIL"}`)
  console.log(`extra peak RSS:      ${extraPeak.toFixed(1)} MiB  (gate <= ${MEM_GATE_MIB} MiB)  -> ${memPass ? "PASS" : "FAIL"}`)
  console.log(`report: artifacts/atomic-registry-gate.json`)
  if (!report.allPass) process.exit(1)
  console.log("PERF GATE OK")
}

main().catch((e) => {
  console.error("perf gate crashed:", e)
  process.exit(2)
})
