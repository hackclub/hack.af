import {
  createClient,
  parseConnectionString,
  type GlobalConfigClient,
} from "@vercel/global-config";

export type Link = { d: string; n?: string };

type Operation =
  | { operation: "upsert"; key: string; value: Link }
  | { operation: "delete"; key: string };

const KEY_PREFIX = "l_";
// global config keys must match ^[\w-]+$ and be at most 256 chars
const MAX_KEY_LENGTH = 256;

export const linkKey = (slug: string) => KEY_PREFIX + Buffer.from(slug).toString("base64url");
export const slugFromKey = (key: string) =>
  Buffer.from(key.slice(KEY_PREFIX.length), "base64url").toString();
export const isValidSlug = (slug: string) =>
  slug.length > 0 && linkKey(slug).length <= MAX_KEY_LENGTH;

let client: GlobalConfigClient | null = null;
function globalConfig() {
  client ??= createClient(process.env.GLOBAL_CONFIG);
  return client;
}

export async function getLink(slug: string): Promise<Link | null> {
  if (!isValidSlug(slug)) return null;
  return (await globalConfig().get<Link>(linkKey(slug))) ?? null;
}

export async function getAllLinks(): Promise<Map<string, Link>> {
  const items = await globalConfig().getAll<Record<string, Link>>();
  const links = new Map<string, Link>();
  for (const [key, link] of Object.entries(items ?? {})) {
    if (key.startsWith(KEY_PREFIX)) links.set(slugFromKey(key), link);
  }
  return links;
}

export async function writeLinks(operations: Operation[]) {
  const id = parseConnectionString(process.env.GLOBAL_CONFIG ?? "")?.id;
  const token = process.env.VERCEL_API_TOKEN;
  if (!id || !token)
    throw new Error("GLOBAL_CONFIG and VERCEL_API_TOKEN must be set to edit links");

  const teamId = process.env.VERCEL_TEAM_ID;
  const query = teamId ? `?teamId=${encodeURIComponent(teamId)}` : "";
  const res = await fetch(`https://api.vercel.com/v1/global-config/${id}/items${query}`, {
    method: "PATCH",
    headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
    body: JSON.stringify({ items: operations }),
  });
  if (!res.ok) throw new Error(`Global Config write failed (${res.status}): ${await res.text()}`);
}

export const setLink = (slug: string, link: Link) =>
  writeLinks([{ operation: "upsert", key: linkKey(slug), value: link }]);

export const deleteLink = (slug: string) =>
  writeLinks([{ operation: "delete", key: linkKey(slug) }]);
