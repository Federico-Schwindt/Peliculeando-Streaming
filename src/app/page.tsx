import { getTrending, getPopular, getTopRated } from '@/lib/tmdb';
import { HeroSection } from '@/components/media/HeroSection';
import { Carousel } from '@/components/media/Carousel';
import { RecommendationsSection } from '@/components/media/RecommendationsSection';
import { WeeklyTopSection } from '@/components/media/WeeklyTopSection';
import { ContinueWatchingSection } from '@/components/media/ContinueWatchingSection';
import { getSession } from '@/lib/auth';

export const revalidate = 300; // 5 min cache

// Never let a TMDB outage/missing key crash the whole home page: each shelf falls
// back to empty and we show a clear notice instead of a 500.
async function safe<T>(p: Promise<T>, fallback: T): Promise<T> {
  try {
    return await p;
  } catch {
    return fallback;
  }
}

export default async function HomePage() {
  const empty = { results: [] as never[] };
  const [trending, popularMovies, popularTV, topMovies] = await Promise.all([
    safe(getTrending('all', 'week'), [] as Awaited<ReturnType<typeof getTrending>>),
    safe(getPopular('movie'), empty as unknown as Awaited<ReturnType<typeof getPopular>>),
    safe(getPopular('tv'), empty as unknown as Awaited<ReturnType<typeof getPopular>>),
    safe(getTopRated('movie'), empty as unknown as Awaited<ReturnType<typeof getTopRated>>),
  ]);

  const session = await getSession();
  const hero = trending.slice(0, 5);
  const trendingRest = trending.slice(5, 25);

  // Catalogue needs a TMDB key (lives in Vercel env in prod; locally it must be in
  // .env.local). When it's absent every shelf comes back empty — tell the user why.
  const catalogueEmpty =
    !trending.length && !popularMovies.results.length && !popularTV.results.length && !topMovies.results.length;

  return (
    <>
      {catalogueEmpty && (
        <div className="mx-auto mt-6 max-w-3xl rounded-lg border border-yellow-500/40 bg-yellow-500/10 px-4 py-3 text-sm text-yellow-200">
          <strong>Catálogo vacío:</strong> falta configurar <code>TMDB_API_KEY</code>. Pegá tu
          key de TMDB en <code>.env.local</code> (variable <code>TMDB_API_KEY=…</code>) y reiniciá
          el dev server. El reproductor igual funciona entrando por un título.
        </div>
      )}

      {hero.length > 0 && <HeroSection items={hero} />}

      <div className="mt-8">
        <ContinueWatchingSection />
        <RecommendationsSection userId={session?.sub} />

        <WeeklyTopSection />

        <Carousel
          title="Tendencias de la semana"
          items={trendingRest}
          href="/explorar"
          showRank
        />

        <Carousel
          title="Películas populares"
          items={popularMovies.results}
          href="/peliculas"
        />

        <Carousel
          title="Series populares"
          items={popularTV.results}
          href="/series"
        />

        <Carousel
          title="Lo mejor del cine"
          items={topMovies.results}
          href="/peliculas"
        />


      </div>
    </>
  );
}
