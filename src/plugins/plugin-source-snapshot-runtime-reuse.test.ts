import { afterAll, afterEach, expect, it, vi } from "vitest";
import { loadOpenClawPluginsAsync } from "./loader.js";
import {
  cleanupPluginLoaderFixturesForTest,
  makePluginLoaderTempDir,
  resetPluginLoaderTestStateForTest,
  useNoBundledPlugins,
  writePlugin,
} from "./loader.test-fixtures.js";
import { createPluginCache, withPluginCache } from "./plugin-cache.js";
import * as preparation from "./plugin-generation-worker.js";
import { preparePluginSourceSnapshot } from "./plugin-generation-worker.js";
import { withPluginSourceCaptureStorage } from "./plugin-source-capture-context.js";
import type { PluginSourceSnapshotDescriptor } from "./plugin-source-snapshot.types.js";

afterEach(() => {
  vi.restoreAllMocks();
  resetPluginLoaderTestStateForTest();
});
afterAll(cleanupPluginLoaderFixturesForTest);

async function publishSnapshot(stateDir: string, rootDir: string) {
  return await withPluginSourceCaptureStorage({ stateDir, placement: "state" }, async () => {
    const snapshot = await preparePluginSourceSnapshot({ stateDir, rootDir });
    try {
      const descriptor: PluginSourceSnapshotDescriptor = {
        ...(await snapshot.publish({
          installRecordHash: "runtime-reuse",
          contentDigest: snapshot.contentDigest,
          dependencyClosureDigest: snapshot.dependencyClosureDigest,
          buildResolutionDigest: "runtime-reuse",
        })),
        installedRevision: 1,
      };
      return descriptor;
    } finally {
      await snapshot.disposeAsync();
    }
  });
}

function reuseOptions(pluginId: string, file: string) {
  return {
    config: {
      plugins: {
        allow: [pluginId],
        load: { paths: [file] },
        slots: { memory: "none" },
      },
    },
  };
}

it("feeds a persisted source snapshot into preparation so the loader reuses it", async () => {
  useNoBundledPlugins();
  const plugin = writePlugin({
    id: "reuse-external",
    registration: 'api.registerProvider({ id: "reuse", label: "Reuse", auth: [] });',
  });
  const stateDir = makePluginLoaderTempDir();
  const descriptor = await publishSnapshot(stateDir, plugin.dir);
  const seen: Array<Parameters<typeof preparation.preparePluginGenerationArtifact>[0]> = [];
  const prepare = preparation.preparePluginGenerationArtifact;
  vi.spyOn(preparation, "preparePluginGenerationArtifact").mockImplementation(async (params) => {
    seen.push(params);
    return await prepare(params);
  });
  await using cache = createPluginCache();
  const registry = await withPluginSourceCaptureStorage({ stateDir, placement: "state" }, () =>
    withPluginCache(cache, () =>
      loadOpenClawPluginsAsync({
        ...reuseOptions(plugin.id, plugin.file),
        activate: false,
        runtimeSourceSnapshots: { stateDir, byPluginId: { [plugin.id]: descriptor } },
      }),
    ),
  );
  expect(registry.plugins.find(({ id }) => id === plugin.id)?.status).toBe("loaded");
  const reused = seen.find((params) => params.sourceSnapshot !== undefined);
  expect(reused?.sourceSnapshot?.descriptor.artifact.path).toBe(descriptor.artifact.path);
  expect(reused?.sourceSnapshot?.stateDir).toBe(stateDir);
});

it("falls back to a fresh capture when the persisted snapshot is unusable", async () => {
  useNoBundledPlugins();
  const plugin = writePlugin({
    id: "reuse-fallback",
    registration: 'api.registerProvider({ id: "fallback", label: "Fallback", auth: [] });',
  });
  const stateDir = makePluginLoaderTempDir();
  const descriptor = await publishSnapshot(stateDir, plugin.dir);
  const broken: PluginSourceSnapshotDescriptor = {
    ...descriptor,
    artifact: { ...descriptor.artifact, path: `${descriptor.artifact.path}-missing` },
  };
  await using cache = createPluginCache();
  const registry = await withPluginSourceCaptureStorage({ stateDir, placement: "state" }, () =>
    withPluginCache(cache, () =>
      loadOpenClawPluginsAsync({
        ...reuseOptions(plugin.id, plugin.file),
        activate: false,
        runtimeSourceSnapshots: { stateDir, byPluginId: { [plugin.id]: broken } },
      }),
    ),
  );
  expect(registry.plugins.find(({ id }) => id === plugin.id)?.status).toBe("loaded");
});
