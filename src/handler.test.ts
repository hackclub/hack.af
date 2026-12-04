import { expect, mock, test } from "bun:test";

const links: Record<string, { d: string }> = {
  docs: { d: encodeURIComponent("https://example.com/docs?ref=hackaf#top") },
  vip: { d: "https://example.com/vip/" },
};

mock.module("./links.ts", () => ({
  getLink: async (slug: string) => links[slug] ?? null,
  isValidSlug: () => true,
}));
mock.module("./blob.ts", () => ({ recordClick: async () => {} }));
mock.module("./slack.ts", () => ({ slackHandler: async () => new Response() }));

const { handleRequest } = await import("./handler.ts");
const get = (path: string) => handleRequest(new Request(`http://localhost${path}`));

test("GET /ping returns pong", async () => {
  const response = await get("/ping");
  expect(response.status).toBe(200);
  expect(await response.text()).toBe("pong");
});

test("short links merge query strings and keep the hash", async () => {
  const response = await get("/docs/?utm=slack");
  expect(response.status).toBe(307);
  expect(response.headers.get("location")).toBe(
    "https://example.com/docs?ref=hackaf&utm=slack#top",
  );
});

test("unknown slugs go to the 404 page or a prefix fallback", async () => {
  expect((await get("/nope")).headers.get("location")).toBe("https://hackclub.com/404");
  expect((await get("/cf-paris")).headers.get("location")).toBe(
    "https://campfire.hackclub.com/paris",
  );
});

test("fixed routes redirect", async () => {
  expect((await get("/gh/sprig")).headers.get("location")).toBe(
    "https://github.com/hackclub/sprig",
  );
  expect((await get("/vip/abc")).headers.get("location")).toBe("https://example.com/vip/abc");
  expect((await get("/pkg!123")).headers.get("location")).toBe("https://mail.hackclub.com/pkg!123");
});
