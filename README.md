# Lossless Extension

> **Made for [Echo Music](https://github.com/EchoMusicApp/Echo-Music)** — a community-built lossless audio add-on for Echo Music.

Search for music in Echo Music and let this add-on find playable lossless streams. The main address (`/`) searches **five providers at the same time**:

- **Muzo**
- **Kuwo**
- **Kugou**
- **NetEase**
- **JOOX**

If one provider is down, the others can still return results. Each result remembers which provider found it, so playback is sent back to the correct provider.

> **A quick note:** This project depends on other websites and services. They can change, become slow, or stop working. Lossless availability also depends on the track and provider. The add-on checks streams before presenting them as lossless, but it cannot guarantee that every song is available.

---

## What do I need?

To use the add-on, you need:

1. **Echo Music** installed on your device.
2. A deployed copy of this project. The easiest option is a Cloudflare Worker.
3. A Muzo API key if you want to use all five providers on `/`.

You do not need to install anything on your phone besides Echo Music.

## Set it up (Cloudflare)

These steps are for people who are new to Cloudflare.

### 1. Create your Worker

1. Open the [Cloudflare Dashboard](https://dash.cloudflare.com/).
2. Go to **Workers & Pages**.
3. Choose **Create application** → **Worker**.
4. Connect your GitHub account and select this repository, or deploy the project using your preferred Cloudflare workflow.
5. Give the Worker a name and deploy it.

### 2. Add the secrets

Open your Worker, then go to **Settings → Variables and Secrets**.

Add these values:

| Name | Required? | What it does |
|---|---|---|
| `MUZO_API_KEY` | Needed for Muzo (one of the five root providers) | Enables Muzo search and its verified audio proxy. Without it, the other root providers can still be used. |
| `QOBUZ_ID_SECRET` | Strongly recommended | A private random secret used to sign track IDs. Use your own value; do not share it. |

For `QOBUZ_ID_SECRET`, generate a random value with:

```bash
openssl rand -hex 32
```

Save the value somewhere private. Do not put secrets in public source code or screenshots.

### 3. Deploy

After saving the secrets, deploy the Worker:

```bash
npm run deploy:worker
```

If you are deploying through the Cloudflare dashboard, use the dashboard's deploy option instead.

### 4. Check that it works

Open your Worker URL in a browser and visit:

- `https://YOUR-WORKER-URL/health`

You should see:

```json
{"ok":true}
```

Replace `YOUR-WORKER-URL` with your actual Worker address.

### 5. Add it to Echo Music

1. Open **Echo Music**.
2. Open **Settings**.
3. Go to **Sources**.
4. Choose **Add an Addon**.
5. Give it a name, such as `Lossless`.
6. Paste your Worker URL into the server URL field. Use the base URL — do not add `/search`, `/stream`, or `/manifest.json`.
7. Save the addon.

That is it. Search for a song in Echo Music and the add-on can provide matching lossless results when they are available.

---

## Which sources does the main address use?

The normal add-on address, `/`, searches these five providers in parallel:

| Provider | What it does |
|---|---|
| **Muzo** | Searches YouTube Music and checks whether a verified FLAC stream is available. |
| **Kuwo** | Searches Kuwo and accepts streams only after checking the FLAC data. |
| **Kugou** | Searches Kugou and verifies the returned FLAC stream before playback. |
| **NetEase** | Searches the NetEase catalog and resolves streams through its configured Meting-compatible service. |
| **JOOX** | Searches JOOX and checks the stream data before playback. |

The add-on does not simply trust a provider's quality label. Where supported, it checks the actual audio data before treating a stream as FLAC.

## Other provider routes (not used by the main search)

The routes below are kept separate for testing or compatibility. **They are not part of the normal `/` search**, so their results will not appear in the main search.

| Route | Provider | Why it is not included in `/` |
|---|---|---|
| `/a` | Qobuz-DL | Its resolver has returned upstream authorization errors, so it has not been reliable enough for the main search. |
| `/b` | LastBabe | The upstream service has been unavailable, so it cannot be relied on for normal playback. |
| `/c` | Monochrome | Playback has had intermittent buffering and upstream failures. It stays isolated while those issues are investigated. |
| `/d` | Deezer | Previous testing did not provide reliable enough search and playback for the main source list. |
| `/e` | Eljohnzc | Previous testing did not provide reliable enough search and playback for the main source list. |
| `/f` | Instable | Previous testing did not provide reliable enough search and playback for the main source list. |
| `/h` | ArcoD | It has had upstream and playback reliability problems, so it remains separate from the main search. |
| `/i` | Soundfean | Its resolver has returned upstream authorization errors and is not dependable enough for the main search. |
| `/j` | Audius | It focuses on original uploads rather than broad mainstream catalog coverage, so it is not a good fit for the main search. |
| `/k` | Internet Archive | Its music catalog has not been useful enough for the type of everyday music search this add-on is designed for. |
| `/l` | Jamendo | It has a more limited independent-music catalog and needs a separate Jamendo Client ID. It is kept optional rather than enabled for everyone. |

These routes may still work, but they are experimental or have known limitations. Keeping them separate prevents an unreliable provider from making the main search less predictable.

### Extra test pages

Some providers used by the main search also have their own route for testing:

| Route | Provider |
|---|---|
| `/g` | NetEase |
| `/m` | JOOX |
| `/n` | Muzo |
| `/s` | Kuwo |
| `/t` | Kugou |

These are separate provider endpoints. The normal Echo Music setup should use the base Worker URL, not one of these letter routes.

---

## Useful URLs

| URL | Purpose |
|---|---|
| `/` | Main combined search page |
| `/manifest.json` | Main Echo Music add-on manifest |
| `/search?q=SONG` | Search the five main providers |
| `/stream/TRACK_ID` | Resolve a track for playback |
| `/health` | Check whether the Worker is running |
| `/g/web`, `/m/web`, `/n/web`, `/s/web`, `/t/web` | Browser test pages for individual main providers |

---

## Run it on your computer

If you want to work on the code instead of deploying it right away, install [Node.js 20 or newer](https://nodejs.org/).

Open a terminal in the project folder and run:

```bash
npm install
npm run dev
```

Run the tests and build with:

```bash
npm test
npm run build
```

To run the Cloudflare Worker locally:

```bash
npm run dev:worker
```

---

## Disclaimer

- This is an unofficial, community-maintained project. It is not affiliated with or endorsed by music providers.
- The add-on does not host a music library. It requests metadata and stream information from third-party services and passes playable streams to the client.
- Third-party services can change or stop working at any time. Maintenance is provided on a best-effort basis.
- You are responsible for how you deploy and use this software, including compliance with applicable laws and third-party terms of service.
- Provider names and trademarks belong to their respective owners.

## Credits and license

The original source files and provider implementations are credited to **Silly Kat**. This project also includes community contributions and additional provider integrations. See the source files and their respective licenses for details.

Licensed under the **GNU General Public License v3.0 (GPL-3.0)**. See [LICENSE](LICENSE).
