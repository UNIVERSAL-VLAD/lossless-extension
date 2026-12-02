# Lossless Extension

Self-hosted FLAC-only audio addon for Echo Music. The root route searches multiple lossless sources and validates the actual FLAC file signature before returning a stream. The original provider adapters remain available through their isolated letter routes.

## Cloudflare Workers deployment
1. Import this repository in **Cloudflare Dashboard → Workers & Pages**.
2. Add `QOBUZ_ID_SECRET` under **Settings → Variables and Secrets** (generate with `openssl rand -hex 32`).
3. Optionally add `JAMENDO_CLIENT_ID` to enable Jamendo's FLAC catalogue.
4. Optionally add `AUDIUS_APP_NAME` only if you want to identify the app in Audius requests (the default is `LosslessExtension`).\n5. Deploy with `npm run deploy:worker`.

Check `/health` for `{"ok":true}`, then add the base Worker URL in Echo Music → Settings → Sources → Add an Addon.

## Root FLAC fallback sources

The normal addon URL (`/`) searches these sources concurrently. Results are included only when the catalogue advertises lossless quality; before playback, the Worker checks that the actual stream begins with the FLAC `fLaC` signature. MP3, AAC, Opus, and other non-FLAC streams are rejected.

| Source | Default endpoint | Notes |
|---|---|---|
| Qobuz-DL | `https://qobuz-dll.foreyou.workers.dev` | Lossless Qobuz catalogue and resolver |
| Instable | `https://instable.arcod.xyz` | Qobuz-compatible lossless catalogue and resolver |
| Arcod | `https://arcod.xyz` | Included only when search metadata reports FLAC |
| Qobuz mirror | `https://soundfean-musics.onrender.com/a` | Included only when search metadata reports FLAC |
| Audius | `https://discoveryprovider.audius.co/v1` | Uses the downloadable original upload only when metadata says the original is available and the filename ends in `.flac`; the bytes are verified before playback |\n| Internet Archive | `https://archive.org` | Searches public audio items and selects actual FLAC files |
| Jamendo | `https://api.jamendo.com/v3.0` | Optional; requires the `JAMENDO_CLIENT_ID` Worker variable and requests FLAC |

The root search and playback paths use short timeouts to stay inside Echo's approximately 10-second source fallback window. Slow sources are skipped rather than allowed to hold playback indefinitely.

SoundCloud is not included in the default route: normal playback is transcoded, while original-file downloads require OAuth and uploader-enabled downloads. JioSaavn, Deezer, Apple/iTunes, and Spotify do not provide dependable public direct-FLAC streams. Netease and the Monochrome fallback have been removed from the root route. The existing isolated `/a`–`/f` routes remain unchanged.

These are third-party services and may be offline, rate-limited, or change without notice. A search result does not guarantee playback availability.

## Original providers (isolated routes)

The original adapters are preserved and remain accessible only through their letter routes:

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
