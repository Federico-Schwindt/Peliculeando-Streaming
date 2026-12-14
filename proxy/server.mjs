// ─────────────────────────────────────────────────────────────────────────────
// Peliculeando — Stream Resolver Proxy (portable)
//
// Why this exists: sources like VixSrc serve multi-audio HLS (incl. Spanish on
// many titles) but block datacenter IPs AND non-browser TLS fingerprints (a
// plain Node/curl fetch gets HTTP 403 even from a residential IP; real Chrome
// gets 200). So we drive a real headless Chromium here. The Next app on Vercel
// stays a thin client and points at this proxy via STREAM_PROXY_BASE.
//
// Portable by design: runs on your PC today, on a VPS tomorrow — only PUBLIC_URL
// and where you run it change. No app redeploy needed beyond the env var.
//
// Run:
//   cd proxy
//   npm install
//   npx playwright install chromium
//   node server.mjs
//
// Env (all optional):
//   PORT        listen port                      (default 8787)
//   PUBLIC_URL  base URL the browser will hit     (default http://localhost:PORT)
//               → on a VPS set e.g. https://proxy.tudominio.com
//   HEADFUL=1   show the browser window (debug)
// ─────────────────────────────────────────────────────────────────────────────

import http from 'node:http';
import { chromium } from 'playwright';

const PORT = Number(process.env.PORT || 8787);
const PUBLIC_URL = (process.env.PUBLIC_URL || `http://localhost:${PORT}`).replace(/\/$/, '');
const HEADFUL = process.env.HEADFUL === '1';

const UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';

// ── Browser lifecycle ────────────────────────────────────────────────────────
let browser;
let context;
/** one reusable page per origin, so page-context fetches are same-origin */
const pages = new Map();

async function ensureBrowser() {
  if (browser) return;
  browser = await chromium.launch({
    headless: !HEADFUL,
    args: ['--autoplay-policy=no-user-gesture-required', '--disable-blink-features=AutomationControlled'],
  });
  context = await browser.newContext({
    userAgent: UA,
    locale: 'es-ES',
    viewport: { width: 1280, height: 720 },
    extraHTTPHeaders: { 'Accept-Language': 'es-ES,es;q=0.9,en;q=0.8' },
  });
  context.setDefaultTimeout(20000);
  console.log('[proxy] Chromium listo');
}

async function getPage(origin) {
  await ensureBrowser();
  let page = pages.get(origin);
  if (page && !page.isClosed()) return page;
  page = await context.newPage();
  // A bare origin load establishes cookies + lets us do same-origin fetch().
  // Short timeout so a dead/slow host can't stall the whole resolve.
  await page.goto(origin + '/', { waitUntil: 'domcontentloaded', timeout: 8000 }).catch(() => {});
  pages.set(origin, page);
  return page;
}

function originOf(url) {
  const u = new URL(url);
  return `${u.protocol}//${u.host}`;
}

// Fetch with the REAL Chrome fingerprint by doing a same-origin fetch() from a
// page that is parked on the right Referer. fetch() ignores a JS-set Referer
// header (the browser forces it to the page URL), and VixSrc's playlist checks
// Referer + session cookies — so the page must actually sit on the embed URL.
async function realFetch(url, headers = {}) {
  await ensureBrowser();
  const origin = originOf(url);
  const referer = headers.Referer || headers.referer;
  const page = await getPage(origin);

  // fetch() can't set Referer from JS, but Playwright's extra headers can — this
  // makes the page's requests carry the embed Referer the CDN checks, without a
  // full navigation (direct goto to the embed gets bot-blocked).
  await page.setExtraHTTPHeaders({
    'Accept-Language': 'es-ES,es;q=0.9,en;q=0.8',
    ...(referer ? { Referer: referer } : {}),
  }).catch(() => {});

  const passHeaders = {};
  if (headers.Range) passHeaders.Range = headers.Range;

  const result = await page.evaluate(
    async ([u, h]) => {
      const res = await fetch(u, { headers: h, credentials: 'include' });
      const ab = await res.arrayBuffer();
      const bytes = new Uint8Array(ab);
      let bin = '';
      const chunk = 0x8000;
      for (let i = 0; i < bytes.length; i += chunk) {
        bin += String.fromCharCode.apply(null, bytes.subarray(i, i + chunk));
      }
      const hdrs = {};
      res.headers.forEach((v, k) => (hdrs[k] = v));
      return { status: res.status, headers: hdrs, b64: btoa(bin) };
    },
    [url, passHeaders],
  );
  return { status: result.status, headers: result.headers, body: Buffer.from(result.b64, 'base64') };
}

// ── HLS playlist rewriting (so every child URL also flows through us) ─────────
function b64(obj) {
  return Buffer.from(JSON.stringify(obj)).toString('base64');
}
function decodeH(h) {
  if (!h) return {};
  try { return JSON.parse(Buffer.from(h, 'base64').toString('utf-8')); } catch { return {}; }
}
function proxify(absUrl, hParam) {
  const u = `${PUBLIC_URL}/hls?url=${encodeURIComponent(absUrl)}`;
  return hParam ? `${u}&h=${encodeURIComponent(hParam)}` : u;
}
function isPlaylist(url, ct) {
  const c = (ct || '').toLowerCase();
  if (c.includes('mpegurl')) return true;
  try { return new URL(url).pathname.toLowerCase().endsWith('.m3u8'); } catch { return false; }
  // note: VixSrc serves playlists without .m3u8 ext but WITH the mpegurl ct
}
function rewritePlaylist(text, baseUrl, hParam) {
  const abs = (u) => new URL(u, baseUrl).href;
  return text
    .split('\n')
    .map((line) => {
      const t = line.trim();
      if (t === '') return line;
      if (t.startsWith('#')) {
        if (t.includes('URI="')) {
          return line.replace(/URI="([^"]+)"/g, (_m, uri) => `URI="${proxify(abs(uri), hParam)}"`);
        }
        return line;
      }
      return proxify(abs(t), hParam);
    })
    .join('\n');
}

// ── Headless m3u8 sniffer ─────────────────────────────────────────────────────
// Loads a hostile embed (ad-redirects, nested iframes) in real Chromium, blocks
// the top-frame from navigating away to ad domains, swallows popups, and returns
// the first .m3u8 any frame requests (with its Referer). This is how we extract
// a clean stream from sources whose players are obfuscated — Chromium does the
// de-obfuscation by actually running the player.
async function sniffM3U8(embedUrl, { timeoutMs = 15000, debugAll = false } = {}) {
  await ensureBrowser();
  const page = await context.newPage();
  const embedHost = new URL(embedUrl).host;
  let found = null;
  const seen = [];
  const MANIFEST = /\.m3u8(\?|$)|\/playlist|\/manifest|\.mpd(\?|$)|master|\/source|hls/i;

  const onPopup = (p) => { if (p !== page) p.close().catch(() => {}); };
  context.on('page', onPopup);

  const grab = (u, refererMaybe) => {
    if (debugAll && MANIFEST.test(u) && seen.length < 40) seen.push(u.slice(0, 160));
    if (found) return;
    if (/\.m3u8(\?|$)/i.test(u)) found = { url: u, referer: refererMaybe || embedUrl };
  };

  await page.route('**/*', (route) => {
    const req = route.request();
    const u = req.url();
    // Block the main frame from being hijacked to a known ad/redirect domain, but
    // allow genuine player-chain redirects (we only know ads by TLD patterns).
    try {
      if (req.isNavigationRequest() && req.frame() === page.mainFrame() && u !== embedUrl) {
        const h = new URL(u).host;
        const adLike = /\.(surf|bond|click|quest|space|shop|sbs|cfd|lol|xyz|live|monster|boats|beauty|makeup|skin|hair)$/i.test(h);
        if (adLike) return route.abort().catch(() => {});
      }
    } catch { /* ignore */ }
    grab(u, req.headers()['referer']);
    route.continue().catch(() => {});
  });
  page.on('response', (res) => grab(res.url(), res.request().headers()['referer']));

  await page.goto(embedUrl, { waitUntil: 'domcontentloaded', timeout: timeoutMs }).catch(() => {});

  const deadline = Date.now() + timeoutMs;
  let clicked = false;
  while ((!found || debugAll) && Date.now() < deadline) {
    await page.waitForTimeout(500);
    if (!clicked) {
      // Nudge players that need a user gesture: click center of each frame.
      for (const fr of page.frames()) {
        await fr.evaluate(() => {
          const el =
            document.querySelector('video, .play, .jw-icon-display, #player, button') ||
            document.body;
          try { el && el.click(); } catch {}
          document.querySelector('video')?.play?.().catch(() => {});
        }).catch(() => {});
      }
      clicked = true;
    }
  }

  context.off('page', onPopup);
  await page.close().catch(() => {});
  if (found) { found.seen = seen; return found; }
  return debugAll ? { url: null, seen } : null;
}

// ── Providers ────────────────────────────────────────────────────────────────
// Each returns { masterUrl, referer } or null. Spanish-capable providers go first
// in PROVIDER_ORDER; VixSrc (it/en, but reliable) is the always-works fallback.
const PROVIDERS = {
  // vidsrc.cc — clean API that lists servers *by name* (so we can pick a Spanish
  // one). Fetched through real Chromium to beat any TLS/anti-bot checks.
  async vidsrccc({ type, id, season, episode, lang }) {
    const base = 'https://vidsrc.cc';
    const serversPath =
      type === 'tv'
        ? `/api/${id}/servers?type=tv&season=${season || 1}&episode=${episode || 1}`
        : `/api/${id}/servers?type=movie`;
    const page = await getPage(base);
    const servers = await page
      .evaluate(
        (p) =>
          fetch(p, { signal: AbortSignal.timeout(8000) })
            .then((r) => (r.ok ? r.json() : null))
            .catch(() => null),
        serversPath,
      )
      .catch(() => null);
    const list = servers?.data || servers?.servers || [];
    if (!Array.isArray(list) || !list.length) return null;

    // Prefer a Spanish/Latino-labelled server, else the first.
    const wantES = (lang || 'es').startsWith('es');
    const isES = (s) => /españ|espan|latino|castellano|\blat\b|\besp?\b|spanish/i.test(s || '');
    const ordered = wantES ? [...list].sort((a, b) => (isES(b.name) ? 1 : 0) - (isES(a.name) ? 1 : 0)) : list;

    for (const sv of ordered) {
      const hash = sv.hash || sv.id;
      if (!hash) continue;
      const src = await page
        .evaluate(
          (h) =>
            fetch(`/api/source/${h}`, { signal: AbortSignal.timeout(8000) })
              .then((r) => (r.ok ? r.json() : null))
              .catch(() => null),
          hash,
        )
        .catch(() => null);
      const url = src?.data?.source || src?.source || src?.data?.url;
      if (url && /\.m3u8/i.test(url)) return { masterUrl: url, referer: base + '/' };
    }
    return null;
  },

  // vidsrc.net — no clean API; extract via the headless sniffer.
  async vidsrcnet({ type, id, season, episode }) {
    const embed =
      type === 'tv'
        ? `https://vidsrc.net/embed/tv?tmdb=${id}&season=${season || 1}&episode=${episode || 1}`
        : `https://vidsrc.net/embed/movie?tmdb=${id}`;
    const hit = await sniffM3U8(embed);
    return hit ? { masterUrl: hit.url, referer: hit.referer } : null;
  },
  async vixsrc({ type, id, season, episode, lang }) {
    const page = await getPage('https://vixsrc.to');
    const apiPath =
      type === 'tv' ? `/api/tv/${id}/${season || 1}/${episode || 1}` : `/api/movie/${id}`;

    // API → embed src → embed HTML (via same-origin fetch, which works where a
    // full navigation gets bot-blocked). The embed fetch also sets the session
    // cookies in the context that the playlist request needs.
    const data = await page.evaluate(async (apiPath) => {
      const api = await fetch(apiPath, { headers: { Accept: 'application/json' } }).then((r) =>
        r.ok ? r.json() : null,
      );
      if (!api || !api.src) return { err: 'no-src' };
      const embedUrl = new URL(api.src, location.origin).href;
      const html = await fetch(embedUrl).then((r) => r.text());
      const token = html.match(/'token':\s*'([^']+)'/)?.[1];
      const expires = html.match(/'expires':\s*'([^']+)'/)?.[1];
      const url = html.match(/url:\s*'([^']+)'/)?.[1];
      return { token, expires, url, embedUrl };
    }, apiPath);

    if (!data || data.err || !data.token || !data.url) return null;
    const sep = data.url.includes('?') ? '&' : '?';
    const L = lang || 'es';
    // VixSrc's player appends cf=1 (seen in live network capture).
    const masterUrl = `${data.url}${sep}cf=1&token=${data.token}&expires=${data.expires}&lang=${encodeURIComponent(L)}`;
    return { masterUrl, referer: data.embedUrl };
  },
};

// Default is VixSrc only: fast, verified, ad-free (it/en audio + ES audio when a
// title has it + ES subtitles from the app). The Spanish-dub providers are wired
// but OFF by default because their best source (vidsrc.cc) was down during
// development and an unreachable host adds latency. Turn Spanish on when a source
// is live with:  PROVIDER_ORDER="vidsrccc,vixsrc"  (vidsrccc = labelled Latino
// servers; add vidsrcnet for the headless sniffer). See README → "Español".
const PROVIDER_ORDER = (process.env.PROVIDER_ORDER || 'vixsrc')
  .split(',')
  .map((s) => s.trim())
  .filter((s) => PROVIDERS[s]);

// ── HTTP server ──────────────────────────────────────────────────────────────
function send(res, status, body, headers = {}) {
  res.writeHead(status, { 'Access-Control-Allow-Origin': '*', ...headers });
  res.end(body);
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://x');

  if (url.pathname === '/health') return send(res, 200, 'ok', { 'Content-Type': 'text/plain' });

  // ── /sniff → debug: run the headless sniffer on an arbitrary embed URL ────────
  if (url.pathname === '/sniff') {
    const target = url.searchParams.get('url');
    if (!target) return send(res, 400, JSON.stringify({ error: 'missing url' }), { 'Content-Type': 'application/json' });
    try {
      const hit = await Promise.race([
        sniffM3U8(target, { timeoutMs: Number(url.searchParams.get('t')) || 20000, debugAll: url.searchParams.get('all') === '1' }),
        new Promise((r) => setTimeout(() => r(null), 32000)),
      ]);
      return send(res, 200, JSON.stringify({ ok: !!hit, hit }), { 'Content-Type': 'application/json' });
    } catch (e) {
      return send(res, 200, JSON.stringify({ ok: false, error: String(e?.message || e) }), { 'Content-Type': 'application/json' });
    }
  }

  // ── /resolve → pick a provider, return a ready-to-play (already-proxied) URL ─
  if (url.pathname === '/resolve') {
    const type = url.searchParams.get('type') === 'tv' ? 'tv' : 'movie';
    const id = url.searchParams.get('id');
    const season = Number(url.searchParams.get('season')) || undefined;
    const episode = Number(url.searchParams.get('episode')) || undefined;
    const lang = url.searchParams.get('lang') || 'es';
    if (!id) return send(res, 400, JSON.stringify({ error: 'missing id' }), { 'Content-Type': 'application/json' });

    const attempts = [];
    for (const name of PROVIDER_ORDER) {
      try {
        const r = await Promise.race([
          PROVIDERS[name]({ type, id, season, episode, lang }),
          new Promise((_, rej) => setTimeout(() => rej(new Error('provider timeout')), 11000)),
        ]);
        if (r && r.masterUrl) {
          const hParam = b64({ Referer: r.referer, Origin: originOf(r.referer) });
          const playlist = proxify(r.masterUrl, hParam);
          attempts.push({ provider: name, ok: true });
          return send(res, 200, JSON.stringify({ ok: true, provider: name, playlist, lang, attempts }), {
            'Content-Type': 'application/json',
          });
        }
        attempts.push({ provider: name, ok: false, note: 'no result' });
      } catch (e) {
        attempts.push({ provider: name, ok: false, note: String(e?.message || e).slice(0, 120) });
      }
    }
    return send(res, 404, JSON.stringify({ ok: false, error: 'No stream found', attempts }), {
      'Content-Type': 'application/json',
    });
  }

  // ── /hls → fetch upstream with real Chrome TLS, rewrite playlists ────────────
  if (url.pathname === '/hls') {
    const target = url.searchParams.get('url');
    const hParam = url.searchParams.get('h');
    if (!target || !/^https?:\/\//i.test(target)) {
      return send(res, 400, JSON.stringify({ error: 'invalid url' }), { 'Content-Type': 'application/json' });
    }
    const extra = decodeH(hParam);
    const range = req.headers.range;
    if (range) extra.Range = range;

    let up;
    try {
      up = await realFetch(target, extra, {});
    } catch (e) {
      return send(res, 502, JSON.stringify({ error: 'upstream failed', detail: String(e?.message || e) }), {
        'Content-Type': 'application/json',
      });
    }

    const ct = up.headers['content-type'] || '';
    if (isPlaylist(target, ct)) {
      const text = up.body.toString('utf-8');
      const rewritten = rewritePlaylist(text, target, hParam);
      return send(res, 200, rewritten, {
        'Content-Type': 'application/vnd.apple.mpegurl',
        'Cache-Control': 'no-store',
      });
    }

    const outHeaders = { 'Cache-Control': 'no-store' };
    for (const k of ['content-type', 'content-length', 'accept-ranges', 'content-range']) {
      if (up.headers[k]) outHeaders[k] = up.headers[k];
    }
    return send(res, up.status, up.body, outHeaders);
  }

  send(res, 404, 'not found', { 'Content-Type': 'text/plain' });
});

server.listen(PORT, () => {
  console.log(`[proxy] escuchando en http://localhost:${PORT}`);
  console.log(`[proxy] PUBLIC_URL = ${PUBLIC_URL}`);
  console.log(`[proxy] probá: ${PUBLIC_URL}/resolve?type=movie&id=13459&lang=es`);
  ensureBrowser().catch((e) => console.error('[proxy] fallo al abrir Chromium:', e));
});
