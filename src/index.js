// Fresh Picks — Stremio catalog addon on Cloudflare Workers (free tier).
//
// One rotating "Fresh Pick" catalog per type (movie + series). The
// catalog slot stays fixed, but what is inside it changes on the
// interval the user picks: daily, every other day, or weekly. Each
// period the addon picks one genre — either cycling through the
// user's chosen genres in order, or "surprise me" (a random genre
// each period) — and fills the catalog with titles from that genre.
//
// Titles come from Cinemeta's own public catalogs (top, featured,
// new), combined and deduplicated, then filtered by genre in the
// Worker — Cinemeta's catalog endpoint ignores the genre parameter
// on the URL, so the filtering happens here. No API key, no account,
// no debrid: this addon is discovery only. Streams still come from
// the user's own stream addons (Torrentio, Comet, etc.).
//
// Stremio calls (config is optional everywhere — no config means the
// defaults, so old installs keep working):
//   GET /manifest.json                       -> the addon manifest
//   GET /catalog/movie/fresh-pick.json      -> { metas: [...] }
//   GET /catalog/series/fresh-pick.json     -> { metas: [...] }
//   GET /configure                          -> settings page (HTML form)
//
// Settings (the Stremio way): the /configure page builds a manifest
// URL with the chosen config encoded as base64url JSON in the first
// path segment, e.g.
//   https://fresh-picks.example.workers.dev/eyJpbnRlcnZhbCI6ImRhaWx5In0/manifest.json
// The same config segment works on /catalog/ calls, and a
// ?config=<base64url> query parameter works too. No config anywhere
// means the defaults: daily, surprise me, all genres.

const CINEMETA = "https://v3-cinemeta.strem.io";
const VERSION = "1.0.0";
const LOGO =
  "https://raw.githubusercontent.com/JPDimples/stremio-fresh-picks/main/logo.png";

// Genres exactly as Cinemeta lists them in its own manifest.
const MOVIE_GENRES = [
  "Action", "Adventure", "Animation", "Biography", "Comedy", "Crime",
  "Documentary", "Drama", "Family", "Fantasy", "History", "Horror",
  "Mystery", "Romance", "Sci-Fi", "Sport", "Thriller", "War", "Western",
];
const SERIES_ONLY_GENRES = ["Reality-TV", "Talk-Show", "Game-Show"];
const ALL_GENRES = [...MOVIE_GENRES, ...SERIES_ONLY_GENRES];

const INTERVALS = {
  daily: 24 * 60 * 60 * 1000,
  "every-other-day": 2 * 24 * 60 * 60 * 1000,
  weekly: 7 * 24 * 60 * 60 * 1000,
};
const INTERVAL_LABELS = {
  daily: "Daily",
  "every-other-day": "Every other day",
  weekly: "Weekly",
};

const DEFAULT_CONFIG = { interval: "daily", genres: [], surprise: true };

function normalizeConfig(raw) {
  const c = { ...DEFAULT_CONFIG };
  if (!raw || typeof raw !== "object") return c;
  if (typeof raw.interval === "string" && INTERVALS[raw.interval]) {
    c.interval = raw.interval;
  }
  if (Array.isArray(raw.genres)) {
    c.genres = raw.genres.filter((g) => ALL_GENRES.includes(g));
  }
  if (typeof raw.surprise === "boolean") c.surprise = raw.surprise;
  return c;
}

// Which period are we in? The period number only moves when the
// interval rolls over, so the catalog holds steady for the whole
// period and flips at the boundary.
function periodFor(interval, now = Date.now()) {
  return Math.floor(now / INTERVALS[interval]);
}

// Deterministic pseudo-random from a seed (mulberry32). Same period
// always gives the same pick, so every user sees the same catalog
// during a period and it changes when the period rolls over.
function seededRandom(seed) {
  let a = seed >>> 0;
  return function () {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

// The genre for this period, picked from the genres that actually
// have titles in this type's pool. Surprise mode picks one at random
// from the eligible set; otherwise the eligible set is cycled in
// order, one genre per period. The genre is picked per type (movies
// and series get their own), because a genre can be rich for one
// type and empty for the other (e.g. Sci-Fi has no series titles in
// the pool) — picking one genre for both would leave one catalog
// empty. An empty genre list means all genres; a user list that has
// no titles in the pool falls back to the pool's own genres.
function eligibleGenres(pool, config) {
  const counts = new Map();
  for (const meta of pool) {
    for (const g of meta.genres || []) {
      counts.set(g, (counts.get(g) || 0) + 1);
    }
  }
  if (config.genres.length) {
    const picked = config.genres.filter((g) => counts.has(g));
    if (picked.length) return picked;
  }
  return [...counts.entries()]
    .filter(([, n]) => n >= 3)
    .map(([g]) => g)
    .sort();
}

function genreForType(pool, config, period) {
  const eligible = eligibleGenres(pool, config);
  if (!eligible.length) return null;
  if (config.surprise) {
    const rand = seededRandom(period * 2654435761);
    return eligible[Math.floor(rand() * eligible.length)];
  }
  return eligible[period % eligible.length];
}

async function buildManifest(config, period) {
  const [moviePool, seriesPool] = await Promise.all([
    fetchPool("movie"),
    fetchPool("series"),
  ]);
  const movieGenre = genreForType(moviePool, config, period) || "Drama";
  const seriesGenre = genreForType(seriesPool, config, period) || "Drama";
  return {
    id: "community.fresh-picks",
    version: VERSION,
    name: "Fresh Picks",
    description:
      "One Fresh Pick catalog that rotates on your schedule — daily, every other day, or weekly. Each round it picks a genre (your chosen genres, or surprise me) and fills the shelf with titles from Cinemeta. Discovery only: streams come from your own stream addons.",
    logo: LOGO,
    resources: ["catalog"],
    types: ["movie", "series"],
    idPrefixes: ["tt"],
    catalogs: [
      {
        type: "movie",
        id: "fresh-pick",
        name: `Fresh Pick: ${movieGenre}`,
        extra: [{ name: "skip" }],
      },
      {
        type: "series",
        id: "fresh-pick",
        name: `Fresh Pick: ${seriesGenre}`,
        extra: [{ name: "skip" }],
      },
    ],
    behaviorHints: { configurable: true, configurationRequired: false },
  };
}

function json(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      "content-type": "application/json",
      "access-control-allow-origin": "*",
    },
  });
}

function html(body, status = 200) {
  return new Response(body, {
    status,
    headers: { "content-type": "text/html; charset=utf-8" },
  });
}

// ---- config transport -------------------------------------------------

function b64urlEncode(obj) {
  const s = JSON.stringify(obj);
  return btoa(unescape(encodeURIComponent(s)))
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/, "");
}

function b64urlDecode(str) {
  try {
    let padded = str.replace(/-/g, "+").replace(/_/g, "/");
    while (padded.length % 4) padded += "=";
    const s = atob(padded);
    return JSON.parse(decodeURIComponent(escape(s)));
  } catch {
    return null;
  }
}

// Pull the config out of the request: a base64url JSON first path
// segment, or a ?config= query parameter. Anything else (or nothing)
// means the defaults.
function configFromUrl(url) {
  const q = url.searchParams.get("config");
  if (q) return normalizeConfig(b64urlDecode(q));
  const seg = url.pathname.split("/").filter(Boolean)[0];
  if (
    seg &&
    seg !== "manifest.json" &&
    seg !== "catalog" &&
    seg !== "configure"
  ) {
    const decoded = b64urlDecode(seg);
    if (decoded && typeof decoded === "object") return normalizeConfig(decoded);
  }
  return { ...DEFAULT_CONFIG };
}

// Strip a leading config segment from a pathname, if one is there.
function stripConfigSegment(pathname) {
  const parts = pathname.split("/").filter(Boolean);
  if (!parts.length) return pathname;
  const first = parts[0];
  if (
    first === "manifest.json" ||
    first === "catalog" ||
    first === "configure"
  ) {
    return pathname;
  }
  if (b64urlDecode(first) && typeof b64urlDecode(first) === "object") {
    return "/" + parts.slice(1).join("/");
  }
  return pathname;
}

// ---- settings page ----------------------------------------------------

function configurePage(url, config) {
  const c = config;
  const radio = (name, value, label, checked) =>
    `<label style="display:block;margin:4px 0"><input type="radio" name="${name}" value="${value}"${checked ? " checked" : ""}> ${label}</label>`;
  const genreBoxes = MOVIE_GENRES.map(
    (g) =>
      `<label style="display:inline-block;width:150px;margin:3px 0"><input type="checkbox" name="genre" value="${g}"${c.genres.includes(g) ? " checked" : ""}> ${g}</label>`
  ).join("");
  const seriesBoxes = SERIES_ONLY_GENRES.map(
    (g) =>
      `<label style="display:inline-block;width:150px;margin:3px 0"><input type="checkbox" name="genre" value="${g}"${c.genres.includes(g) ? " checked" : ""}> ${g} (series)</label>`
  ).join("");
  return `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>Fresh Picks — Settings</title></head>
<body style="font-family:sans-serif;max-width:640px;margin:40px auto;padding:0 16px">
<h1>Fresh Picks — Settings</h1>
<p>Pick how often the catalog flips to a new genre, which genres it
may pick from, and whether it surprises you. Then copy the install
link it gives you into Stremio. Your current install keeps working
as it is until you install the new link — nothing here changes it.</p>
<form method="get" action="/configure">
<h2>How often should it flip?</h2>
${radio("interval", "daily", "Daily (default)", c.interval === "daily")}
${radio("interval", "every-other-day", "Every other day", c.interval === "every-other-day")}
${radio("interval", "weekly", "Weekly", c.interval === "weekly")}
<h2>Genres</h2>
<p>Tick the genres it may pick from. Leave them all unticked to allow
every genre.</p>
${genreBoxes}${seriesBoxes}
<h2>Surprise me</h2>
<label style="display:block;margin:4px 0"><input type="checkbox" name="surprise" value="1"${c.surprise ? " checked" : ""}> Surprise me — pick a random genre each round (default)</label>
<p style="color:#555">Unticked, it cycles through your ticked genres in
order instead, one per round.</p>
<p><button type="submit">Get my install link</button></p>
</form>
</body></html>`;
}

function configureResultPage(url, config) {
  const encoded = b64urlEncode(config);
  const manifestUrl = `${url.origin}/${encoded}/manifest.json`;
  const stremioUrl = `stremio://${url.host}/${encoded}/manifest.json`;
  const genreText = config.genres.length
    ? config.genres.join(", ")
    : "All genres";
  const summary = [
    `Flips: ${INTERVAL_LABELS[config.interval]}`,
    `Genres: ${genreText}`,
    `Mode: ${config.surprise ? "Surprise me" : "Cycle in order"}`,
  ].join(" · ");
  return `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>Fresh Picks — Your install link</title></head>
<body style="font-family:sans-serif;max-width:640px;margin:40px auto;padding:0 16px">
<h1>Your Fresh Picks settings are ready</h1>
<p>${summary}</p>
<p><strong>Install link (paste into Stremio → Addons → Add addon):</strong></p>
<p><code style="word-break:break-all">${manifestUrl}</code></p>
<p><a href="${stremioUrl}">Install in Stremio</a> (opens the Stremio app if it is installed)</p>
<p>Your old install keeps working until you replace it. The catalog
holds one genre for the whole round, then flips at the next boundary
— if it ever looks stuck on yesterday's genre, close and reopen the
catalog.</p>
<p><a href="/configure">Change the settings</a></p>
</body></html>`;
}

const INFO_HTML = `<!doctype html><html><head><meta charset="utf-8"><title>Fresh Picks</title></head>
<body style="font-family:sans-serif;max-width:640px;margin:40px auto;padding:0 16px">
<h1>Fresh Picks</h1>
<p>A Stremio catalog addon. One Fresh Pick shelf that rotates on your
schedule — daily, every other day, or weekly — picking a genre from
your list, or surprising you with a random one. Titles from Cinemeta.</p>
<p>Install it in Stremio from: <code>/manifest.json</code></p>
<p>Settings (interval, genres, surprise me): <a href="/configure">/configure</a></p>
</body></html>`;

// ---- data fetching ----------------------------------------------------

async function fetchJson(url) {
  try {
    const res = await fetch(url, {
      cf: { cacheTtl: 10800, cacheEverything: true },
    });
    if (!res.ok) return null;
    return res.json();
  } catch {
    return null;
  }
}

// Cinemeta's top + featured + new catalogs for one type, combined
// and deduplicated by id. Each returns ~50 metas; together they give
// a pool of ~120 titles per type to filter by genre.
async function fetchPool(type) {
  const urls = ["top", "imdbRating", "year"].map(
    (cat) => `${CINEMETA}/catalog/${type}/${cat}.json`
  );
  const results = await Promise.all(urls.map(fetchJson));
  const seen = new Map();
  for (const data of results) {
    for (const meta of (data && data.metas) || []) {
      if (meta && meta.id && !seen.has(meta.id)) seen.set(meta.id, meta);
    }
  }
  return [...seen.values()];
}

// The catalog for one period: the current genre's titles, with the
// window rotated by the period so the selection varies even when a
// genre comes up again. Skip pages through the rotated order.
function buildCatalog(pool, genre, period, skip = 0) {
  const filtered = pool.filter((m) => (m.genres || []).includes(genre));
  if (!filtered.length) return { metas: [] };
  const offset = (period * 10) % filtered.length;
  const rotated = filtered.slice(offset).concat(filtered.slice(0, offset));
  return { metas: rotated.slice(skip, skip + 20) };
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const config = configFromUrl(url);
    const path = stripConfigSegment(url.pathname);
    const period = periodFor(config.interval);

    if (path === "/manifest.json") return json(await buildManifest(config, period));

    if (path === "/configure") {
      if (
        url.searchParams.has("interval") ||
        url.searchParams.has("genre") ||
        url.searchParams.has("surprise")
      ) {
        const picked = normalizeConfig({
          interval: url.searchParams.get("interval") || undefined,
          genres: url.searchParams.getAll("genre"),
          surprise: url.searchParams.has("surprise"),
        });
        return html(configureResultPage(url, picked));
      }
      return html(configurePage(url, config));
    }

    if (path === "/" || path === "/index.html") {
      return html(INFO_HTML);
    }

    const cm = path.match(/^\/catalog\/(movie|series)\/fresh-pick(?:\/([^.]+))?\.json$/);
    if (cm) {
      const type = cm[1];
      // Skip can arrive as ?skip= or as a /skip=20 path extra.
      let skip = parseInt(url.searchParams.get("skip") || "0", 10) || 0;
      if (cm[2]) {
        const m = cm[2].match(/^skip=(\d+)$/);
        if (m) skip = parseInt(m[1], 10);
      }
      const pool = await fetchPool(type);
      const genre = genreForType(pool, config, period);
      if (!genre) return json({ metas: [] });
      return json(buildCatalog(pool, genre, period, skip));
    }

    return new Response("Not found", { status: 404 });
  },
};
