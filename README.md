# Lossless Extension

Self-hosted lossless audio addon for Echo Music.

- The normal addon route (`/`) uses **Monochrome**.
- NetEase is available separately at **`/g`** for testing.
- ArcoD is available separately at **`/h`**, with its own browser test page at **`/h/web`**.

## Cloudflare Workers deployment

1. Import this repository in **Cloudflare Dashboard → Workers & Pages**.
2. Add `QOBUZ_ID_SECRET` under **Settings → Variables and Secrets**.
3. Deploy with `npm run deploy:worker`.

Check `/health` for `{"ok":true}`, then add the base Worker URL in Echo Music → Settings → Sources → Add an Addon.

## Routes

| URL | Purpose |
|---|---|
| `/` | Main addon, powered by Monochrome |
| `/manifest.json` | Main addon manifest |
| `/g` or `/g/` | NetEase test manifest |
| `/g/manifest.json` | NetEase manifest |
| `/g/search?q=...` | NetEase search |
| `/g/web` | NetEase browser test page |
| `/h` or `/h/manifest.json` | ArcoD addon manifest |
| `/h/search?q=...` | ArcoD search |
| `/h/stream/<id>` | ArcoD stream resolution |
| `/h/web` | ArcoD browser test page |
| `/g/stream/<id>` | NetEase stream resolution |
| `/health` | Worker health check |

NetEase uses the Naihee Meting-compatible API by default (`https://meting.naihee.com/api`). The endpoint can be overridden with `NETEASE_METING_BASE_URL`. CloudChewie was tested but returns only 30-second previews for playback, so it is not used as an audio fallback.

Monochrome remains unchanged on the main route. NetEase is isolated and is not an automatic fallback.

## Development and tests

Requires Node.js 20+.

```bash
npm install
npm run dev
npm test
npm run build
npm run dev:worker
```

## Disclaimer

This community-maintained addon depends on third-party upstream providers. Users are responsible for complying with applicable laws and third-party terms. No audio files are stored by this addon.


## Isolated provider addons

The default addon at `/` remains Monochrome-only. Alternative sources are exposed independently:

| Route | Provider |
|---|---|
| `/a` | Qobuz-DL |
| `/b` | LastBabe |
| `/c` | Monochrome |
| `/d` | Deezer |
| `/e` | Eljohnzc |
| `/f` | Instable |
| `/g` | NetEase |
| `/h` | ArcoD |
| `/h/web` | ArcoD browser test page |
| `/i` | Soundfean |
| `/j` | Audius original FLAC |
| `/k` | Internet Archive FLAC |
| `/l` | Jamendo FLAC |

Each route exposes the usual addon manifest, `search`, and `stream` resources. These routes are isolated: a provider does not silently substitute results or audio from another provider. Jamendo requires the `JAMENDO_CLIENT_ID` Worker variable; without it, Jamendo search returns no results.
