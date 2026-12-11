/*
 * Public entry for the atomic pattern registry.
 *
 * The class itself is also re-exported from the package entry (`ajv`), so most
 * users can write:
 *
 *   const {AtomicPatternRegistry} = require("ajv")
 *
 * This subpath entry additionally exposes Node snapshot persistence.
 */

export {
  AtomicPatternRegistry,
  AtomicSchemaRegistry,
  PatternRegistry,
  AtomicBatchError,
  AtomicCanceledError,
  ATOMIC_REGISTRY_SNAPSHOT_KIND,
} from "./atomic"
export type {
  AtomicPatternEntry,
  AtomicPatternEntriesInput,
  AtomicBatchSpec,
  AtomicBatchOptions,
  AtomicBatchResult,
  AtomicBatchPhase,
  AtomicRegistrySnapshot,
  AtomicRegistrySnapshotEntry,
  AtomicRegistrySnapshotEngineOptions,
  AtomicRegistryEvent,
  AtomicRegistryEventListener,
} from "./atomic"
export {
  saveSnapshot,
  saveSnapshotSync,
  loadSnapshotFile,
  loadSnapshotFileSync,
  serializeSnapshot,
  parseSnapshot,
  assertSnapshot,
} from "./persistence"
export type {SaveSnapshotOptions} from "./persistence"

import type {Options} from "../core"
import {AtomicPatternRegistry} from "./atomic"

// Create an atomic registry backed by a fresh full draft-7 Ajv instance.
export function createAtomicPatternRegistry(options?: Options): AtomicPatternRegistry {
  return AtomicPatternRegistry.create(options)
}
