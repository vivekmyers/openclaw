import fs from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { useAutoCleanupTempDirTracker } from "../../test/helpers/temp-dir.js";
import { closeOpenClawStateDatabaseAsync } from "../state/openclaw-state-db.js";
import { recordPluginCandidateInstallOwner } from "./candidate-install-owner.js";
import { indexStoreFixture } from "./installed-plugin-index-family.test-support.js";
import { refreshPersistedInstalledPluginIndexWithReceipt as refresh } from "./installed-plugin-index-store-write.js";
import { withPluginSourceCaptureStorage } from "./plugin-source-capture-context.js";
import { computePluginLiveSourceSignature } from "./plugin-source-live-signature.js";
import { publishStartupPluginSourceSnapshots } from "./plugin-source-snapshot-boot-publisher.js";
import { createInstalledPluginIndexCandidate } from "./test-helpers/installed-plugin-index.js";

const tempDirs = useAutoCleanupTempDirTracker((cleanup) =>
  afterEach(async () => {
    await closeOpenClawStateDatabaseAsync();
    cleanup();
  }),
);

function testEnv(stateDir: string): NodeJS.ProcessEnv {
  return {
    ...process.env,
    OPENCLAW_STATE_DIR: stateDir,
    OPENCLAW_DISABLE_BUNDLED_PLUGINS: "1",
  };
}

describe("startup plugin source snapshot publisher", () => {
  it("publishes an ownerless snapshot for a path plugin, then skips it while it is present", async () => {
    const stateDir = tempDirs.make("plugin-boot-publisher");
    const env = testEnv(stateDir);
    const store = indexStoreFixture(stateDir, env);
    const rootDir = path.join(stateDir, "demo");
    fs.mkdirSync(rootDir, { recursive: true });
    await refresh({
      env,
      candidates: [createInstalledPluginIndexCandidate(rootDir)],
      installRecords: {},
      reason: "source-changed",
    });

    const first = await withPluginSourceCaptureStorage({ stateDir, placement: "state" }, () =>
      publishStartupPluginSourceSnapshots({
        plugins: [{ pluginId: "demo", rootDir, origin: "global" }],
        env,
      }),
    );
    expect(first.warnings).toEqual([]);
    expect(first.publishedPluginIds).toEqual(["demo"]);

    const snapshot = (await store.read())?.plugins.find(
      (plugin) => plugin.pluginId === "demo",
    )?.sourceSnapshot;
    expect(snapshot).toMatchObject({ formatVersion: 1 });
    expect((snapshot as { liveSourceDigest?: string }).liveSourceDigest).toBe(
      computePluginLiveSourceSignature(rootDir),
    );
    expect(fs.existsSync((snapshot as { artifact: { path: string } }).artifact.path)).toBe(true);

    const second = await withPluginSourceCaptureStorage({ stateDir, placement: "state" }, () =>
      publishStartupPluginSourceSnapshots({
        plugins: [{ pluginId: "demo", rootDir, origin: "global" }],
        env,
      }),
    );
    expect(second.publishedPluginIds).toEqual([]);
    expect(second.skippedPluginIds).toEqual(["demo"]);
    expect(second.warnings).toEqual([]);
  });

  it("skips installer-owned and unknown plugins", async () => {
    const stateDir = tempDirs.make("plugin-boot-publisher-owned");
    const env = testEnv(stateDir);
    const rootDir = path.join(stateDir, "owned");
    fs.mkdirSync(rootDir, { recursive: true });
    const candidate = recordPluginCandidateInstallOwner(
      createInstalledPluginIndexCandidate(rootDir, { id: "owned" }),
      "package-owner",
    );
    await refresh({
      env,
      candidates: [candidate],
      installRecords: {
        "package-owner": { source: "npm", spec: "owned@1.0.0", installPath: rootDir },
      },
      reason: "source-changed",
    });

    const result = await withPluginSourceCaptureStorage({ stateDir, placement: "state" }, () =>
      publishStartupPluginSourceSnapshots({
        plugins: [
          { pluginId: "owned", rootDir, origin: "global" },
          { pluginId: "missing", rootDir, origin: "global" },
        ],
        env,
      }),
    );
    expect(result.publishedPluginIds).toEqual([]);
    expect(result.skippedPluginIds).toEqual(["owned", "missing"]);
  });
});
