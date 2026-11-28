# Fresh Picks — a rotating Stremio catalog addon

One **Fresh Pick** catalog that rotates on your schedule — daily, every
other day, or weekly. Each round it picks one genre (your chosen
genres, or "surprise me") and fills the shelf with titles from
Cinemeta. Discovery only: streams come from your own stream addons
(Torrentio, Comet, etc.).

## How it works

- The catalog slot stays fixed, but what's inside it changes when the
  interval rolls over. The genre for a period is picked
  deterministically (seeded by the period number), so the catalog
  holds steady for the whole round and flips at the next boundary.
- Titles come from Cinemeta's public catalogs (top, featured, new),
  combined and deduplicated (~120 titles per type), then filtered by
  genre in the Worker. Cinemeta's catalog endpoint ignores the genre
  parameter on the URL, so the filtering happens here. No API key.
- The selection window rotates by period too, so the same genre
  coming up again shows a different slice of titles.
- Config lives in the install URL (base64url JSON in the first path
  segment, or `?config=`), the same way Hugo's Take does it.

## Install

Open the configure page, pick an interval, genres, and surprise mode,
then use the install link it gives you:

- Configure: `https://fresh-picks.parnham78.workers.dev/configure`
- Default install: `stremio://fresh-picks.parnham78.workers.dev/manifest.json`

## Develop

```sh
npm test     # node tests/handler.test.mjs
npm run dev  # wrangler dev
npm run deploy
```

## Files

- `src/index.js` — the Worker (manifest, configure page, catalog)
- `tests/handler.test.mjs` — rotation + catalog tests (mocked fetch)
- `logo.png` — addon logo (referenced by the manifest)
