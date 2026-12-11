"use strict"
/* Calibrate simple-but-dense pattern workloads (many cheap patterns/schema). */
const path = require("path")
const {performance} = require("perf_hooks")
const Ajv = require(path.join(__dirname, "..", "..", "dist", "ajv.js")).Ajv

const count = Number(process.argv[2] || 3000)
const perSchema = Number(process.argv[3] || 32)

function simplePattern(i, j) {
  // Cheap, distinct, u-valid sources: bounded char classes with coordinates.
  const cls = "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789_"
  const c1 = cls[(i + j) % cls.length]
  const c2 = cls[(i * 3 + j * 7) % cls.length]
  return `^[${c1}${c2}a-z0-9_]{${2 + (j % 8)},${10 + (j % 40)}}$`
}

function build(per) {
  const entries = []
  for (let i = 0; i < count; i++) {
    const properties = {}
    for (let j = 0; j < per; j++) {
      properties[`p${j}`] = {type: "string", pattern: simplePattern(i, j)}
    }
    entries.push({
      id: `https://r.local/s/${i}.json`,
      schema: {$id: `https://r.local/s/${i}.json`, type: "object", properties, additionalProperties: false},
    })
  }
  return entries
}

const entries = build(perSchema)
const patternCount = count * perSchema
console.log(`simple workload: count=${count} patterns/schema=${perSchema} total=${patternCount}`)
for (let round = 1; round <= 3; round++) {
  if (global.gc) global.gc()
  const ajv = new Ajv({strict: false})
  const t0 = performance.now()
  for (const e of entries) {
    ajv.addSchema(e.schema, e.id)
    const v = ajv.getSchema(e.id)
    if (typeof v !== "function") throw new Error("compile failed")
  }
  const ms = performance.now() - t0
  console.log(`round ${round}: ${ms.toFixed(0)} ms  rss=${(process.memoryUsage().rss / 1048576).toFixed(0)}MiB maxRss=${(process.resourceUsage().maxRSS / 1024).toFixed(0)}MiB`)
}
