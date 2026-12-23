import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { formatSqliteSessionFileMarker } from "../config/sessions/legacy-sqlite-marker.js";
import {
  closeOpenClawAgentDatabasesForTest,
  openOpenClawAgentDatabase,
} from "../state/openclaw-agent-db.js";
import { ensureSessionUsageTables } from "../state/openclaw-agent-session-usage-schema.js";
import { adoptSessionUsageSourceForWrite } from "./session-cost-usage-partitions.worker.js";

const tempDirs: string[] = [];

afterEach(() => {
  closeOpenClawAgentDatabasesForTest();
  for (const tempDir of tempDirs.splice(0)) {
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
});

const SESSION_ID = "0f0f0f0f-1111-2222-3333-444444444444";
const AGENT_ID = "main";

function openUsageDatabase() {
  const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), "openclaw-usage-source-identity-"));
  tempDirs.push(stateDir);
  const { db } = openOpenClawAgentDatabase({
    agentId: AGENT_ID,
    env: { OPENCLAW_STATE_DIR: stateDir },
  });
  ensureSessionUsageTables(db);
  return db;
}

function markerAt(storePath: string): string {
  return formatSqliteSessionFileMarker({ agentId: AGENT_ID, sessionId: SESSION_ID, storePath });
}

function insertSource(
  db: ReturnType<typeof openUsageDatabase>,
  rollupKey: string,
  sessionId: string | null,
): void {
  db.prepare(
    "INSERT INTO session_usage_sources (rollup_key, pricing_fingerprint, rollup_updated_at, session_id) VALUES (?, ?, ?, ?)",
  ).run(rollupKey, "unpriced", 1, sessionId);
}

describe("usage source identity", () => {
  it("continues the session's existing source when its store path moves", () => {
    const db = openUsageDatabase();
    const before = markerAt("/agents/main/agent/openclaw-agent.sqlite");
    const after = markerAt("/offloads/agents/main/agent/openclaw-agent.sqlite");
    insertSource(db, before, SESSION_ID);

    adoptSessionUsageSourceForWrite(db, after);

    const rows = db
      .prepare("SELECT source_id, rollup_key FROM session_usage_sources ORDER BY source_id")
      .all() as Array<{ source_id: number; rollup_key: string }>;
    expect(rows).toEqual([{ source_id: 1, rollup_key: after }]);
  });

  it("leaves another session's source untouched", () => {
    const db = openUsageDatabase();
    const otherSession = "99999999-1111-2222-3333-444444444444";
    const other = formatSqliteSessionFileMarker({
      agentId: AGENT_ID,
      sessionId: otherSession,
      storePath: "/agents/main/agent/openclaw-agent.sqlite",
    });
    insertSource(db, other, otherSession);

    adoptSessionUsageSourceForWrite(db, markerAt("/offloads/agents/main/agent/openclaw-agent.sqlite"));

    const rows = db.prepare("SELECT rollup_key FROM session_usage_sources").all() as Array<{
      rollup_key: string;
    }>;
    expect(rows).toEqual([{ rollup_key: other }]);
  });

  it("counts one source per session in the canonical views", () => {
    const db = openUsageDatabase();
    insertSource(db, markerAt("/agents/main/agent/openclaw-agent.sqlite"), SESSION_ID);
    insertSource(db, markerAt("/offloads/agents/main/agent/openclaw-agent.sqlite"), SESSION_ID);

    const count = db
      .prepare("SELECT count(*) AS n FROM session_usage_canonical_sources")
      .get() as { n: number };
    expect(count.n).toBe(1);
    const keys = db
      .prepare("SELECT rollup_key FROM session_usage_canonical_sources")
      .all() as Array<{ rollup_key: string }>;
    expect(keys[0]?.rollup_key).toBe(markerAt("/offloads/agents/main/agent/openclaw-agent.sqlite"));
  });
});
