import { waitUntil } from "@vercel/functions";
import { isbot } from "isbot";
import path from "node:path";
import querystring from "node:querystring";
import { recordClick } from "./blob.ts";
import { getLink, type Link } from "./links.ts";
import { incrementMetric, timingMetric } from "./metrics.ts";
import { slackHandler } from "./slack.ts";

const NOT_FOUND = "https://hackclub.com/404";
const PUBLIC_DIR = path.join(import.meta.dir, "..", "public");
const PUBLIC_FILES = new Set(["/favicon.ico", "/robots.txt"]);
const BOT_UAS = ["apex/ping/v1.0"];

const redirect = (location: string, status = 302) =>
  new Response(null, { status, headers: { Location: location } });

const routes: [RegExp, (match: string) => string | Response | Promise<string | Response>][] = [
  [/^\/vip\/([^/]+)\/?$/i, vip],
  [/^\/gib\/([^/]+)\/?$/i, (org) => "https://hcb.hackclub.com/donations/start/" + org],
  [/^\/hcb\/([^/]+)\/?$/i, (org) => "https://hcb.hackclub.com/" + org],
  [/^\/gh\/([^/]+)\/?$/i, (repo) => "https://github.com/hackclub/" + repo],
  [/^\/join\/([^/]+)\/?$/i, (code) => "https://clubs.hackclub.com/auth/member?join=" + code],
  [/^\/haven\/([^/]+)\/?$/i, (city) => "https://haven.hackclub.com/" + city],
  [/^\/pkg!(.+)$/, (id) => "https://mail.hackclub.com/pkg!" + id],
  [/^\/ltr!(.+)$/, (id) => "https://mail.hackclub.com/ltr!" + id],
  [/^\/odr!(.+)$/, (id) => "https://fulfillment.hackclub.com/odr!" + id],
  [/^\/f\/([^/]+)\/?$/i, (form) => "https://forms.hackclub.com/" + form],
];

export async function handleRequest(req: Request): Promise<Response> {
  const start = performance.now();
  const res = await route(req);
  const key = `http.response.${req.method}-${res.status}`;
  timingMetric(key, performance.now() - start);
  incrementMetric(key, 1);
  return res;
}

async function route(req: Request): Promise<Response> {
  const url = new URL(req.url);
  const pathname = url.pathname;

  if (pathname === "/api/slack/events") {
    return req.method === "POST" ? slackHandler(req) : new Response(null, { status: 405 });
  }
  if (req.method !== "GET" && req.method !== "HEAD") return new Response(null, { status: 404 });

  if (PUBLIC_FILES.has(pathname)) {
    const file = Bun.file(path.join(PUBLIC_DIR, pathname));
    if (await file.exists()) return new Response(file);
  }

  if (/^\/ping\/?$/i.test(pathname)) return new Response("pong");
  if (/^\/glitch\/?$/i.test(pathname)) {
    return new Response(
      `<meta http-equiv="refresh" content="0; url='https://glitch.com/edit/#!/remix/intro-workshop-starter/84e5e504-d255-4505-b104-fa2955ef8311'" />`,
      { headers: { "Content-Type": "text/html" } },
    );
  }
  if (/^\/programs\/?$/i.test(pathname)) return redirect("https://hackclub.com/programs");

  for (const [pattern, target] of routes) {
    const match = pathname.match(pattern);
    if (match?.[1]) {
      const result = await target(match[1]);
      return typeof result === "string" ? redirect(result) : result;
    }
  }

  return shortLink(req, url);
}

async function vip(id: string) {
  const link = await getLink("vip").catch(() => null);
  return link ? decodeURIComponent(link.d) + id : NOT_FOUND;
}

async function shortLink(req: Request, url: URL) {
  let slug: string;
  try {
    slug = decodeURI(decodeURIComponent(url.pathname.substring(1)));
  } catch {
    return redirect(NOT_FOUND);
  }
  if (slug.endsWith("/")) slug = slug.substring(0, slug.length - 1);
  if (slug === "") slug = "/";

  let link: Link | null;
  try {
    link = await getLink(slug);
  } catch (error) {
    console.error(error);
    link = null;
  }

  if (!link) {
    incrementMetric("lookup.miss", 1);
    if (slug.startsWith("cf-"))
      return redirect("https://campfire.hackclub.com/" + slug.substring(3));
    if (slug.startsWith("hv-")) return redirect("https://haven.hackclub.com/" + slug.substring(3));
    return redirect(NOT_FOUND);
  }
  incrementMetric("lookup.hit", 1);
  waitUntil(logClick(req, slug).catch((error) => console.error("Error logging click:", error)));

  try {
    let fullUrl = decodeURIComponent(link.d);
    if (!/^https?:\/\//i.test(fullUrl)) fullUrl = "http://" + fullUrl;

    const destination = new URL(fullUrl);
    const resultQuery = combineQueries(
      querystring.parse(destination.search),
      querystring.parse(url.search.substring(1)),
    );
    return redirect(
      destination.origin + destination.pathname + resultQuery + destination.hash,
      307,
    );
  } catch {
    return redirect("https://goo.gl/" + slug);
  }
}

function combineQueries(q1: Record<string, unknown>, q2: Record<string, unknown>): string {
  for (const query of [q1, q2]) {
    for (const key in query) {
      if (key[0] === "?") {
        const value = query[key];
        if (value !== undefined) query[key.substring(1)] = value;
        delete query[key];
      }
    }
  }

  const combinedQuery = Object.fromEntries(
    Object.entries({ ...q1, ...q2 }).map(([key, value]) => [
      key,
      Array.isArray(value) ? value.map(String) : value === undefined ? undefined : String(value),
    ]),
  );
  const combinedQueryString = querystring.stringify(combinedQuery);
  return combinedQueryString ? "?" + combinedQueryString : "";
}

async function logClick(req: Request, slug: string) {
  if (Bun.env.LOGGING === "off") return;

  const ua = req.headers.get("user-agent") ?? "";
  const bot = isbot(ua) || BOT_UAS.includes(ua);
  if (Bun.env.BOT_LOGGING === "off" && bot) return;

  await recordClick(slug, {
    timestamp: new Date().toISOString(),
    ip: req.headers.get("x-forwarded-for")?.split(",")[0]?.trim() || "Undefined",
    url: req.url,
    user_agent: ua,
    bot,
  });
}
