import { handleRequest } from "./handler.ts";

const server = Bun.serve({
  port: Bun.env.PORT ?? 3000,
  fetch: handleRequest,
});

if (!Bun.env.VERCEL) console.log("hack.af is up and running on port", server.port);
