# Lossless Extension

Self-hosted lossless audio addon for Echo Music.

- The normal addon route (`/`) currently uses **Muzo first**, then **NetEase**, then **JOOX**. ArcoD and Monochrome are temporarily disabled on `/` while their upstream issues are investigated.
- NetEase is also available separately at **`/g`** for testing.
- ArcoD is also available separately at **`/h`**, with its own browser test page at **`/h/web`**.
- JOOX is available separately at **`/m`**, with its own browser test page at **`/m/web`**. JOOX stream URLs are requested at `br=999` and checked for the FLAC file signature before playback.
- Muzo Data is available separately at **`/n`**, with its own browser test page at **`/n/web`**. It searches YouTube Music, checks FLAC availability, verifies the `fLaC` signature, and proxies authenticated Range requests without exposing the API key.

## Cloudflare Workers deployment

1. Import this repository in **Cloudflare Dashboard → Workers & Pages**.
2. Add `QOBUZ_ID_SECRET` under **Settings → Variables and Secrets**.
3. Add `MUZO_API_KEY` as a Worker secret (required for `/` and `/n`).
4. Deploy with `npm run deploy:worker`.

Check `/health` for `{"ok":true}`, then add the base Worker URL in Echo Music → Settings → Sources → Add an Addon.

## Routes

| URL | Purpose |
|---|---|
| `/` | Main addon: Muzo → NetEase → JOOX fallback |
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

Muzo is the primary source on `/`. If Muzo returns no usable songs, the addon tries NetEase, then JOOX. ArcoD and Monochrome are intentionally excluded from root search and stream resolution for now; their isolated `/h` and `/c` routes remain available for independent testing. Streams are resolved through the same provider that supplied the search result, avoiding provider-ID or audio-proxy mismatches. NetEase uses its official catalog search and the configured Meting-compatible API for stream resolution, and is also exposed independently at `/g`.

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

The default addon at `/` uses the temporary Muzo → NetEase → JOOX fallback chain. ArcoD and Monochrome are excluded from `/` until their upstream issues are resolved. Other providers remain exposed independently:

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


## BitChord-derived independent utilities

This repository includes adapted, provider-independent media utilities inspired by
[Unknown2077/bitchord-flac-addon](https://github.com/Unknown2077/bitchord-flac-addon)
(GPL-3.0-only). The project is distributed under GPL-3.0 as well.

These utilities are isolated from the music-provider routes and do not add a new
audio catalog or bypass provider authentication:

| Route | Purpose |
|---|---|
| `/o/inspect?data=<base64url>&size=<bytes>&duration=<seconds>` | Inspect a FLAC STREAMINFO header and report codec, sample rate, bit depth, channels, duration, and Hi-Res status. |
| `/p/range?size=<bytes>&range=bytes%3D0-1023&contentRange=bytes%200-1023%2F5000` | Parse a single HTTP byte range and an upstream Content-Range header. Multi-range requests are marked for full-response fallback. |
| `/q/score?candidateTitle=...&candidateArtist=...&title=...&artist=...` | Return a title/artist relevance score for candidate matching. |

All three routes are diagnostic/helper endpoints, not Echo addon manifests. They
are intentionally assigned separate letter prefixes so future provider addons
can receive their own independent prefixes without colliding with these tools.


| `/r/health` | Report in-memory per-route EWMA latency, failures, circuit-breaker state, and effective score. Add `?source=%2Fg` to inspect one route. |

The source-health registry is isolate-local and resets when Cloudflare replaces a Worker isolate; it is diagnostic/ranking state, not durable telemetry.
