/*
 * Node-only snapshot persistence for AtomicPatternRegistry.
 *
 * Writes are atomic at the filesystem level: the JSON is written to a
 * temporary file in the same directory and renamed over the target, so a
 * restarted process can never read a partially written registry snapshot.
 * This module is intentionally not re-exported from the isomorphic package
 * entry (`lib/ajv.ts`) so browser/rollup builds do not pull in node:fs.
 */

import {writeFile, readFile, rename, rm} from "node:fs/promises"
import {writeFileSync, readFileSync, renameSync, rmSync} from "node:fs"
import {dirname, join} from "node:path"
import {randomUUID} from "node:crypto"
import {ATOMIC_REGISTRY_SNAPSHOT_KIND, type AtomicRegistrySnapshot} from "./atomic"

export interface SaveSnapshotOptions {
  // Pretty-print JSON (default true).
  pretty?: boolean
}

// Validate the snapshot shape before persisting/restoring.
export function assertSnapshot(value: unknown): asserts value is AtomicRegistrySnapshot {
  if (!value || typeof value !== "object") {
    throw new Error("atomic registry snapshot must be an object")
  }
  const snap = value as Partial<AtomicRegistrySnapshot>
  if (snap.kind !== ATOMIC_REGISTRY_SNAPSHOT_KIND || snap.version !== 1) {
    throw new Error(`unsupported atomic registry snapshot kind/version: ${String(snap.kind)}`)
  }
  if (!Array.isArray(snap.entries)) {
    throw new Error("atomic registry snapshot must contain an entries array")
  }
  for (const entry of snap.entries) {
    if (!entry || typeof entry.id !== "string" || entry.schema === undefined) {
      throw new Error("atomic registry snapshot contains a malformed entry")
    }
  }
}

// Serialize a snapshot to a JSON string.
export function serializeSnapshot(snapshot: AtomicRegistrySnapshot, pretty = true): string {
  return JSON.stringify(snapshot, null, pretty ? 2 : 0)
}

// Parse and validate a snapshot JSON string.
export function parseSnapshot(json: string): AtomicRegistrySnapshot {
  const value: unknown = JSON.parse(json)
  assertSnapshot(value)
  return value
}

// Persist a snapshot atomically to `filePath` (temp file + rename).
// The previous file (if any) remains readable until the rename completes.
export async function saveSnapshot(
  filePath: string,
  snapshot: AtomicRegistrySnapshot,
  options: SaveSnapshotOptions = {}
): Promise<void> {
  assertSnapshot(snapshot)
  const json = serializeSnapshot(snapshot, options.pretty ?? true)
  const tmpPath = join(dirname(filePath), `.${randomUUID()}.atomic-registry.tmp`)
  try {
    await writeFile(tmpPath, json, "utf8")
    await rename(tmpPath, filePath)
  } catch (err) {
    await rm(tmpPath, {force: true}).catch(() => undefined)
    throw err
  }
}

// Load and validate a snapshot file written by {@link saveSnapshot}.
export async function loadSnapshotFile(filePath: string): Promise<AtomicRegistrySnapshot> {
  const json = await readFile(filePath, "utf8")
  return parseSnapshot(json)
}

// Synchronous persistence variants for CLI/benchmark scripts.
export function saveSnapshotSync(
  filePath: string,
  snapshot: AtomicRegistrySnapshot,
  options: SaveSnapshotOptions = {}
): void {
  assertSnapshot(snapshot)
  const json = serializeSnapshot(snapshot, options.pretty ?? true)
  const tmpPath = join(dirname(filePath), `.${randomUUID()}.atomic-registry.tmp`)
  try {
    writeFileSync(tmpPath, json, "utf8")
    renameSync(tmpPath, filePath)
  } catch (err) {
    rmSync(tmpPath, {force: true})
    throw err
  }
}

export function loadSnapshotFileSync(filePath: string): AtomicRegistrySnapshot {
  return parseSnapshot(readFileSync(filePath, "utf8"))
}
