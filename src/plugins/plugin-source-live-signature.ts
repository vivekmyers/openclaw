import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { isPluginSourceEntry, pluginSourceStatIdentity } from "./plugin-source-file.js";

/**
 * Stable fingerprint of the live (mutable) plugin source tree, used to decide whether a
 * persisted source snapshot may still be reused. Each entry contributes its
 * `dev:ino:mode:size:mtimeNs:ctimeNs` identity, so any edit, replacement, rename or chmod of a
 * source file/directory changes the digest and invalidates the snapshot. A path/bundled plugin
 * whose live source changed between boots must be recaptured rather than served stale bytes.
 *
 * Enumeration mirrors capture eligibility (node_modules, .git and update staging are excluded)
 * and never reads file contents, so the guard stays cheap relative to a full capture.
 */
export function computePluginLiveSourceSignature(rootDir: string): string {
  const lines: string[] = [];
  const visit = (directory: string, prefix: string) => {
    for (const name of fs.readdirSync(directory).toSorted()) {
      if (!isPluginSourceEntry(name)) {
        continue;
      }
      const full = path.join(directory, name);
      const relative = prefix ? `${prefix}/${name}` : name;
      const stat = fs.lstatSync(full, { bigint: true });
      const kind = stat.isSymbolicLink() ? "l" : stat.isDirectory() ? "d" : "f";
      lines.push(`${kind}\0${relative}\0${kind === "l" ? fs.readlinkSync(full) : pluginSourceStatIdentity(stat)}`);
      if (kind === "d") {
        visit(full, relative);
      }
    }
  };
  visit(rootDir, "");
  lines.sort();
  return createHash("sha256").update(lines.join("\n")).digest("hex");
}
