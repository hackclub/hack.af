<div align="center">
<img src="./public/favicon.ico" alt="hack.af logo" width="100" height="100">
<h1>hack.af</h1>
<a href="https://hackclub.com">Hack Club</a>'s Link Shortener
</div>

## How it works

hack.af runs as a Vercel Function on the Bun runtime (`src/server.ts`), deployed to the `hack-af` project in the Hack Club Vercel team.

- Links live in the `hack-af-links` Global Config store, keyed by `l_` + the base64url-encoded slug, with values shaped like `{ "d": destination, "n": notes }`. Reads use the `GLOBAL_CONFIG` connection string. Writes (from the Slack bot) go through the Vercel API with `VERCEL_API_TOKEN`.
- Click logs, slug history and the archive of the old Postgres database live in the private `hack-af` Blob store, authenticated with OIDC.
  - `clicks/<key>/...` has one blob per click, logged only in production and skipping bots
  - `history/<key>/...` has one blob per slug change
  - `archive/` has click logs and click counts imported from Postgres
  - `backup/` has the full `pg_dump` of the old database
- The Slack bot receives `/hack.af` commands over HTTP at `/api/slack/events`. Its app config lives in `manifest.json`; paste it into the App Manifest page in the Slack app settings after changing it.

## Quick Start (Development)

1. Clone the repository and install dependencies:

   ```fish
   git clone https://github.com/hackclub/hack.af.git
   cd hack.af
   bun i
   ```

2. Link the Vercel project and pull its environment variables:

   ```fish
   vc link --scope hackclub --project hack-af
   vc env pull .env.local
   ```

3. Start the development server!

   ```fish
   bun dev
   ```

## Usage

Short links are routed through a 307 redirect. Simply visit `hack.af/slug` to get redirected. 404's are pointed to `hackclub.com/404`.

## License

This project is released under [the MIT license](LICENSE).
