# Lossless Extension

Self-hosted FLAC audio addon for Echo Music. The normal addon route uses **Monochrome only** for both search and playback. Other provider adapters are preserved on their isolated letter routes for separate testing; they are not used as automatic fallbacks by the normal addon.

## Cloudflare Workers deployment

1. Import this repository in **Cloudflare Dashboard → Workers & Pages**.
2. Add `QOBUZ_ID_SECRET` under **Settings → Variables and Secrets** (generate with `openssl rand -hex 32`).
3. Deploy with `npm run deploy:worker`.

Check `/health` for `{"ok":true}`, then add the base Worker URL in Echo Music → Settings → Sources → Add an Addon.

## Normal addon route

The base URL (`/`) is routed directly to Monochrome:

- Search: `https://tracks.monochrome.st/search/tracks?q=...`
- Playback: `https://tracks.monochrome.st/track/<track-id>`

The default Monochrome endpoint can be changed with the optional `MONOCHROME_BASE_URL` variable. The normal route does not query Qobuz-DL, LastBabe, Deezer, Eljohnzc, Instable, Arcod, Internet Archive, Audius, Jamendo, or other fallback services. This avoids returning search results from sources that have not been verified to play reliably.

## Preserved isolated provider routes

The other provider adapters have not been deleted. They remain separately accessible for manual testing:

| Prefix | Provider | Upstream |
|---|---|---|
| `/a` | Qobuz-DL | `https://qobuz-dll.foreyou.workers.dev` |
| `/b` | LastBabe | `https://lastbabe.velixir.run` |
| `/c` | Monochrome | `https://tracks.monochrome.st` |
| `/d` | Deezer addon | `https://dzr.tabs-vs-spaces.wtf` |
| `/e` | Eljohnzc | `https://eljohnzc-addon.de.deplexo.com/4433c7caff7fd070309e` |
| `/f` | Instable | `https://instable.arcod.xyz` |

For example, the Monochrome addon at `/c` uses `/c/manifest.json`, `/c/search?q=...`, and `/c/stream/<id>`. The same structure applies to the other letter routes.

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
