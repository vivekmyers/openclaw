import fs from "node:fs";
import { resolveActivePluginInstallRoots } from "./install-root-context.js";
import { resolveInstalledPluginIndexInstallOwner } from "./installed-plugin-index-install-owner.js";
import { readCurrentInstalledPluginIndex } from "./installed-plugin-index-store.js";
import { updateInstalledPluginSourceSnapshots } from "./installed-plugin-index-store-write.js";
import { preparePluginSourceSnapshot } from "./plugin-generation-worker.js";
import { computePluginLiveSourceSignature } from "./plugin-source-live-signature.js";
import { buildResolutionDigestFor } from "./plugin-source-snapshot-install.js";
import { pluginSourceSnapshotOwnerlessBinding } from "./plugin-source-snapshot-ownerless.js";
import type { PluginSourceSnapshotPublication } from "./plugin-source-snapshot.types.js";

export type StartupPluginSnapshotCandidate = {
  pluginId: string;
  rootDir?: string;
  origin?: string;
};

export type StartupPluginSnapshotPublishResult = {
  publishedPluginIds: string[];
  skippedPluginIds: string[];
  warnings: string[];
};

const describe = (error: unknown) => (error instanceof Error ? error.message : String(error));

/**
 * Boot-time publisher for startup plugins that have no installer identity (path/local plugins from
 * plugins.load.paths). Managed installs already publish a snapshot while installing; this covers
 * everything else so a later boot can reuse the captured source instead of recapturing it. Each
 * plugin is published at most once: a plugin that already carries a snapshot is skipped, and the
 * live-source fingerprint recorded here is what the loader re-validates before any reuse.
 */
export async function publishStartupPluginSourceSnapshots(params: {
  plugins: readonly StartupPluginSnapshotCandidate[];
  env?: NodeJS.ProcessEnv;
  isStopped?: () => boolean;
}): Promise<StartupPluginSnapshotPublishResult> {
  const env = params.env ?? process.env;
  const publishedPluginIds: string[] = [];
  const skippedPluginIds: string[] = [];
  const warnings: string[] = [];
  const index = await readCurrentInstalledPluginIndex({ env }).catch(() => null);
  if (!index) {
    return { publishedPluginIds, skippedPluginIds, warnings };
  }
  const records = new Map(index.plugins.map((plugin) => [plugin.pluginId, plugin]));
  const stateDir = resolveActivePluginInstallRoots(env).stateDir;
  const publications: PluginSourceSnapshotPublication[] = [];
  for (const plugin of params.plugins) {
    if (params.isStopped?.()) {
      break;
    }
    const record = records.get(plugin.pluginId);
    const rootDir = plugin.rootDir;
    if (
      !record ||
      !rootDir ||
      record.rootDir !== rootDir ||
      Object.hasOwn(record, "sourceSnapshot") ||
      resolveInstalledPluginIndexInstallOwner(record) ||
      plugin.origin === "bundled" ||
      !fs.existsSync(rootDir)
    ) {
      skippedPluginIds.push(plugin.pluginId);
      continue;
    }
    let capture;
    try {
      capture = await preparePluginSourceSnapshot({ rootDir, stateDir });
    } catch (error) {
      warnings.push(`Plugin ${plugin.pluginId} source snapshot capture failed: ${describe(error)}`);
      continue;
    }
    try {
      const descriptor = await capture.publish({
        installRecordHash: pluginSourceSnapshotOwnerlessBinding(plugin.pluginId, rootDir),
        contentDigest: capture.contentDigest,
        dependencyClosureDigest: capture.dependencyClosureDigest,
        buildResolutionDigest: buildResolutionDigestFor(rootDir),
        liveSourceDigest: computePluginLiveSourceSignature(rootDir),
      });
      publications.push({ pluginId: plugin.pluginId, rootDir, descriptor });
    } catch (error) {
      warnings.push(
        `Plugin ${plugin.pluginId} source snapshot publication failed: ${describe(error)}`,
      );
    } finally {
      await capture.disposeAsync().catch(() => {});
    }
  }
  if (publications.length) {
    try {
      await updateInstalledPluginSourceSnapshots({ env, sourceSnapshots: publications });
      publishedPluginIds.push(...publications.map((publication) => publication.pluginId));
    } catch (error) {
      warnings.push(`Startup plugin source snapshot index update failed: ${describe(error)}`);
    }
  }
  return { publishedPluginIds, skippedPluginIds, warnings };
}
