import { get, list, put } from "@vercel/blob";
import { linkKey, slugFromKey } from "./links.ts";

const access = "private";
const json = { access, addRandomSuffix: false, contentType: "application/json" } as const;

const b64 = (value: string) => Buffer.from(value).toString("base64url");
const unb64 = (value: string) => Buffer.from(value, "base64url").toString();
const randomId = () => crypto.randomUUID().replaceAll("-", "").slice(0, 12);

export async function listAll(prefix: string) {
  const blobs = [];
  let cursor: string | undefined;
  do {
    const page = await list({ prefix, cursor, limit: 1000 });
    blobs.push(...page.blobs);
    cursor = page.hasMore ? page.cursor : undefined;
  } while (cursor);
  return blobs;
}

export async function readText(pathname: string) {
  const result = await get(pathname, { access, useCache: false });
  if (!result || result.statusCode !== 200) return null;
  return new Response(result.stream).text();
}

// history entries are encoded in the pathname so audits only need list() calls:
// history/<linkKey>/<version>.<changedAtMs>.<action>.<changedBy>.<id>.json

export type HistoryEntry = {
  slug: string;
  new_url: string;
  action_type: string;
  note: string;
  version: number;
  changed_by: string;
  changed_at: string;
};

export type HistoryRef = {
  pathname: string;
  slug: string;
  version: number;
  changedAt: Date;
  action: string;
  changedBy: string;
};

export function historyPath(entry: HistoryEntry, id: string = randomId()) {
  const version = String(entry.version).padStart(6, "0");
  const changedAt = new Date(entry.changed_at).getTime();
  const changedBy = entry.changed_by || "-";
  return `history/${linkKey(entry.slug)}/${version}.${changedAt}.${entry.action_type}.${changedBy}.${id}.json`;
}

function parseHistoryPath(pathname: string): HistoryRef | null {
  const [, key, file] = pathname.split("/");
  const [version, changedAt, action, changedBy] = file?.split(".") ?? [];
  if (!key || !version || !changedAt || !action || !changedBy) return null;
  return {
    pathname,
    slug: slugFromKey(key),
    version: Number(version),
    changedAt: new Date(Number(changedAt)),
    action,
    changedBy: changedBy === "-" ? "" : changedBy,
  };
}

const listHistory = async (prefix: string) =>
  (await listAll(prefix))
    .map((blob) => parseHistoryPath(blob.pathname))
    .filter((ref) => ref !== null);

export const listAllHistory = () => listHistory("history/");

export async function getSlugHistory(slug: string): Promise<HistoryEntry[]> {
  const refs = await listHistory(`history/${linkKey(slug)}/`);
  refs.sort((a, b) => b.version - a.version || b.changedAt.getTime() - a.changedAt.getTime());
  const entries = await Promise.all(refs.map((ref) => readText(ref.pathname)));
  return entries.filter((text) => text !== null).map((text) => JSON.parse(text) as HistoryEntry);
}

export async function addHistory(
  slug: string,
  newUrl: string,
  actionType: string,
  note: string,
  changedBy: string,
) {
  const refs = await listHistory(`history/${linkKey(slug)}/`);
  const version = Math.max(0, ...refs.map((ref) => ref.version)) + 1;
  const entry: HistoryEntry = {
    slug,
    new_url: newUrl,
    action_type: actionType,
    note,
    version,
    changed_by: changedBy,
    changed_at: new Date().toISOString(),
  };
  await put(historyPath(entry), JSON.stringify(entry), json);
}

// clicks/<linkKey>/<timestampMs>.<ip>.<id>.json, so counts and IPs only need list() calls

export type Click = {
  timestamp: string;
  ip: string;
  url: string;
  user_agent: string;
  bot: boolean;
};

export async function recordClick(slug: string, click: Click) {
  const pathname = `clicks/${linkKey(slug)}/${new Date(click.timestamp).getTime()}.${b64(click.ip)}.${randomId()}.json`;
  await put(pathname, JSON.stringify(click), json);
}

export async function listClicks(slug: string) {
  const blobs = await listAll(`clicks/${linkKey(slug)}/`);
  return blobs
    .map((blob) => {
      const [ms, ip] = blob.pathname.split("/").pop()!.split(".");
      return { timestamp: new Date(Number(ms)), ip: unb64(ip ?? "") };
    })
    .sort((a, b) => b.timestamp.getTime() - a.timestamp.getTime());
}

// archive/ holds the data imported from the old postgres database

export type ArchivedLink = {
  slug: string;
  clicks: number;
  logCount: number;
  lastClick: string | null;
};

export const archiveLogPath = (slug: string) => `archive/log/${linkKey(slug)}.csv`;

let archivedLinks: Promise<Map<string, ArchivedLink>> | null = null;
export function getArchivedLinks() {
  archivedLinks ??= readText("archive/links.json").then((text) => {
    const rows = text ? (JSON.parse(text) as ArchivedLink[]) : [];
    return new Map(rows.map((row) => [row.slug, row]));
  });
  archivedLinks.catch(() => (archivedLinks = null));
  return archivedLinks;
}

export function parseCsv(text: string) {
  const rows: string[][] = [];
  let row: string[] = [];
  let field = "";
  let quoted = false;
  for (let i = 0; i < text.length; i++) {
    const char = text[i];
    if (quoted) {
      if (char === '"' && text[i + 1] === '"') {
        field += '"';
        i++;
      } else if (char === '"') quoted = false;
      else field += char;
    } else if (char === '"') quoted = true;
    else if (char === ",") {
      row.push(field);
      field = "";
    } else if (char === "\n") {
      row.push(field);
      rows.push(row);
      row = [];
      field = "";
    } else if (char !== "\r") field += char;
  }
  if (field || row.length) rows.push([...row, field]);
  return rows;
}

export const csvField = (value: unknown) => {
  const text = value == null ? "" : String(value);
  return /[",\r\n]/.test(text) ? `"${text.replaceAll('"', '""')}"` : text;
};
