# Peliculeando — Stream Resolver Proxy

Mini-servicio que resuelve y sirve streams usando **Chromium real** (TLS/fingerprint
de navegador), porque fuentes como **VixSrc** devuelven HLS multi-audio pero
**bloquean con 403** a Node/curl y a IPs de datacenter (Vercel).

> **Audio:** por defecto usa **VixSrc** (confiable, ad-free, audio **italiano/inglés**;
> si un título trae pista española el player la elige solo). Para **doblaje español
> en la mayoría de títulos** hay que activar un provider Latino — ver sección
> **"Español (doblaje)"** más abajo.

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

VixSrc es de origen italiano: entrega **it/en**, no español, ni siquiera en títulos
mainstream. Para doblaje Latino el proxy ya trae providers cableados, **apagados por
defecto** porque su mejor fuente (vidsrc.cc, única con servidores etiquetados Latino)
estaba caída en desarrollo y un host inalcanzable mete latencia.

**Activarlo** (cuando una fuente esté viva) con la env `PROVIDER_ORDER`:

```bash
# Latino primero, VixSrc de respaldo:
PROVIDER_ORDER="vidsrccc,vixsrc" node server.mjs
# sumando el sniffer headless genérico:
PROVIDER_ORDER="vidsrccc,vidsrcnet,vixsrc" node server.mjs
```

Providers incluidos:
- **`vidsrccc`** — API de vidsrc.cc que lista servidores *por nombre*, así el proxy
  elige el que diga Latino/Castellano/Español. Falla rápido si el host está caído.
- **`vidsrcnet`** — sin API limpia: usa el **sniffer headless** (`sniffM3U8`) que carga
  el embed en Chromium, bloquea el redirect del top-frame a dominios de ads, traga
  popups y captura el primer `.m3u8` que pida cualquier iframe. Lento (~15s) y mayormente
  inglés; opt-in.
- **`vixsrc`** — respaldo confiable it/en.

Verificar qué devuelve y en qué idioma:
```bash
curl "http://localhost:8787/resolve?type=movie&id=1241982&lang=es"   # mirá "provider" y "attempts"
```

## Agregar más fuentes

En `server.mjs`, objeto `PROVIDERS`: cada función recibe `{type,id,season,episode,lang}`
y devuelve `{ masterUrl, referer }`. Para fuentes con player ofuscado usá el helper
`sniffM3U8(embedUrl)` (Chromium hace la de-ofuscación corriendo el player). Sumá el
provider a `PROVIDER_ORDER` poniendo primero los de doblaje español.

> **Mantenimiento:** estas fuentes rotan dominios y cambian su cadena de players seguido.
> Es la parte frágil del sistema; esperá tocar los extractores cada tanto.
