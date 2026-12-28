import "server-only";
import { and, desc, eq, getTableColumns, inArray, sql } from "drizzle-orm";
import type { PgTable } from "drizzle-orm/pg-core";
import { getDb } from "@/db";
import { issueSprints, issues, sprints, syncRuns } from "@/db/schema";
import { type JiraSprint, jiraConfig, normalizeIssue, searchIssues } from "./jira";

/** `SET col = excluded.col` for every column except the conflict target. */
function excludedSet<T extends PgTable>(table: T, skip: string[]) {
  const out: Record<string, unknown> = {};
  for (const [prop, col] of Object.entries(getTableColumns(table))) {
    if (!skip.includes(prop)) out[prop] = sql.raw(`excluded."${col.name}"`);
  }
  return out;
}

// Jira JQL dates: "yyyy/MM/dd HH:mm" (interpreted in the Jira user's timezone; we overlap by a day)
const jqlDate = (d: Date) => d.toISOString().slice(0, 16).replace("T", " ").replace(/-/g, "/");

const HOUR = 3_600_000;
// a "running" row older than this belongs to a run that was killed (function timeout)
const RUN_TIMEOUT = 10 * 60_000;

async function latestRun(db: Awaited<ReturnType<typeof getDb>>) {
  const [run] = await db.select().from(syncRuns).orderBy(desc(syncRuns.startedAt)).limit(1);
  return run;
}

/** Sync when nothing has been attempted for an hour. Called in the background on page views. */
export async function syncIfStale() {
  const last = await latestRun(await getDb());
  if (last && Date.now() - last.startedAt.getTime() < HOUR) return;
  await runSync("auto");
}

/**
 * Stored keys that a full pull no longer returned: deleted or moved in Jira. A lost permission or a
 * partial answer looks the same, so only spaces that still returned issues are cleaned, and nothing
 * is removed when an unusually large share is missing.
 */
export function staleKeys(stored: string[], fetched: string[]): string[] {
  const space = (key: string) => key.slice(0, key.lastIndexOf("-"));
  const seen = new Set(fetched);
  const spaces = new Set(fetched.map(space));
  const stale = stored.filter((key) => !seen.has(key) && spaces.has(space(key)));
  if (stale.length > Math.max(20, stored.length * 0.1)) {
    console.warn(`Jira sync: ${stale.length} of ${stored.length} issues are missing; not deleting that many at once.`);
    return [];
  }
  return stale;
}

/**
 * Pull issues from every Jira space and upsert them. Usually only what changed since the last
 * successful sync; once a day (and on the first run or a filter change) the whole history, which
 * also picks up old issues of a space the token has only just been given access to.
 */
export async function runSync(trigger: "cron" | "auto", full: boolean = false) {
  const db = await getDb();
  const cfg = jiraConfig();
  const active = await latestRun(db);
  if (active?.status === "running" && Date.now() - active.startedAt.getTime() < RUN_TIMEOUT) {
    return { issues: 0, sprints: 0, skipped: true };
  }
  const [run] = await db.insert(syncRuns).values({ trigger, status: "running" }).returning();
  try {
    const [prev] = await db
      .select()
      .from(syncRuns)
      .where(eq(syncRuns.status, "ok"))
      .orderBy(desc(syncRuns.startedAt))
      .limit(1);
    // the logged query tells full runs apart from incremental ones
    const fullJql = `(${cfg.jql}) ORDER BY updated ASC`;
    const [lastFull] = await db
      .select()
      .from(syncRuns)
      .where(and(eq(syncRuns.status, "ok"), eq(syncRuns.message, fullJql)))
      .orderBy(desc(syncRuns.startedAt))
      .limit(1);
    const fullDue = !lastFull || Date.now() - lastFull.startedAt.getTime() >= 24 * HOUR;
    const since = !full && !fullDue && prev ? new Date(prev.startedAt.getTime() - 86_400_000) : null;
    const jql = since ? `(${cfg.jql}) AND updated >= "${jqlDate(since)}" ORDER BY updated ASC` : fullJql;

    const raw = await searchIssues(cfg, jql);
    const sprintMap = new Map<number, JiraSprint>();
    const rows = raw.map((i) => {
      const n = normalizeIssue(cfg, i);
      n.sprints.forEach((s) => sprintMap.set(s.id, s));
      return n;
    });

    if (sprintMap.size) {
      await db
        .insert(sprints)
        .values([...sprintMap.values()].map((s) => ({ ...s, updatedAt: new Date() })))
        .onConflictDoUpdate({ target: sprints.id, set: excludedSet(sprints, ["id"]) });
    }
    for (let i = 0; i < rows.length; i += 200) {
      const chunk = rows.slice(i, i + 200);
      await db.insert(issues).values(chunk.map((r) => r.row)).onConflictDoUpdate({ target: issues.key, set: excludedSet(issues, ["key"]) });
      const keys = chunk.map((r) => r.row.key);
      await db.delete(issueSprints).where(inArray(issueSprints.issueKey, keys));
      const links = chunk.flatMap((r) => r.sprints.map((s) => ({ issueKey: r.row.key, sprintId: s.id })));
      if (links.length) await db.insert(issueSprints).values(links).onConflictDoNothing();
    }

    // after a complete, unfiltered pull, drop what Jira no longer has
    let removed = 0;
    if (!since && !process.env.JIRA_SYNC_FILTER && raw.length < 20_000) {
      const stored = await db.select({ key: issues.key }).from(issues);
      const stale = staleKeys(stored.map((r) => r.key), rows.map((r) => r.row.key));
      if (stale.length) await db.delete(issues).where(inArray(issues.key, stale));
      removed = stale.length;
      if (removed) console.log(`Jira sync: removed ${removed} issues: ${stale.join(", ")}`);
    }

    await db
      .update(syncRuns)
      .set({ status: "ok", finishedAt: new Date(), issues: rows.length, sprints: sprintMap.size, message: jql })
      .where(eq(syncRuns.id, run.id));
    return { issues: rows.length, sprints: sprintMap.size, removed };
  } catch (e) {
    const message = e instanceof Error ? e.message : String(e);
    await db.update(syncRuns).set({ status: "error", finishedAt: new Date(), message }).where(eq(syncRuns.id, run.id));
    throw e;
  }
}
