# Lossless Extension

Self-hosted lossless audio addon for Echo Music.

- The normal addon route (`/`) now combines search results from **Muzo, Kuwo, Kugou, NetEase, and JOOX** into one index. The providers are queried concurrently; one provider failing does not hide results from the others. ArcoD and Monochrome remain isolated from `/` while their upstream issues are investigated.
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
| `/` | Combined search index: Muzo + Kuwo + Kugou + NetEase + JOOX |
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

The `/` route queries Muzo, Kuwo, Kugou, NetEase, and JOOX concurrently and combines their results into one index. A failure in one catalog does not prevent results from the others from appearing. Each result retains a signed ID identifying its originating provider, so stream resolution and audio proxying continue through the correct source. ArcoD and Monochrome are intentionally excluded from root search and stream resolution for now; their isolated `/h` and `/c` routes remain available for independent testing. NetEase uses its official catalog search and the configured Meting-compatible API for stream resolution, and is also exposed independently at `/g`.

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

The default addon at `/` combines results from Muzo, Kuwo, Kugou, NetEase, and JOOX into a single concurrent search index. ArcoD and Monochrome are excluded from `/` until their upstream issues are resolved. Other providers remain exposed independently:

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
| `/s` | Kuwo FLAC |
| `/t` | Kugou FLAC |

Each route exposes the usual addon manifest, `search`, and `stream` resources. These routes are isolated: a provider does not silently substitute results or audio from another provider. Jamendo requires the `JAMENDO_CLIENT_ID` Worker variable; without it, Jamendo search returns no results.


## New isolated providers (experimental)

| Route | Provider | Scope |
|---|---|---|
| `/s` | Kuwo | Public catalog search; only rows marked FLAC are returned. Stream URLs are accepted only after the actual FLAC STREAMINFO header is verified. |
| `/t` | Kugou | Public catalog search; only rows with a Super Quality hash are returned. Stream URLs are accepted only after the actual FLAC STREAMINFO header is verified. |

Both providers have independent routes and are also queried as part of the combined `/` search index. They use public third-party resolver endpoints; availability and catalog access can change. If a resolver requires an account, returns a lossy format, or does not provide a valid FLAC stream, the provider returns no playable stream rather than labelling it lossless. Browser test pages: `/s/web` and `/t/web`.


## Experimental isolated providers

- **Kuwo:** `/s` and `/s/web`. Metadata is normalized from Kuwo's `MUSICRID`/`SONGNAME` fields; only verified full-length FLAC streams are accepted.
- **Kugou:** `/t` and `/t/web`. Playback resolves the lossless `sqhash`, verifies FLAC STREAMINFO, and reuses the validated CDN URL for Range requests.

Both routes remain independently available for testing while also participating in the combined `/` search index.
