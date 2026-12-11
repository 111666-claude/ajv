"use strict"
/* One-round calibration of dense regex workloads against stock Ajv. */
const path = require("path")
const {performance} = require("perf_hooks")
const Ajv = require(path.join(__dirname, "..", "..", "dist", "ajv.js")).Ajv
const {generateEntries} = require("./workload.cjs")

const configs = [
  {name: "light", fields: 6, patternProperties: 2, nested: 1},
  {name: "medium", fields: 12, patternProperties: 4, nested: 2},
  {name: "dense", fields: 24, patternProperties: 6, nested: 3},
]
const count = Number(process.argv[2] || 3000)

for (const cfg of configs) {
  if (global.gc) global.gc()
  const entries = generateEntries(count, cfg)
  const patternCount = entries.reduce(
    (n, e) => n + Object.keys(e.schema.properties).length + Object.keys(e.schema.patternProperties).length + cfg.nested,
    0
  )
  const ajv = new Ajv({strict: false})
  const t0 = performance.now()
  for (const entry of entries) {
    ajv.addSchema(entry.schema, entry.id)
    const v = ajv.getSchema(entry.id)
    if (typeof v !== "function") throw new Error("compile failed")
  }
  const ms = performance.now() - t0
  const rss = process.memoryUsage().rss / 1024 / 1024
  const maxRss = process.resourceUsage().maxRSS / 1024
  console.log(
    `${cfg.name.padEnd(7)} patterns=${String(patternCount).padStart(6)} compile=${ms.toFixed(0).padStart(6)}ms  rss=${rss.toFixed(0)}MiB maxRss=${maxRss.toFixed(0)}MiB`
  )
}
