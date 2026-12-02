# Lossless Extension

Self-hosted lossless audio addon for Echo Music. The root route uses the new multi-source fallback provider. The six original provider adapters are preserved and available only through their isolated letter routes.

## Cloudflare Workers deployment
1. Import this repository in **Cloudflare Dashboard → Workers & Pages**.
2. Add `QOBUZ_ID_SECRET` under **Settings → Variables and Secrets** (generate with `openssl rand -hex 32`).
3. Deploy with `npm run deploy:worker`.

Check `/health` for `{"ok":true}`, then add the base Worker URL in Echo Music → Settings → Sources → Add an Addon.

## Root fallback sources

The normal addon URL (`/`) searches all configured sources and returns source-qualified track IDs. Playback first tries the source that returned the track; if it fails, it searches the other sources and attempts a title/artist/duration match.

| Source | Default endpoint | Role |
|---|---|---|
| Arcod | `https://arcod.xyz` | Qobuz catalogue and stream resolver |
| Netease / Meting | `https://api.qijieya.cn/meting/` | Netease search and direct audio URL |
| Qobuz mirror | `https://soundfean-musics.onrender.com/a` | Qobuz-compatible search and stream resolver |

Optional variables: `QOBUZ_MIRROR_BASE_URL` changes the Qobuz-compatible endpoint; `NETEASE_METING_BASE_URL` changes the Meting-compatible endpoint. `REQUEST_TIMEOUT_MS` defaults to 6000 ms.

These are community-operated services and may be offline, rate-limited, or change without notice. Search availability does not guarantee playback. The addon accepts HTTPS stream URLs only and rejects responses explicitly marked encrypted; it does not decrypt DRM-protected audio. Quality metadata is not independently verified by the provider adapter.

## Original providers (isolated routes)

The original code and adapters are retained but are no longer part of the root fallback. Test or add them separately using the letter suffix:

| Prefix | Provider | Upstream |
|---|---|---|
| `/a` | Qobuz-DL | `https://qobuz-dll.foreyou.workers.dev` |
| `/b` | LastBabe | `https://lastbabe.velixir.run` |
| `/c` | Monochrome | `https://tracks.monochrome.st` |
| `/d` | Deezer | `https://dzr.tabs-vs-spaces.wtf` |
| `/e` | Eljohnzc | `https://eljohnzc-addon.de.deplexo.com/4433c7caff7fd070309e` |
| `/f` | Instable | `https://instable.arcod.xyz` |

For example, the Qobuz-DL addon base URL is `https://<worker-domain>/a`. Its manifest is `/a/manifest.json`, search is `/a/search?q=...`, and playback is `/a/stream/<id>`. The same structure applies to `/b` through `/f`.

## Development and tests

Requires Node.js 20+.

```bash
npm install
npm run dev
npm test
npm run build
npm run dev:worker
```

The original Node/Vercel entry point remains available; Cloudflare Workers uses `src/worker.ts`.

## Disclaimer
This community-maintained addon depends on third-party upstream providers. Users are responsible for complying with applicable laws and third-party terms. No audio files are stored by this addon.
