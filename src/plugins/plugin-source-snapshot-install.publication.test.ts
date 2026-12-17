import fs from "node:fs";
import path from "node:path";
import { afterEach, expect, it } from "vitest";
import { useAutoCleanupTempDirTracker } from "../../test/helpers/temp-dir.js";
import type { PluginInstallRecord } from "../config/types.plugins.js";
import { createPluginCache, withPluginCache } from "./plugin-cache.js";
import { withPluginLifecycleLeaseAsync } from "./plugin-lifecycle-lease.js";
import { withPluginSourceCaptureStorage } from "./plugin-source-capture-context.js";
import { preparePluginInstallSourceSnapshots } from "./plugin-source-snapshot-install.js";

const temp = useAutoCleanupTempDirTracker(afterEach);

it("publishes a reusable source snapshot for a managed install", async () => {
  const stateDir = fs.realpathSync(temp.make("plugin-install-snapshot-"));
  const rootDir = path.join(stateDir, "source");
  fs.mkdirSync(rootDir);
  fs.writeFileSync(
    path.join(rootDir, "package.json"),
    JSON.stringify({ name: "fixture", type: "module" }),
  );
  fs.writeFileSync(path.join(rootDir, "index.js"), "export const value = 7;");
  const env = { ...process.env, OPENCLAW_STATE_DIR: stateDir };
  const installRecord: PluginInstallRecord = {
    source: "npm",
    installPath: rootDir,
    spec: "fixture@1.0.0",
    integrity: "sha512-abc",
  };
  const snapshots = await withPluginSourceCaptureStorage(
    { stateDir, placement: "state" },
    () =>
      withPluginLifecycleLeaseAsync({ env }, (lease) =>
        withPluginCache(createPluginCache(), () =>
          preparePluginInstallSourceSnapshots({
            installOwner: "fixture",
            installRecord,
            manifests: [{ id: "fixture", rootDir, origin: "global", format: "openclaw" }],
            stateDir,
            assertCurrent: () => lease.assertOwned(),
            assertCleanupOwned: () => lease.assertOwned(),
          }),
        ),
      ),
  );
  try {
    expect(snapshots.warnings).toEqual([]);
    expect(snapshots.sourceSnapshots.map((entry) => entry.pluginId)).toEqual(["fixture"]);
    const descriptor = snapshots.sourceSnapshots[0]!.descriptor;
    expect(fs.existsSync(descriptor.artifact.path)).toBe(true);
    expect(descriptor.artifact.path.startsWith(stateDir)).toBe(true);
    expect(installRecord.sourceSnapshotDigests?.fixture?.contentDigest).toBe(descriptor.contentDigest);
    expect(descriptor.liveSourceDigest).toMatch(/^[a-f0-9]{64}$/);
  } finally {
    await snapshots[Symbol.asyncDispose]();
  }
});
