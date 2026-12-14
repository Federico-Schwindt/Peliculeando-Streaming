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

async function getPage(origin, landingUrl) {
  await ensureBrowser();
  let page = pages.get(origin);
  if (page && !page.isClosed()) return page;
  page = await context.newPage();
  // Land on a real 200 page of this origin (the player embed when we have its URL,
  // else the bare origin) so same-origin fetch() and the origin's CORS apply.
  // Short timeout so a dead/slow host can't stall the whole resolve.
  await page.goto(landingUrl || origin + '/', { waitUntil: 'domcontentloaded', timeout: 9000 }).catch(() => {});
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
  const referer = headers.Referer || headers.referer;

  // Fetch from the PLAYER's origin (the referer), exactly like the real player's
  // hls.js does: the CDN serves that referer and sends CORS for it, whereas its
  // own origin often 403s a bare navigation so we can't host a page there.
  const pageOrigin = referer ? originOf(referer) : originOf(url);
  // If the referer carries a path (the player embed URL), land the page there —
  // a real 200 page — instead of the origin root, which many hosts 403 or redirect.
  const landing = referer && /^https?:\/\/[^/]+\/.+/.test(referer) ? referer : undefined;
  const page = await getPage(pageOrigin, landing);

  // fetch() can't set Referer from JS, but Playwright's extra headers can — this
  // makes the page's requests carry the embed Referer the CDN checks, without a
  // full navigation (direct goto to the embed gets bot-blocked).
  await page.setExtraHTTPHeaders({
    'Accept-Language': 'es-ES,es;q=0.9,en;q=0.8',
    ...(referer ? { Referer: referer } : {}),
  }).catch(() => {});

  const passHeaders = {};
  if (headers.Range) passHeaders.Range = headers.Range;

  // Strategy: fire the fetch from the real page (full Chrome fingerprint + Referer
  // + the embed's session cookies) and capture the RESPONSE AT THE NETWORK LAYER.
  // The JS fetch itself may throw on CORS, but Playwright's response event still
  // sees the bytes — so CORS-locked CDNs (Lulustream/tnmr.org) are readable anyway.
  const captured = new Promise((resolve) => {
    const onResp = async (res) => {
      if (res.url() !== url) return;
      page.off('response', onResp);
      try {
        resolve({ status: res.status(), headers: res.headers(), body: await res.body() });
      } catch {
        resolve(null);
      }
    };
    page.on('response', onResp);
    setTimeout(() => { page.off('response', onResp); resolve(null); }, 20000);
  });
  await page
    .evaluate(([u, h]) => { fetch(u, { headers: h, credentials: 'omit' }).catch(() => {}); return 0; }, [url, passHeaders])
    .catch(() => {});
  const net = await captured;
  if (net && net.status && net.status < 400) return net;

  // Fallback: in-page fetch where the CDN does send CORS (e.g. VixSrc / vix-content).
  try {
    const result = await page.evaluate(
      async ([u, h]) => {
        const res = await fetch(u, { headers: h, credentials: 'omit' });
        const ab = await res.arrayBuffer();
        const bytes = new Uint8Array(ab);
        let bin = '';
        const chunk = 0x8000;
        for (let i = 0; i < bytes.length; i += chunk) bin += String.fromCharCode.apply(null, bytes.subarray(i, i + chunk));
        const hdrs = {};
        res.headers.forEach((v, k) => (hdrs[k] = v));
        return { status: res.status, headers: hdrs, b64: btoa(bin) };
      },
      [url, passHeaders],
    );
    return { status: result.status, headers: result.headers, body: Buffer.from(result.b64, 'base64') };
  } catch (e) {
    if (net) return net; // return whatever the network layer saw, even if >=400
    throw e;
  }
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
  page.on('response', (res) => {
    grab(res.url(), res.request().headers()['referer']);
  });

  await page.goto(embedUrl, { waitUntil: 'domcontentloaded', timeout: timeoutMs }).catch(() => {});

  const deadline = Date.now() + timeoutMs;
  while ((!found || debugAll) && Date.now() < deadline) {
    await page.waitForTimeout(500);
  }

  // If no network m3u8 fired (player not auto-started), dig it out of the DOM /
  // JWPlayer config / packed scripts, across every frame (the real player is in a
  // cross-origin iframe). No clicks, no ad popups.
  if (!found) {
    for (const fr of page.frames()) {
      const hit = await fr
        .evaluate(() => {
          const RX = /https?:\/\/[^\s"'<>\\]*\.m3u8[^\s"'<>\\]*/;
          const v = document.querySelector('video');
          if (v && /\.m3u8/.test(v.src || '')) return v.src;
          try {
            if (window.jwplayer) {
              const pl = window.jwplayer().getPlaylist && window.jwplayer().getPlaylist();
              const f = pl && (pl[0]?.file || pl[0]?.sources?.[0]?.file);
              if (f && RX.test(f)) return f.match(RX)[0];
            }
          } catch (e) { /* no jwplayer here */ }
          const txt = [...document.querySelectorAll('script')].map((s) => s.textContent || '').join('\n');
          let m = txt.match(RX);
          if (m) return m[0];
          const packed = txt.match(/eval\(function\(p,a,c,k,e,[dr]\)[\s\S]*?\)\)\)/g) || txt.match(/eval\(function\(p,a,c,k,e,[dr]\)[\s\S]*?\)\)/g) || [];
          for (const p of packed) {
            try {
              const r = '' + eval(p.slice(4));
              const mm = r.match(RX);
              if (mm) return mm[0];
            } catch (e) { /* not this one */ }
          }
          return null;
        })
        .catch(() => null);
      // Referer = the actual player frame's URL (e.g. the Lulustream embed), so
      // /hls can host a real same-origin page there and fetch the CDN cross-origin.
      // Referer = the actual player frame's URL (e.g. the Lulustream embed), so
      // /hls can host a real same-origin page there and fetch the CDN cross-origin.
      if (hit) { found = { url: hit, referer: fr.url() || embedUrl }; break; }
    }
  }

  context.off('page', onPopup);
  await page.close().catch(() => {});
  if (found) { found.seen = seen; return found; }
  return debugAll ? { url: null, seen } : null;
}

// ── Providers ────────────────────────────────────────────────────────────────
// Short-lived cache of resolved cuevana masters (per title/id) so reloads and
// seeks don't re-scrape. Tokens stay valid for hours; 20 min is a safe TTL.
const CUEVANA_CACHE = new Map();
const CUEVANA_TTL_MS = 20 * 60 * 1000;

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
  // cuevana3n.pro — real Latino-DUB source. Search the title → open the movie page
  // → read the Latino server tokens → sniff each embed for its master.m3u8. We skip
  // the Lulustream host (tnmr.org), whose CDN is CORS/session-locked and can't be
  // served; the other Latino hosts (morencius/vibuxer) are PNG-polyglot streams we
  // de-PNG in /hls. Needs the movie title (TMDB id alone isn't enough to find the slug).
  async cuevana({ type, id, title, year }) {
    if (type !== 'movie' || !title) return null; // TV slugs differ; handled later
    const base = 'https://cuevana3n.pro';

    // Cache the resolved master per title so reloads / seeks / server-switches are
    // instant instead of re-running the scrape+sniff (~3-18s). The stream tokens are
    // valid for hours, so a short TTL is safe and well within that window.
    const cacheKey = `cuevana:${id || title}`;
    const cached = CUEVANA_CACHE.get(cacheKey);
    if (cached && Date.now() - cached.ts < CUEVANA_TTL_MS) return { masterUrl: cached.masterUrl, referer: cached.referer };

    const page = await getPage('https://cuevana3n.pro');

    // Find the /pelicula/{slug}. First visit to cuevana sets a cookie that clears
    // the interstitial; do the search twice so the second pass renders results.
    const q = encodeURIComponent(title);
    let slug = null;
    for (let i = 0; i < 2 && !slug; i++) {
      await page.goto(`${base}/explorar?s=${q}`, { waitUntil: 'domcontentloaded', timeout: 12000 }).catch(() => {});
      const results = await page
        .evaluate(() =>
          [...document.querySelectorAll('a[href*="/pelicula/"]')].map((a) => ({
            href: a.getAttribute('href'),
            text: (a.textContent || '').trim().slice(0, 100),
          })),
        )
        .catch(() => []);
      if (results.length) {
        const norm = (s) => (s || '').toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '').replace(/[^a-z0-9]+/g, ' ').trim();
        const want = norm(title);
        const scored = results
          .map((r) => {
            const hay = norm(r.href + ' ' + r.text);
            const words = want.split(' ').filter(Boolean);
            const hit = words.filter((w) => hay.includes(w)).length;
            return { r, score: hit / Math.max(1, words.length) };
          })
          .sort((a, b) => b.score - a.score);
        if (scored[0] && scored[0].score >= 0.5) {
          const href = scored[0].r.href;
          slug = href.startsWith('http') ? href : base + href;
        }
      }
    }
    if (!slug) return null;

    // Open the movie page (2nd visit passes the interstitial) and read Latino tokens.
    let tokens = [];
    for (let i = 0; i < 2 && !tokens.length; i++) {
      await page.goto(slug, { waitUntil: 'domcontentloaded', timeout: 12000 }).catch(() => {});
      tokens = await page
        .evaluate(() => {
          const out = [];
          for (const li of document.querySelectorAll('[data-server]')) {
            let lang = '?', n = li;
            for (let k = 0; k < 8 && n; k++) {
              const t = (n.textContent || '').slice(0, 60);
              if (/Latino/i.test(t)) { lang = 'Latino'; break; }
              if (/Subtitulad/i.test(t)) { lang = 'Sub'; break; }
              n = n.parentElement;
            }
            out.push({ lang, ds: li.getAttribute('data-server') });
          }
          return out;
        })
        .catch(() => []);
    }
    const latino = tokens.filter((t) => t.lang === 'Latino' && /\?token=/.test(t.ds || ''));
    if (!latino.length) return null;

    // Sniff the Latino embeds sequentially and take the first whose master.m3u8 is
    // NOT the CORS-locked Lulustream CDN (tnmr.org). Key speed trick: a SHORT per-
    // sniff timeout (7s). The good hosts (morencius/vibuxer) surface their m3u8 in
    // ~2s; the Lulustream embed is slow and always discarded, so capping at 7s drops
    // it quickly instead of burning its full 16s. (Running the sniffs in parallel
    // overloads the shared browser and crashes it, so we stay sequential.)
    // The first Latino server is (empirically) the slow CORS-locked Lulustream one
    // we always discard, so try it LAST — the fast hosts usually sit at index 1+.
    const order = latino.length > 1 ? [...latino.slice(1), latino[0]] : latino;
    let winner = null;
    for (const t of order.slice(0, 3)) {
      const hit = await sniffM3U8(t.ds, { timeoutMs: 7000 }).catch(() => null);
      if (hit && hit.url && !/tnmr\.org/i.test(hit.url)) {
        winner = { masterUrl: hit.url, referer: hit.referer };
        break;
      }
    }
    if (winner) CUEVANA_CACHE.set(cacheKey, { ...winner, ts: Date.now() });
    return winner;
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

// Default: cuevana (real Latino DUB, ad-free) first, VixSrc (it/en, fast) as the
// always-works fallback. cuevana is slower (~30-55s: it scrapes the title's slug and
// headlessly sniffs the Latino embed), so for an English-only / fast setup use
//   PROVIDER_ORDER="vixsrc"
// See README → "Español (doblaje)".
const PROVIDER_ORDER = (process.env.PROVIDER_ORDER || 'cuevana,vixsrc')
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
    const title = url.searchParams.get('title') || '';
    const year = url.searchParams.get('year') || '';
    if (!id) return send(res, 400, JSON.stringify({ error: 'missing id' }), { 'Content-Type': 'application/json' });

    const attempts = [];
    for (const name of PROVIDER_ORDER) {
      try {
        // cuevana scrape+sniff is slower than the API providers — give it more room.
        const budget = name === 'cuevana' ? 55000 : 11000;
        const r = await Promise.race([
          PROVIDERS[name]({ type, id, season, episode, lang, title, year }),
          new Promise((_, rej) => setTimeout(() => rej(new Error('provider timeout')), budget)),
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

    // De-PNG: some Latino CDNs (morencius/vibuxer) serve each .ts segment as a
    // PNG-polyglot — a tiny PNG header with the real MPEG-TS stream appended after
    // IEND — to abuse image CDNs and dodge blocks. The player strips it client-side;
    // we do the same so the segment is clean MPEG-TS the browser can decode.
    let body = up.body;
    if (body && body.length > 8 && body[0] === 0x89 && body[1] === 0x50 && body[2] === 0x4e && body[3] === 0x47) {
      const iend = body.indexOf(Buffer.from('IEND'));
      if (iend !== -1) {
        const tsStart = iend + 8; // IEND + 4-byte CRC
        if (body[tsStart] === 0x47) body = body.subarray(tsStart);
      }
    }

    const outHeaders = { 'Cache-Control': 'no-store' };
    for (const k of ['accept-ranges', 'content-range']) {
      if (up.headers[k]) outHeaders[k] = up.headers[k];
    }
    // Force a sane media content-type (upstream lies with image/png) and the real length.
    outHeaders['content-type'] = /\.(ts|m4s)(\?|$)/i.test(target) || body !== up.body ? 'video/mp2t' : (up.headers['content-type'] || 'application/octet-stream');
    outHeaders['content-length'] = String(body.length);
    return send(res, up.status, body, outHeaders);
  }

  send(res, 404, 'not found', { 'Content-Type': 'text/plain' });
});

server.listen(PORT, () => {
  console.log(`[proxy] escuchando en http://localhost:${PORT}`);
  console.log(`[proxy] PUBLIC_URL = ${PUBLIC_URL}`);
  console.log(`[proxy] probá: ${PUBLIC_URL}/resolve?type=movie&id=13459&lang=es`);
  ensureBrowser().catch((e) => console.error('[proxy] fallo al abrir Chromium:', e));
});
