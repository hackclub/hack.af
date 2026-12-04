// one-off import of the old postgres database into global config and blob
// usage: SOURCE_DATABASE_URL=postgres://... bun scripts/import.ts [path/to/backup.dump]
import { put } from "@vercel/blob";
import { SQL } from "bun";
import {
  archiveLogPath,
  csvField,
  historyPath,
  type ArchivedLink,
  type HistoryEntry,
} from "../src/blob.ts";
import { isValidSlug, linkKey, type Link } from "../src/links.ts";

const source = new SQL(Bun.env.SOURCE_DATABASE_URL!);
const backupFile = Bun.argv[2];
const GLOBAL_CONFIG_STORE = Bun.env.GLOBAL_CONFIG_STORE ?? "hack-af-links";
const VERCEL_SCOPE = Bun.env.VERCEL_SCOPE ?? "hackclub";
const json = { access: "private", addRandomSuffix: false, allowOverwrite: true } as const;

async function pool<T>(items: T[], size: number, worker: (item: T) => Promise<void>) {
  let next = 0;
  await Promise.all(
    Array.from({ length: size }, async () => {
      while (next < items.length) await worker(items[next++]!);
    }),
  );
}

async function putWithRetry(...args: Parameters<typeof put>) {
  for (let attempt = 1; ; attempt++) {
    try {
      return await put(...args);
    } catch (error) {
      if (attempt >= 5) throw error;
      await Bun.sleep(1000 * attempt);
    }
  }
}

// rows come back in heap order, which is the row the old `WHERE slug=$1` lookup returned first
const links = await source<
  { slug: string; destination: string | null; Clicks: number | null; Notes: string | null }[]
>`SELECT slug, destination, "Clicks", "Notes" FROM "Links" WHERE slug IS NOT NULL ORDER BY ctid`;

const items = new Map<string, Link>();
const archived = new Map<string, ArchivedLink>();
const skipped: string[] = [];
for (const row of links) {
  if (archived.has(row.slug)) continue;
  archived.set(row.slug, { slug: row.slug, clicks: row.Clicks ?? 0, logCount: 0, lastClick: null });
  if (!isValidSlug(row.slug) || !row.destination) {
    skipped.push(row.slug);
    continue;
  }
  items.set(
    linkKey(row.slug),
    row.Notes ? { d: row.destination, n: row.Notes } : { d: row.destination },
  );
}
console.log(
  `links: ${links.length} rows, ${items.size} unique slugs, skipped ${JSON.stringify(skipped)}`,
);

const operations = [...items].map(([key, value]) => ({ operation: "upsert", key, value }));
for (let i = 0; i < operations.length; i += 500) {
  const batch = operations.slice(i, i + 500);
  const proc = Bun.spawnSync(
    [
      "vc",
      "global-config",
      "update",
      GLOBAL_CONFIG_STORE,
      "--patch",
      JSON.stringify(batch),
      "--scope",
      VERCEL_SCOPE,
    ],
    { stdout: "pipe", stderr: "pipe" },
  );
  if (proc.exitCode !== 0) throw new Error(`global config write failed: ${proc.stderr.toString()}`);
  console.log(`global config: wrote ${i + batch.length}/${operations.length}`);
}

const history = await source<
  (Omit<HistoryEntry, "changed_at"> & { id: number; changed_at: Date })[]
>`
  SELECT id, slug, new_url, action_type, note, version, changed_by, changed_at FROM slughistory ORDER BY id`;
await pool(history, 16, async (row) => {
  const { id, ...entry } = row;
  const value: HistoryEntry = {
    ...entry,
    note: entry.note ?? "",
    changed_by: entry.changed_by ?? "",
    changed_at: (row.changed_at ?? new Date(0)).toISOString(),
  };
  await putWithRetry(historyPath(value, String(id)), JSON.stringify(value), json);
});
console.log(`history: uploaded ${history.length} entries`);

const counts = await source<{ slug: string; count: number }[]>`
  SELECT "Slug" AS slug, count(*)::int AS count FROM "Log"
  WHERE "Slug" IN (SELECT slug FROM "Links") GROUP BY 1`;
const batches: string[][] = [[]];
let batchRows = 0;
for (const { slug, count } of counts) {
  if (batchRows + count > 150_000 && batches.at(-1)!.length) {
    batches.push([]);
    batchRows = 0;
  }
  batches.at(-1)!.push(slug);
  batchRows += count;
}

let uploaded = 0;
for (const batch of batches) {
  const rows = await source<
    {
      slug: string;
      timestamp: string | null;
      ip: string | null;
      url: string | null;
      ua: string | null;
      at: Date | null;
    }[]
  >`SELECT "Slug" AS slug, "Timestamp" AS timestamp, "Client IP" AS ip, "URL" AS url, "User Agent" AS ua,
      "Descriptive Timestamp" AS at
    FROM "Log" WHERE "Slug" IN ${source(batch)}
    ORDER BY "Slug", "Descriptive Timestamp" DESC NULLS LAST`;

  const files = new Map<string, string[]>();
  for (const row of rows) {
    let lines = files.get(row.slug);
    if (!lines) files.set(row.slug, (lines = ["timestamp,ip,url,user_agent"]));
    lines.push([row.timestamp, row.ip, row.url, row.ua].map(csvField).join(","));

    const link = archived.get(row.slug);
    if (link) {
      link.logCount++;
      link.lastClick ??= row.at?.toISOString() ?? row.timestamp;
    }
  }

  await pool([...files], 16, async ([slug, lines]) => {
    await putWithRetry(archiveLogPath(slug), lines.join("\n") + "\n", {
      ...json,
      contentType: "text/csv",
    });
  });
  uploaded += files.size;
  console.log(`log archive: ${uploaded}/${counts.length} slugs (${rows.length} rows in batch)`);
}

await putWithRetry("archive/links.json", JSON.stringify([...archived.values()]), {
  ...json,
  contentType: "application/json",
});
console.log(`archive/links.json: ${archived.size} slugs`);

if (backupFile) {
  const pathname = `backup/${backupFile.split("/").pop()}`;
  await putWithRetry(pathname, Bun.file(backupFile), {
    ...json,
    multipart: true,
    contentType: "application/octet-stream",
  });
  console.log(`backup: uploaded ${pathname}`);
}

await source.close();
