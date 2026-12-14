# Lossless Extension

Self-hosted lossless audio addon for Echo Music.

- The normal addon route (`/`) uses **ArcoD first**, then **NetEase**, then **JOOX**, with **Monochrome as the final fallback**.
- NetEase is also available separately at **`/g`** for testing.
- ArcoD is also available separately at **`/h`**, with its own browser test page at **`/h/web`**.
- JOOX is available separately at **`/m`**, with its own browser test page at **`/m/web`**. JOOX stream URLs are requested at `br=999` and checked for the FLAC file signature before playback.
- Muzo Data is available separately at **`/n`**, with its own browser test page at **`/n/web`**. It searches YouTube Music, checks FLAC availability, verifies the `fLaC` signature, and proxies authenticated Range requests without exposing the API key.
- Kuwo is available separately at **`/s`** and **`/s/web`**. Search metadata is normalized from Kuwo's `MUSICRID`/`SONGNAME` fields, and only real FLAC streams with matching duration are accepted.
- Kugou is available separately at **`/t`** and **`/t/web`**. Playback resolves the lossless `sqhash` (not the ordinary MP3 hash), verifies FLAC STREAMINFO, and reuses the validated CDN URL for Range requests.

## Cloudflare Workers deployment

1. Import this repository in **Cloudflare Dashboard → Workers & Pages**.
2. Add `QOBUZ_ID_SECRET` under **Settings → Variables and Secrets**.
3. Add `MUZO_API_KEY` as a Worker secret (required for `/n`).
4. Deploy with `npm run deploy:worker`.

Check `/health` for `{"ok":true}`, then add the base Worker URL in Echo Music → Settings → Sources → Add an Addon.

## Routes

| URL | Purpose |
|---|---|
| `/` | Main addon: ArcoD → NetEase → JOOX → Monochrome fallback |
| `/manifest.json` | Main addon manifest |
| `/g` or `/g/` | NetEase test manifest |
| `/g/manifest.json` | NetEase manifest |
| `/g/search?q=...` | NetEase search |
| `/g/web` | NetEase browser test page |
| `/h` or `/h/manifest.json` | ArcoD addon manifest |
| `/h/search?q=...` | ArcoD search |
| `/h/stream/<id>` | ArcoD stream resolution |
| `/h/web` | ArcoD browser test page |
| `/m` or `/m/manifest.json` | JOOX addon manifest |
| `/m/search?q=...` | JOOX search |
| `/m/stream/<id>` | JOOX FLAC stream resolution |
| `/n` or `/n/manifest.json` | Muzo Data addon manifest |
| `/n/search?q=...` | Muzo Data YouTube Music search |
| `/n/stream/<id>` | Verified Muzo FLAC stream resolution |
| `/n/audio/<id>` | Authenticated, Range-aware FLAC proxy |
| `/n/web` | Muzo Data browser test page |
| `/m/web` | JOOX browser test page |
| `/g/stream/<id>` | NetEase stream resolution |
| `/health` | Worker health check |

ArcoD is the primary source on `/`. If its search or stream is unavailable, the addon tries NetEase, then JOOX; Monochrome is the final fallback. Stream fallbacks require a matching title, artist, and compatible duration (or matching ISRC) to avoid substituting a different recording. NetEase uses the configured Meting-compatible API and is also exposed independently at `/g`.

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

The default addon at `/` uses the ordered ArcoD → NetEase → JOOX → Monochrome fallback chain. Other providers remain exposed independently:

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
| `/m` | JOOX FLAC |
| `/n` | Muzo Data (YouTube Music + verified FLAC) |

Each route exposes the usual addon manifest, `search`, and `stream` resources. These routes are isolated: a provider does not silently substitute results or audio from another provider. Jamendo requires the `JAMENDO_CLIENT_ID` Worker variable; without it, Jamendo search returns no results.
