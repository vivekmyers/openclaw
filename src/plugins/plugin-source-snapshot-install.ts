import { createHash } from "node:crypto";
import {
  createPluginInstallRecordMap,
  normalizePluginInstallRecord,
  setPluginInstallRecordMapEntry,
} from "../config/plugin-install-record-map.js";
import type { PluginInstallRecord } from "../config/types.plugins.js";
import { throwSettledAggregate } from "../infra/error-graph-internal.js";
import type { PluginManifestRecord } from "./manifest-registry.types.js";
import {
  preparePluginSourceSnapshot,
  type PreparedPluginSourceSnapshot,
} from "./plugin-generation-worker.js";
import { hashJson } from "./installed-plugin-index-hash.js";
import { isManagedPluginSnapshotSource } from "./plugin-source-snapshot-options.js";
import { computePluginLiveSourceSignature } from "./plugin-source-live-signature.js";
import type { PluginSourceSnapshotPublication } from "./plugin-source-snapshot.types.js";

/** Opaque, deterministic build-resolution fact binding a snapshot to its captured source. */
export const buildResolutionDigestFor = (rootDir: string) =>
  createHash("sha256").update(`plugin-source-build:${rootDir}`).digest("hex");

export async function preparePluginInstallSourceSnapshots(params: {
  installOwner: string;
  installRecord: PluginInstallRecord;
  manifests: readonly Pick<PluginManifestRecord, "id" | "rootDir" | "origin" | "format">[];
  stateDir: string;
  assertCurrent: () => void | Promise<void>;
  assertCleanupOwned: () => void | Promise<void>;
}) {
  const prepared = new Map<string, PreparedPluginSourceSnapshot>();
  // Live-source fingerprints recorded at capture; a later source change invalidates reuse.
  const liveSourceDigests = new Map<string, string>();
  const sourceSnapshots: PluginSourceSnapshotPublication[] = [];
  const warnings: string[] = [];
  const dispose = async () => {
    const results = await Promise.allSettled(
      [...prepared.values()].map((entry) => entry.disposeAsync()),
    );
    prepared.clear();
    throwSettledAggregate(results, "Plugin source snapshot preparation cleanup failed");
  };
  try {
    delete params.installRecord.sourceSnapshotDigests;
    if (isManagedPluginSnapshotSource(params.installRecord)) {
      const digests =
        createPluginInstallRecordMap<
          NonNullable<PluginInstallRecord["sourceSnapshotDigests"]>[string]
        >();
      for (const manifest of params.manifests) {
        if (manifest.origin === "bundled" || manifest.format === "bundle") {
          continue;
        }
        await params.assertCurrent();
        const capture = await preparePluginSourceSnapshot({
          rootDir: manifest.rootDir,
          stateDir: params.stateDir,
        });
        prepared.set(manifest.id, capture);
        try {
          liveSourceDigests.set(manifest.id, computePluginLiveSourceSignature(manifest.rootDir));
        } catch {
          // A source that cannot be fingerprinted simply forgoes reuse; never fail the install.
        }
        await params.assertCurrent();
        setPluginInstallRecordMapEntry(digests, manifest.id, {
          contentDigest: capture.contentDigest,
          dependencyClosureDigest: capture.dependencyClosureDigest,
        });
      }
      if (prepared.size) {
        params.installRecord.sourceSnapshotDigests = digests;
        // Publish one immutable source generation per installer-owned plugin so a later
        // boot reuses captured bytes instead of recapturing them. A publication failure
        // only forgoes reuse; it must never fail an otherwise valid installation.
        // Hash the record exactly as the store persists it (schema-parsed, field-normalized) so the
        // published descriptor binds the same revision the index retains; hashing the raw input can
        // differ only by key order or untrimmed fields and would be rejected at publication.
        const recordedInstall =
          normalizePluginInstallRecord(params.installRecord) ?? params.installRecord;
        const installRecordHash = hashJson(recordedInstall);
        const packageIntegrity = recordedInstall.integrity ?? recordedInstall.npmIntegrity;
        for (const manifest of params.manifests) {
          const capture = prepared.get(manifest.id);
          if (!capture) {
            continue;
          }
          try {
            await params.assertCurrent();
            const descriptor = await capture.publish({
              installRecordHash,
              contentDigest: capture.contentDigest,
              dependencyClosureDigest: capture.dependencyClosureDigest,
              buildResolutionDigest: buildResolutionDigestFor(manifest.rootDir),
              liveSourceDigest: liveSourceDigests.get(manifest.id),
              ...(packageIntegrity ? { packageIntegrity } : {}),
            });
            sourceSnapshots.push({
              pluginId: manifest.id,
              installOwner: params.installOwner,
              rootDir: manifest.rootDir,
              descriptor,
            });
          } catch (error) {
            warnings.push(
              `Plugin ${manifest.id} source snapshot publication failed: ${error instanceof Error ? error.message : String(error)}`,
            );
          }
        }
      }
    }
    return { sourceSnapshots, warnings, [Symbol.asyncDispose]: dispose };
  } catch (error) {
    const failures = [error];
    try {
      await dispose();
    } catch (cleanupError) {
      failures.push(cleanupError);
    }
    if (failures.length > 1) {
      throw new AggregateError(failures, "Plugin snapshot preparation and cleanup failed", {
        cause: error,
      });
    }
    throw error;
  }
}
