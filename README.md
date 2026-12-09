# Lossless Extension

Self-hosted lossless audio addon for Echo Music.

- The normal addon route (`/`) **aggregates search results** from ArcoD, Soundfean/Qobuz mirror, NetEase, JOOX, and Monochrome. Matching recordings are grouped while retaining their playable source IDs.
- NetEase is also available separately at **`/g`** for testing.
- ArcoD is also available separately at **`/h`**, with its own browser test page at **`/h/web`**.
- JOOX is available separately at **`/m`**, with its own browser test page at **`/m/web`**. JOOX stream URLs are requested at `br=999` and checked for the FLAC file signature before playback.
- Internet Archive's general FLAC catalog is available separately at **`/n`** and **`/n/web`**.
- Live Music Archive's etree concert catalog is available separately at **`/o`** and **`/o/web`**. Both Archive routes verify the actual `fLaC` signature before returning a stream.

## Cloudflare Workers deployment

1. Import this repository in **Cloudflare Dashboard → Workers & Pages**.
2. Add `QOBUZ_ID_SECRET` under **Settings → Variables and Secrets**.
3. Deploy with `npm run deploy:worker`.

Check `/health` for `{"ok":true}`, then add the base Worker URL in Echo Music → Settings → Sources → Add an Addon.

## Routes

| URL | Purpose |
|---|---|
| `/` | Aggregated multi-source search and source-aware FLAC stream resolution |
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
| `/m/web` | JOOX browser test page |
| `/n` or `/n/manifest.json` | Internet Archive FLAC addon manifest |
| `/n/search?q=...` | Internet Archive general FLAC search |
| `/n/stream/<id>` | Internet Archive verified FLAC stream |
| `/n/web` | Internet Archive browser test page |
| `/o` or `/o/manifest.json` | Live Music Archive FLAC addon manifest |
| `/o/search?q=...` | etree live-concert FLAC search |
| `/o/stream/<id>` | Live Music Archive verified FLAC stream |
| `/o/web` | Live Music Archive browser test page |
| `/g/stream/<id>` | NetEase stream resolution |
| `/health` | Worker health check |

The `/` search queries the five remaining audio sources concurrently: ArcoD, Soundfean/Qobuz mirror, NetEase, JOOX, and Monochrome. It merges duplicate recordings and preserves each provider candidate so playback can try the available sources for the selected recording. Soundfean remains enabled despite previously observed intermittent HTTP 401 errors; it is retained for further testing. Japanese/Vocaloid searches are additionally expanded with title, alias, and artist metadata from the public VocaDB API; VocaDB supplies metadata only and never contributes an audio stream. OTOTOY and mora are not included as audio providers because full downloads are purchase-gated and no suitable public streaming API has been confirmed. Every stream provider must return a playable result, and sources that support it are checked for a real FLAC signature before playback.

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

The default addon at `/` aggregates the five active sources listed above. The same providers remain exposed independently:

| Route | Provider |
|---|---|
| `/c` | Monochrome |
| `/g` | NetEase |
| `/h` | ArcoD |
| `/h/web` | ArcoD browser test page |
| `/i` | Soundfean |
| `/m` | JOOX FLAC |
| `/n` | Internet Archive (general FLAC catalog) |
| `/n/web` | Internet Archive browser test page |
| `/o` | Live Music Archive (etree FLAC catalog) |
| `/o/web` | Live Music Archive browser test page |

Each route exposes the usual addon manifest, `search`, and `stream` resources. These routes are isolated: a provider does not silently substitute results or audio from another provider.

## Removed unavailable providers

The following providers were removed from the Worker code and route registry after repeated failures. They are documented here for reference only and are **not active sources**:

| Provider | Last known issue | Upstream link |
|---|---|---|
| LastBabe | Backend unavailable; the service reported that nothing was running. | https://lastbabe.velixir.run |
| Deezer addon backend | Returned invalid JSON and/or HTTP errors instead of usable addon results. | https://dzr.tabs-vs-spaces.wtf |
| Eljohnzc | Returned an HTML page where the addon expected JSON. | https://eljohnzc-addon.de.deplexo.com/ |
| Qobuz-DL | Repeated search failures; no usable verified FLAC results in the user's tests. | https://qobuz-dll.foreyou.workers.dev |
| Instable | Repeated search failures; no usable verified FLAC results in the user's tests. | https://instable.arcod.xyz |
| Audius | Returned no useful FLAC results for the tested searches; its catalog mainly contains creator uploads. | https://discoveryprovider.audius.co |
| Jamendo | Returned no useful FLAC results for the tested searches; also required a separate API client ID. | https://www.jamendo.com |

These entries describe the last tested behavior, not a guarantee that the upstream services will remain unavailable forever. They can be reconsidered only after their APIs work reliably and return verifiable FLAC streams.

The two Archive routes are deliberately isolated experiments, not part of the five-source main catalog. Internet Archive has broad archival coverage but inconsistent metadata and relevance; Live Music Archive is restricted to the etree concert collection. They stay out of the default search until live tests confirm useful matches, speed, and stable FLAC playback.

## Adding a provider

A new provider is not considered integrated merely because it has an isolated letter route. Every new audio provider must also be registered in the main aggregated search (PrimaryFallbackProvider.searchAllSources), assigned a playback priority (sourcePriority), added to source-aware stream resolution (getStream), and covered by aggregation and playback tests. Only providers that can supply a verified lossless stream should enter the default playable catalog. Metadata-only databases such as VocaDB may expand searches, but must never be represented as audio sources.
