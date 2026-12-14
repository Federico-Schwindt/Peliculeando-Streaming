# Peliculeando — Stream Resolver Proxy

Mini-servicio que resuelve y sirve streams usando **Chromium real** (TLS/fingerprint
de navegador), porque fuentes como **VixSrc** devuelven HLS multi-audio pero
**bloquean con 403** a Node/curl y a IPs de datacenter (Vercel).

> **Audio:** por defecto el orden es **`cuevana,vixsrc`** → intenta **doblaje
> Latino real** (cuevana3n.pro, ad-free, extraído headless) y si no hay cae a
> **VixSrc** (confiable, audio italiano/inglés). cuevana es más lento (~30-55s:
> busca el slug por título y sniffea el embed Latino). Para inglés rápido:
> `PROVIDER_ORDER="vixsrc"`. Ver **"Español (doblaje)"** más abajo.

La app de Next queda como cliente fino y apunta acá con la variable
`STREAM_PROXY_BASE`. **Portable**: hoy corre en tu PC, mañana en un VPS cambiando
solo `PUBLIC_URL` y dónde lo ejecutás.

---

## Correr en tu PC (uso personal / dev)

```bash
cd proxy
npm install
npx playwright install chromium
node server.mjs
```

Quedará en `http://localhost:8787`. Probá en el navegador:

```
http://localhost:8787/health
http://localhost:8787/resolve?type=movie&id=13459&lang=es
```

Luego, en la raíz del proyecto, creá `.env.local` con:

```
STREAM_PROXY_BASE=http://localhost:8787
```

y corré la app (`npm run dev`). Mientras el proxy esté encendido, los streams
funcionan (audio it/en + pista española cuando el título la trae + subtítulos ES).

> Nota: con el proxy en tu PC, el sitio tiene español pleno **solo mientras tu PC
> esté encendida y el proxy corriendo**. Para que ande 24/7, subilo a un VPS (abajo).

---

## Subir a un VPS (cuando quieras, es fácil)

1. Copiá la carpeta `proxy/` al VPS.
2. Instalá Node 18+ y las deps:
   ```bash
   cd proxy
   npm install
   npx playwright install --with-deps chromium
   ```
3. Definí la URL pública (dominio o IP) y corré con un gestor de procesos:
   ```bash
   PUBLIC_URL=https://proxy.tudominio.com PORT=8787 node server.mjs
   # o con pm2:
   PUBLIC_URL=https://proxy.tudominio.com pm2 start server.mjs --name peli-proxy
   ```
4. En Vercel (Project → Settings → Environment Variables) poné:
   ```
   STREAM_PROXY_BASE = https://proxy.tudominio.com
   ```
   Redeploy. Listo — sin tocar código.

> En un VPS, algunos hosts pueden bloquear la IP del datacenter igual que a Vercel.
> Si pasa, usá un VPS residencial/limpio o un túnel. Escribime y lo ajustamos.

---

## Endpoints

- `GET /health` → `ok`
- `GET /resolve?type=movie|tv&id=<tmdb>&season=&episode=&lang=es`
  → `{ ok, provider, playlist, lang }` — `playlist` ya apunta a `/hls` (listo para hls.js).
- `GET /hls?url=<abs>&h=<base64 headers>` → proxy de playlist/segmentos con TLS de Chrome.

## Español (doblaje)

VixSrc es de origen italiano: entrega **it/en**, no español. El **doblaje Latino real**
lo trae el provider **`cuevana`** (activo por defecto, primero en el orden).

Cómo funciona `cuevana`:
1. Busca el título en `cuevana3n.pro` (`/explorar?s=`) y resuelve el `/pelicula/{slug}`
   (por eso necesita el **título** — el proxy no tiene TMDB key; la app lo manda por
   query `?title=`, tomado del catálogo/URL).
2. Lee los tokens de los servidores **Latino** (`data-server`) de la página.
3. Sniffea cada embed headless (sin clicks, sin ads) y toma el `master.m3u8`,
   **descartando** el host de Lulustream (`tnmr.org`), cuyo CDN está CORS/sesión-locked.
   Los otros hosts Latino (`morencius.com`, `vibuxer.com`) sirven el video como
   **PNG-polyglot** (un PNG mínimo + el MPEG-TS real anexado) para abusar CDNs de imágenes;
   el endpoint `/hls` hace el **de-PNG** (salta hasta después del `IEND`) y entrega TS limpio.

Orden de providers con `PROVIDER_ORDER`:
```bash
# default: Latino primero, VixSrc de respaldo
PROVIDER_ORDER="cuevana,vixsrc" node server.mjs
# solo inglés, rápido (~1.5s):
PROVIDER_ORDER="vixsrc" node server.mjs
```
`cuevana` es más lento (~30-55s: scrape del slug + 1-2 sniffs headless). Solo movies por ahora.

Otros providers (opt-in, mayormente inglés):
- **`vidsrccc`** — API de vidsrc.cc que lista servidores por nombre. Falla rápido si el host está caído.
- **`vidsrcnet`** — sniffer headless genérico (`sniffM3U8`). Lento.
- **`vixsrc`** — respaldo confiable it/en.

Verificar qué devuelve y en qué idioma:
```bash
curl "http://localhost:8787/resolve?type=movie&id=1300968&lang=es&title=Los%20Juegos%20del%20Hambre"
# mirá "provider" (cuevana = Latino) y "attempts"
```

## Agregar más fuentes

En `server.mjs`, objeto `PROVIDERS`: cada función recibe `{type,id,season,episode,lang}`
y devuelve `{ masterUrl, referer }`. Para fuentes con player ofuscado usá el helper
`sniffM3U8(embedUrl)` (Chromium hace la de-ofuscación corriendo el player). Sumá el
provider a `PROVIDER_ORDER` poniendo primero los de doblaje español.

> **Mantenimiento:** estas fuentes rotan dominios y cambian su cadena de players seguido.
> Es la parte frágil del sistema; esperá tocar los extractores cada tanto.
