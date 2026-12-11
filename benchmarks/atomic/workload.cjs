"use strict"

/*
 * Shared workload for the atomic pattern registry acceptance gates.
 *
 * Generates `count` independent, high-density JSON Schemas that exercise the
 * `pattern` keyword (and `patternProperties` / nested pattern fields) with
 * deterministic, distinct, valid JavaScript regular expressions compiled with
 * Ajv's default `u` dialect.
 *
 * This file is plain CommonJS so it can be required by benchmark / verification
 * scripts against the built `dist/` without a TypeScript toolchain.
 */

// Deterministic PRNG so every measurement run compiles the exact same schemas.
function mulberry32(seed) {
  let a = seed >>> 0
  return function random() {
    a |= 0
    a = (a + 0x6d2b79f5) | 0
    let t = Math.imul(a ^ (a >>> 15), 1 | a)
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

// Regex blocks that are valid under the `u` flag and safe against backtracking.
const BLOCKS = [
  "[A-Z][a-z]{2,10}",
  "[0-9]{4}(?:-[0-9]{2}){2}",
  "[\\w-]+@[\\w-]+\\.[a-z]{2,4}",
  "(?=.*[A-Z])(?=.*[0-9])[A-Za-z0-9]{8,32}",
  "(?:https?://)?[a-z0-9-]+(?:\\.[a-z]{2,})+",
  "\\d{3,4}[ -]?\\d{3,4}[ -]?\\d{4}",
  "[+-]?\\d+(?:\\.\\d{1,4})?",
  "(?:[01]\\d|2[0-3]):[0-5]\\d(?::[0-5]\\d)?",
  "[\\u0041-\\u005a]{3,}",
  "(?:foo|bar|baz|qux)_[a-z0-9]{4,12}",
  "[^\\s]{6,20}",
  "[a-z]+(?:-[a-z]+){1,5}",
  "(?:[A-Z0-9]{2}-){2,4}[A-Z0-9]{2}",
  "[a-fA-F0-9]{8}-[a-fA-F0-9]{4}-[a-fA-F0-9]{4}",
  "(?i)^[a-z0-9._%+-]+$", // invalid under `u`? inline (?i) is NOT supported -> excluded below
]

// Blocks known to be valid with the `u` flag (the last one is kept out of the
// pool deliberately; see the bad-pattern lifecycle tests instead).
const U_SAFE_BLOCKS = BLOCKS.slice(0, 14)

function makePattern(rand, i, j) {
  const parts = []
  const blockCount = 2 + Math.floor(rand() * 2) // 2..3 blocks
  for (let k = 0; k < blockCount; k++) {
    const b = U_SAFE_BLOCKS[Math.floor(rand() * U_SAFE_BLOCKS.length)]
    parts.push(b)
  }
  // Vary anchors/separators per field so sources stay distinct and dense.
  const sep = rand() < 0.5 ? "" : rand() < 0.5 ? "-" : "_"
  let body = parts.join(sep)
  if (rand() < 0.35) body = `(?:${body})`
  const leading = rand() < 0.7 ? "^" : ""
  const trailing = rand() < 0.7 ? "$" : ""
  // Embed the schema/field coordinates so every pattern source is unique.
  const tag = `(?:s${i}f${j})?`
  return `${leading}${tag}${body}${trailing}`
}

/**
 * @param {number} count number of root schemas (gate default 3000)
 * @param {object} [opts]
 * @param {number} [opts.fields=24] pattern-bearing string properties per schema
 * @param {number} [opts.patternProperties=6] patternProperties entries per schema
 * @param {number} [opts.nested=3] pattern fields inside the nested item object
 * @returns {Array<{id:string, schema:object}>}
 */
function generateEntries(count = 3000, opts = {}) {
  const fields = opts.fields ?? 24
  const patternProperties = opts.patternProperties ?? 6
  const nested = opts.nested ?? 3
  const entries = new Array(count)
  for (let i = 0; i < count; i++) {
    const rand = mulberry32(0x9e3779b9 ^ Math.imul(i + 1, 2654435761))
    const properties = {}
    const required = []
    for (let j = 0; j < fields; j++) {
      const name = `f_${i}_${j}`
      properties[name] = {type: "string", pattern: makePattern(rand, i, j)}
      if (j % 3 === 0) required.push(name)
    }
    const pp = {}
    for (let j = 0; j < patternProperties; j++) {
      pp[`^pp_${i}_${j}_[a-z]+$`] = {
        type: "string",
        minLength: 1,
        pattern: makePattern(rand, i, 100 + j),
      }
    }
    const itemProps = {}
    for (let j = 0; j < nested; j++) {
      itemProps[`n_${j}`] = {type: "string", pattern: makePattern(rand, i, 200 + j)}
    }
    properties.items_list = {
      type: "array",
      items: {
        type: "object",
        properties: itemProps,
        required: Object.keys(itemProps),
      },
    }
    entries[i] = {
      id: `https://registry.local/regex-schemas/schema-${i}.json`,
      schema: {
        $id: `https://registry.local/regex-schemas/schema-${i}.json`,
        title: `dense regex schema ${i}`,
        type: "object",
        properties,
        patternProperties: pp,
        required: [...required, "items_list"],
        additionalProperties: false,
      },
    }
  }
  return entries
}

/**
 * Deterministic valid/invalid data probes for parity checks. Every schema gets
 * a handful of strings; the oracle compares registry validators against
 * independently cold-compiled Ajv validators.
 */
function probeData(entry, rand) {
  const i = Number(entry.id.match(/schema-(\d+)\.json/)[1])
  const good = {}
  const bad = {}
  const propNames = Object.keys(entry.schema.properties).filter((n) => n.startsWith("f_"))
  for (const name of propNames) {
    const sch = entry.schema.properties[name]
    // A string that matches the pattern's "coordinate tag" prefix and a generic
    // token; whether it matches depends on the generated regex, so the parity
    // oracle (not this generator) decides expected results.
    const value = rand() < 0.5 ? `s${i}f${propNames.indexOf(name)}` : `ABC-12345_xy`
    good[name] = value
    bad[name] = rand() < 0.5 ? "" : `!!!not-a-token/${i}`
  }
  good.items_list = [
    {n_0: "Abc_123", n_1: "2024-01-02", n_2: "FOO_bar"},
    {n_0: "ZZ9", n_1: "12:30:00", n_2: "baz_x"},
  ]
  bad.items_list = [{n_0: "!!!", n_1: "nope", n_2: "???"}]
  return {good, bad}
}

function makeProbeRng(seed) {
  return mulberry32(seed)
}

module.exports = {generateEntries, probeData, makeProbeRng, mulberry32, U_SAFE_BLOCKS}
