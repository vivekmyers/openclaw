import { hashJson } from "./installed-plugin-index-hash.js";

/**
 * Binding for a source snapshot owned by a plugin record that has no install record (path/local
 * plugins loaded from config, e.g. plugins.load.paths). Managed installs bind a snapshot to their
 * install-record revision; an ownerless plugin binds it to its plugin id and source root instead,
 * which is what a later boot re-validates (together with the live-source fingerprint).
 */
export function pluginSourceSnapshotOwnerlessBinding(pluginId: string, rootDir: string): string {
  return hashJson({ sourceSnapshotOwnerless: true, pluginId, rootDir });
}
