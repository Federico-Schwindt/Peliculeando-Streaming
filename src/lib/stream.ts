// Server-side stream resolver.
//
// Primary path: delegate to the portable resolver proxy (STREAM_PROXY_BASE),
// which drives a real headless Chromium so it can reach sources like VixSrc that
// block datacenter IPs / non-browser TLS. The proxy returns a `playlist` URL
// that already flows through its own /hls endpoint — the client plays it directly
// (no extra Vercel proxy), so segments never touch Vercel's blocked IP.
//
// Spanish: we ask the proxy for lang=es. Many titles expose a Spanish audio
// track (the player auto-selects it); when a title has no dub we still load
// Spanish subtitles client-side from the imdb id. Subtitles/dub gaps are a
// catalogue limit of the source, not a bug.
//
// Without STREAM_PROXY_BASE the app has no working upstream (the old vaplayer API
// dropped its stream_urls field), so we return a clear, actionable 404.

const PROXY_BASE = (process.env.STREAM_PROXY_BASE || '').replace(/\/$/, '');
const PREFERRED_LANG = process.env.STREAM_LANG || 'es';
const TMDB_KEY = process.env.TMDB_API_KEY;

export interface ScrapedStream {
  sourceId: string;
  type: 'hls' | 'file';
  playlist?: string;
  /** when true, `playlist`/`fallbacks` are final URLs — do NOT wrap in /api/hls-proxy */
  direct?: boolean;
  qualities?: Record<string, { type: string; url: string }>;
  headers: Record<string, string>;
  imdbId: string;
  lang?: string;
  fallbacks?: string[];
}

export interface Attempt {
  provider: string;
  stage: string;
  ok: boolean;
  note?: string;
}

export interface ScrapeResponse {
  result: ScrapedStream | null;
  attempts: Attempt[];
  media: { title: string; year: number };
}

function withTimeout<T>(p: Promise<T>, ms: number, label: string): Promise<T> {
  return Promise.race([
    p,
    new Promise<T>((_, rej) => setTimeout(() => rej(new Error(`timeout ${label} ${ms}ms`)), ms)),
  ]);
}

/**
 * Best-effort TMDB metadata: imdb id (for client-side Spanish subtitles) plus the
 * Spanish title and year (so the proxy's cuevana provider can find the right slug —
 * cuevana indexes by Spanish title, and the TMDB id alone isn't enough). Never throws.
 */
async function getMeta(
  type: 'movie' | 'tv',
  id: number,
): Promise<{ imdbId: string; title: string; year: string }> {
  const empty = { imdbId: '', title: '', year: '' };
  if (!TMDB_KEY) return empty;
  try {
    // language=es-ES → Spanish title (matches cuevana slugs); append external_ids
    // so one request gives us the imdb id too.
    const url = `https://api.themoviedb.org/3/${type}/${id}?api_key=${TMDB_KEY}&language=es-ES&append_to_response=external_ids`;
    const r = await withTimeout(fetch(url), 6000, 'tmdb.details');
    if (!r.ok) return empty;
    const j = await r.json();
    const title = j?.title || j?.name || '';
    const date = j?.release_date || j?.first_air_date || '';
    return { imdbId: j?.external_ids?.imdb_id || '', title, year: date ? String(date).slice(0, 4) : '' };
  } catch {
    return empty;
  }
}

export async function scrapeStream(opts: {
  type: 'movie' | 'tv';
  id: number;
  season?: number;
  episode?: number;
  /** Spanish title/year from the client (the catalogue already knows them). Used
   *  to locate the Latino-dub source; falls back to a TMDB lookup when absent. */
  title?: string;
  year?: string;
}): Promise<ScrapeResponse> {
  const attempts: Attempt[] = [];

  if (!PROXY_BASE) {
    attempts.push({
      provider: 'config',
      stage: 'setup',
      ok: false,
      note: 'STREAM_PROXY_BASE no configurado — levantá el proxy (carpeta /proxy) y seteá la env var',
    });
    return { result: null, attempts, media: { title: '', year: 0 } };
  }

  // Prefer the title/year the client already has (catalogue/URL) — no TMDB key
  // needed. Only hit TMDB when the client sent nothing (and for the imdb id used
  // by client-side subtitles). The Spanish-dub provider (cuevana) needs the title.
  const meta = await getMeta(opts.type, opts.id).catch(() => ({ imdbId: '', title: '', year: '' }));
  const imdbId = meta.imdbId;
  const title = opts.title || meta.title;
  const year = opts.year || meta.year;

  const params = new URLSearchParams({
    type: opts.type,
    id: String(opts.id),
    lang: PREFERRED_LANG,
  });
  if (title) params.set('title', title);
  if (year) params.set('year', year);
  if (opts.type === 'tv') {
    params.set('season', String(opts.season || 1));
    params.set('episode', String(opts.episode || 1));
  }

  try {
    const res = await withTimeout(
      fetch(`${PROXY_BASE}/resolve?${params.toString()}`),
      60_000,
      'proxy.resolve',
    );

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const j: any = await res.json().catch(() => null);

    if (!res.ok || !j?.ok || !j?.playlist) {
      for (const a of j?.attempts || []) {
        attempts.push({ provider: a.provider || 'proxy', stage: 'resolve', ok: !!a.ok, note: a.note });
      }
      if (!attempts.length) {
        attempts.push({ provider: 'proxy', stage: 'resolve', ok: false, note: j?.error || `HTTP ${res.status}` });
      }
      return { result: null, attempts, media: { title: '', year: 0 } };
    }

    attempts.push({ provider: j.provider || 'proxy', stage: 'ok', ok: true, note: `lang=${j.lang || PREFERRED_LANG}` });

    return {
      media: { title: '', year: 0 },
      attempts,
      result: {
        sourceId: j.provider || 'proxy',
        type: 'hls',
        playlist: j.playlist,
        direct: true, // already proxied by the resolver — play as-is
        fallbacks: Array.isArray(j.fallbacks) ? j.fallbacks : [],
        headers: {},
        imdbId,
        lang: j.lang || PREFERRED_LANG,
      },
    };
  } catch (e) {
    attempts.push({
      provider: 'proxy',
      stage: 'resolve',
      ok: false,
      note: e instanceof Error ? e.message.slice(0, 140) : String(e).slice(0, 140),
    });
    return { result: null, attempts, media: { title: '', year: 0 } };
  }
}
