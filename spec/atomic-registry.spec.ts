import * as assert from "assert"
import * as fs from "fs"
import * as os from "os"
import * as path from "path"
import {
  AtomicPatternRegistry,
  AtomicSchemaRegistry,
  AtomicBatchError,
  AtomicCanceledError,
  type AtomicRegistrySnapshot,
} from ".."
import Ajv from "./ajv"
import {saveSnapshotSync, loadSnapshotFileSync} from "../dist/registry/persistence"

const root = require("..") as typeof import("..")

function simplePattern(i: number, j: number): string {
  const cls = "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789_"
  const c1 = cls[(i + j) % cls.length]
  const c2 = cls[(i * 3 + j * 7) % cls.length]
  return `^[${c1}${c2}a-z0-9_]{${2 + (j % 8)},${10 + (j % 40)}}$`
}

function simpleEntries(count: number, density: number) {
  const entries: {id: string; schema: object}[] = []
  for (let i = 0; i < count; i++) {
    const properties: Record<string, object> = {}
    for (let j = 0; j < density; j++) {
      properties[`p${j}`] = {type: "string", pattern: simplePattern(i, j)}
    }
    entries.push({
      id: `https://spec.local/s/${i}.json`,
      schema: {
        $id: `https://spec.local/s/${i}.json`,
        type: "object",
        properties,
        additionalProperties: false,
      },
    })
  }
  return entries
}

describe("AtomicPatternRegistry", () => {
  it("is exported from the package entry under registry and schema-registry names", () => {
    assert.strictEqual(root.AtomicPatternRegistry, AtomicPatternRegistry)
    assert.strictEqual(root.AtomicSchemaRegistry, AtomicSchemaRegistry)
    assert.strictEqual(AtomicSchemaRegistry, AtomicPatternRegistry)
  })

  it("commits regex schemas with correct results and error paths", () => {
    const registry = AtomicPatternRegistry.create({strict: false})
    const result = registry.updateSync([
      {id: "string-rule", schema: {type: "string", pattern: "^[a-z]+$"}},
      {
        id: "nested-rule",
        schema: {
          type: "object",
          properties: {code: {type: "string", pattern: "^[0-9]{3}$"}},
          required: ["code"],
        },
      },
    ])
    assert.strictEqual(result.version, 1)
    assert.deepStrictEqual(result.upserted, ["string-rule", "nested-rule"])
    assert.deepStrictEqual(registry.ids(), ["string-rule", "nested-rule"])

    const v = registry.get<string>("string-rule")!
    assert.strictEqual(v("abc"), true)
    assert.strictEqual(v("ABC"), false)
    assert.strictEqual(v.errors?.[0].keyword, "pattern")
    assert.strictEqual(v.errors?.[0].schemaPath, "#/pattern")
    assert.deepStrictEqual(v.errors?.[0].params, {pattern: "^[a-z]+$"})

    const nv = registry.get("nested-rule")!
    assert.strictEqual(nv({code: "123"}), true)
    assert.strictEqual(nv({code: "ab"}), false)
    assert.strictEqual(nv.errors?.[0].instancePath, "/code")
    assert.strictEqual(nv.errors?.[0].schemaPath, "#/properties/code/pattern")

    assert.strictEqual(registry.validate("string-rule", "abc"), true)
    assert.throws(() => registry.validate("missing", {}), /no schema with key or ref "missing"/)
  })

  it("matches independent cold compilation on results and errors", () => {
    const registry = AtomicPatternRegistry.create({strict: false, allErrors: true})
    const schemas = [
      {$id: "https://p.local/a", type: "string", pattern: "^[A-Z][a-z]{2,}$"},
      {
        $id: "https://p.local/b",
        type: "object",
        properties: {
          x: {type: "string", pattern: "\\d{3}-\\d{4}"},
          y: {type: "integer", minimum: 1},
        },
      },
      {$id: "https://p.local/c", type: "string", pattern: "^\\p{Script=Greek}+$"},
    ]
    registry.updateSync(schemas.map((schema) => ({id: schema.$id, schema})))
    const cold = new Ajv({strict: false, allErrors: true})
    const data: unknown[] = [
      "Hello",
      "hello",
      "αβγ",
      "abc",
      {x: "123-4567", y: 2},
      {x: "12-34", y: 0},
      {},
    ]
    for (const schema of schemas) {
      const vReg = registry.get(schema.$id)!
      const vCold = cold.compile(schema)
      for (const d of data) {
        const a = vReg(JSON.parse(JSON.stringify(d)))
        const b = vCold(JSON.parse(JSON.stringify(d)))
        assert.strictEqual(a, b, `result mismatch for ${schema.$id} on ${JSON.stringify(d)}`)
        assert.deepStrictEqual(
          (vReg.errors ?? []).map((e) => [e.instancePath, e.schemaPath, e.keyword, e.params]),
          (vCold.errors ?? []).map((e) => [e.instancePath, e.schemaPath, e.keyword, e.params]),
          `error mismatch for ${schema.$id}`
        )
      }
    }
  })

  it("applies captured defaults after snapshot restore", () => {
    const registry = AtomicPatternRegistry.create({strict: false, useDefaults: true})
    registry.updateSync([
      {
        id: "with-default",
        schema: {
          type: "object",
          properties: {tone: {type: "string", pattern: "^(fast|slow)$", default: "fast"}},
        },
      },
    ])
    const snapshot = registry.snapshot()
    assert.strictEqual(snapshot.engine?.useDefaults, true)

    const restored = AtomicPatternRegistry.restoreSync(snapshot)
    const d: Record<string, unknown> = {}
    assert.strictEqual(restored.get("with-default")!(d), true)
    assert.strictEqual(d.tone, "fast")

    // Caller options override captured snapshot options.
    const restoredNoDefaults = AtomicPatternRegistry.restoreSync(snapshot, {useDefaults: false})
    const d2: Record<string, unknown> = {}
    restoredNoDefaults.get("with-default")!(d2)
    assert.strictEqual(d2.tone, undefined)
  })

  it("persists snapshots atomically and restores them from a file (restart)", () => {
    const registry = AtomicPatternRegistry.create({strict: false})
    registry.updateSync([
      {id: "file-a", schema: {type: "string", pattern: "^[a-z]{3}$"}},
      {id: "file-b", schema: {type: "object", properties: {n: {type: "integer"}}}},
    ])
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "atomic-registry-spec-"))
    const file = path.join(dir, "snapshot.json")
    try {
      saveSnapshotSync(file, registry.snapshot())
      const loaded: AtomicRegistrySnapshot = loadSnapshotFileSync(file)
      const restarted = AtomicPatternRegistry.restoreSync(loaded)
      assert.deepStrictEqual(restarted.ids().sort(), ["file-a", "file-b"])
      assert.strictEqual(restarted.validate("file-a", "abc"), true)
      assert.strictEqual(restarted.validate("file-a", "AB"), false)
      assert.strictEqual(restarted.validate("file-b", {n: 1}), true)
    } finally {
      fs.rmSync(dir, {recursive: true, force: true})
    }
  })

  it("rolls back the whole batch when a later pattern is invalid and keeps old validators", () => {
    const registry = AtomicPatternRegistry.create({strict: false})
    registry.updateSync([
      {id: "old-1", schema: {type: "string", pattern: "^old-one-[0-9]+$"}},
      {id: "old-2", schema: {type: "string", pattern: "^old-two$"}},
    ])
    const old1 = registry.get("old-1")
    const old2 = registry.get("old-2")
    const events: string[] = []
    registry.on((e) => events.push(e.type))

    const before = registry.version
    assert.throws(
      () =>
        registry.updateSync([
          {id: "old-1", schema: {type: "string", pattern: "^new-one-[a-z]+$"}},
          {id: "new-good", schema: {type: "string", pattern: "^new-good$"}},
          {id: "new-bad", schema: {type: "string", pattern: "["}},
        ]),
      AtomicBatchError
    )

    assert.strictEqual(registry.version, before)
    assert.strictEqual(registry.get("old-1"), old1)
    assert.strictEqual(registry.get("old-2"), old2)
    assert.strictEqual(registry.validate("old-1", "old-one-42"), true)
    assert.strictEqual(registry.validate("old-1", "new-one-abc"), false)
    assert.strictEqual(registry.has("new-good"), false)
    assert.strictEqual(registry.has("new-bad"), false)
    assert.deepStrictEqual(registry.ids().sort(), ["old-1", "old-2"])
    assert.deepStrictEqual(events, ["rollback"])

    try {
      registry.updateSync([{id: "x", schema: {type: "string", pattern: "["}}])
      assert.fail("expected AtomicBatchError")
    } catch (e) {
      if (!(e instanceof AtomicBatchError)) throw e
      assert.strictEqual(e.failedId, "x")
      assert.ok(e.cause instanceof SyntaxError)
    }
  })

  it("rolls back when a schema document fails meta-validation", () => {
    const registry = AtomicPatternRegistry.create({strict: false})
    registry.updateSync([{id: "keep", schema: {type: "string"}}])
    assert.throws(
      () =>
        registry.updateSync([
          {id: "ok", schema: {type: "string", pattern: "^ok$"}},
          {id: "bad-schema", schema: {type: 123} as unknown as Record<string, unknown>},
        ]),
      /schema is invalid/
    )
    assert.strictEqual(registry.has("ok"), false)
    assert.deepStrictEqual(registry.ids(), ["keep"])
  })

  it("rejects duplicate ids and conflicting upsert/remove in one batch", () => {
    const registry = AtomicPatternRegistry.create({strict: false})
    // "dup#" normalizes to "dup" via normalizeId (trailing "#" stripped).
    assert.throws(
      () =>
        registry.updateSync([
          {id: "dup", schema: {type: "string"}},
          {id: "dup#", schema: {type: "string"}},
        ]),
      /duplicate id/
    )
    assert.throws(
      () => registry.applySync({upsert: [{id: "x", schema: {type: "string"}}], remove: ["x"]}),
      /both upserted and removed/
    )
    assert.strictEqual(registry.size, 0)
  })

  it("commits recursive and mutually cyclic refs but fails atomically on dangling refs", () => {
    const registry = AtomicPatternRegistry.create({strict: false})
    const node = {
      $id: "https://cycle.local/node.json",
      type: "object",
      properties: {
        label: {type: "string", pattern: "^[a-z]+$"},
        children: {type: "array", items: {$ref: "https://cycle.local/node.json#/$defs/node"}},
      },
      $defs: {node: {type: "object", properties: {label: {type: "string", pattern: "^[a-z]+$"}}}},
    }
    const a = {
      $id: "https://cycle.local/a.json",
      type: "object",
      properties: {b: {$ref: "https://cycle.local/b.json"}},
    }
    const b = {
      $id: "https://cycle.local/b.json",
      type: "object",
      properties: {a: {$ref: "https://cycle.local/a.json"}},
    }
    const res = registry.updateSync([
      {id: node.$id, schema: node},
      {id: a.$id, schema: a},
      {id: b.$id, schema: b},
    ])
    assert.strictEqual(res.upserted.length, 3)
    assert.strictEqual(
      registry.validate(node.$id, {label: "root", children: [{label: "kid"}]}),
      true
    )
    assert.strictEqual(registry.validate(node.$id, {label: "Root"}), false)
    assert.strictEqual(registry.validate(a.$id, {b: {a: {}}}), true)

    assert.throws(
      () =>
        registry.updateSync([
          {id: "good-before-broken", schema: {type: "string", pattern: "^g$"}},
          {
            id: "broken",
            schema: {
              $id: "https://cycle.local/broken.json",
              $ref: "https://cycle.local/missing.json",
            },
          },
        ]),
      AtomicBatchError
    )
    assert.strictEqual(registry.has("good-before-broken"), false)
    assert.strictEqual(registry.size, 3)
  })

  it("cancels an async batch via AbortSignal without publishing anything", async () => {
    const registry = AtomicPatternRegistry.create({strict: false})
    registry.updateSync([{id: "keep", schema: {type: "string", pattern: "^keep$"}}])
    const keepV = registry.get("keep")
    const batch = simpleEntries(2000, 8).map((e, i) => ({id: `cancel-${i}`, schema: e.schema}))

    const controller = new AbortController()
    const promise = registry.batchUpdate(batch, {signal: controller.signal, chunkSize: 8})
    controller.abort()
    await assert.rejects(promise, (e: unknown) => e instanceof AtomicCanceledError)

    assert.strictEqual(registry.get("keep"), keepV)
    assert.strictEqual(registry.size, 1)
    assert.ok(registry.ids().every((id) => id === "keep"))

    const alreadyAborted = new AbortController()
    alreadyAborted.abort()
    assert.throws(
      () =>
        registry.updateSync([{id: "late", schema: {type: "string"}}], {
          signal: alreadyAborted.signal,
        }),
      AtomicCanceledError
    )
    assert.strictEqual(registry.size, 1)
  })

  it("supports replaceAll, removeMany and event subscription", async () => {
    const registry = AtomicPatternRegistry.create({strict: false})
    registry.updateSync([
      {id: "a", schema: {type: "string", pattern: "^a$"}},
      {id: "b", schema: {type: "string", pattern: "^b$"}},
      {id: "c", schema: {type: "string", pattern: "^c$"}},
    ])
    const events: string[] = []
    const unsubscribe = registry.on((e) => events.push(e.type))

    // replaceAll keeps only the new set: b is replaced, a/c removed atomically.
    const replaced = await registry.replaceAll([
      {id: "b", schema: {type: "string", pattern: "^B$"}},
      {id: "d", schema: {type: "string", pattern: "^d$"}},
    ])
    assert.deepStrictEqual(replaced.upserted.sort(), ["b", "d"])
    assert.deepStrictEqual(replaced.removed, ["a", "c"])
    assert.deepStrictEqual(registry.ids().sort(), ["b", "d"])
    assert.strictEqual(registry.validate("b", "B"), true)
    assert.strictEqual(registry.validate("b", "b"), false)

    const removed = await registry.removeMany(["d"])
    assert.deepStrictEqual(removed.removed, ["d"])
    assert.deepStrictEqual(registry.ids(), ["b"])
    unsubscribe()
    assert.ok(events.includes("commit"))
  })

  it("serializes concurrent async batches so overlay transactions never nest", async () => {
    const registry = AtomicPatternRegistry.create({strict: false})
    const batch1 = Array.from({length: 200}, (_, i) => ({
      id: `c1-${i}`,
      schema: {type: "string", pattern: `^a${i}[a-z]{2}$`},
    }))
    const batch2 = Array.from({length: 200}, (_, i) => ({
      id: `c2-${i}`,
      schema: {type: "string", pattern: `^b${i}[a-z]{2}$`},
    }))
    const [r1, r2] = await Promise.all([
      registry.update(batch1, {chunkSize: 7}),
      registry.update(batch2, {chunkSize: 7}),
    ])
    assert.strictEqual(r1.upserted.length, 200)
    assert.strictEqual(r2.upserted.length, 200)
    assert.strictEqual(registry.size, 400)
    assert.strictEqual(registry.validate("c1-0", "a0ab"), true)
    assert.strictEqual(registry.validate("c1-199", "a199xy"), true)
    assert.strictEqual(registry.validate("c2-0", "b0ab"), true)
    assert.strictEqual(registry.validate("c2-199", "b199xy"), true)
    // The published engine maps hold the committed envs/validators directly.
    assert.strictEqual(registry.ajv.schemas["c1-0"]?.validate, registry.get("c1-0"))
    assert.strictEqual(registry.ajv.schemas["c2-199"]?.validate, registry.get("c2-199"))
  })

  it("stays compatible with a stock Ajv instance and its removeSchema semantics", () => {
    const ajv = new Ajv({strict: false})
    const registry = AtomicPatternRegistry.forAjv(ajv)

    const direct = {type: "string", pattern: "^direct-[0-9]+$"}
    ajv.addSchema(direct, "direct")
    assert.strictEqual(registry.get("direct"), ajv.getSchema("direct"))
    assert.strictEqual(registry.validate("direct", "direct-3"), true)

    const owned = {type: "string", pattern: "^owned$"}
    registry.updateSync([{id: "owned", schema: owned}])
    assert.strictEqual(ajv.validate("owned", "owned"), true)

    assert.strictEqual(ajv.removeSchema("owned"), ajv)
    assert.strictEqual(ajv.getSchema("owned"), undefined)
    // @ts-expect-error _cache is a private implementation map
    assert.strictEqual(ajv._cache.get(owned), undefined)
    assert.strictEqual(registry.has("owned"), false)

    // RegExp and no-arg removal keep meta-schemas; the stock-added "direct"
    // schema is unrelated to /rx-/ and must survive the regex removal.
    registry.updateSync([
      {id: "rx-1", schema: {type: "string"}},
      {id: "rx-2", schema: {type: "string"}},
    ])
    ajv.removeSchema(/rx-/)
    assert.strictEqual(registry.has("rx-1"), false)
    assert.strictEqual(registry.has("rx-2"), false)
    assert.strictEqual(registry.has("direct"), true)
    assert.ok(ajv.getSchema("http://json-schema.org/draft-07/schema"))
    ajv.removeSchema()
    assert.strictEqual(registry.size, 0)
    assert.ok(ajv.getSchema("http://json-schema.org/draft-07/schema"))

    // Untouched uniqueness error semantics.
    assert.throws(() => {
      ajv.addSchema({$id: "https://dup/x"}, "dup")
      ajv.addSchema({$id: "https://dup/y"}, "dup")
    }, /schema with key or id "dup" already exists/)
  })

  it("keeps a 400-schema dense batch functionally identical to cold compile", () => {
    const entries = simpleEntries(400, 12)
    const registry = AtomicPatternRegistry.create({strict: false})
    const result = registry.updateSync(entries)
    assert.strictEqual(result.upserted.length, 400)
    const cold = new Ajv({strict: false})
    for (const entry of entries) {
      const vReg = registry.get(entry.id)!
      const vCold = cold.compile(entry.schema)
      const data = {p0: "abc", p1: "AB12", p2: "", p3: "zzz99"}
      assert.strictEqual(vReg(data), vCold(data), `parity at ${entry.id}`)
    }
  })
})
