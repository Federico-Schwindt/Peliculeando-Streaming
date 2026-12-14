export async function register() {
  if (process.env.NEXT_RUNTIME === 'nodejs') {
    try {
      const { initDB } = await import('@/lib/db');
      await initDB();
    } catch (e) {
      // Don't let a DB hiccup (or a missing DATABASE_URL in local dev) take down
      // the whole server — DB-less routes (streaming, catalogue) must still boot.
      console.error('[instrumentation] initDB falló, sigo sin DB:', e instanceof Error ? e.message : e);
    }
  }
}
