"use strict"
const {generateEntries} = require("./workload.cjs")
const entries = generateEntries(60, {fields: 12, patternProperties: 4, nested: 2})
const t0 = process.hrtime.bigint()
let total = 0
const regexes = []
for (const e of entries) {
  const walk = (sch) => {
    if (!sch || typeof sch !== "object") return
    if (typeof sch.pattern === "string") {
      try {
        const rx = new RegExp(sch.pattern, "u")
        regexes.push(rx)
        // force native compile + exec on adversarial-ish strings
        rx.test("aaaaaaaaaaaaaaaaaaaaaaaaaaaaaa!")
        rx.test("αβγαβγ123")
        total++
      } catch (err) {
        console.log("BAD PATTERN", e.id, sch.pattern, err.message)
      }
    }
    for (const k of Object.keys(sch)) {
      const v = sch[k]
      if (v && typeof v === "object") {
        if (Array.isArray(v)) v.forEach(walk)
        else walk(v)
      }
    }
  }
  walk(e.schema)
}
const ms = Number(process.hrtime.bigint() - t0) / 1e6
console.log(`compiled+executed ${total} patterns in ${ms.toFixed(0)}ms; rss=${(process.memoryUsage().rss/1048576).toFixed(0)}MiB heap=${(process.memoryUsage().heapUsed/1048576).toFixed(0)}MiB`)
