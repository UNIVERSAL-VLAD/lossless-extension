# Lossless Extension

> **Made for [Echo Music](https://github.com/EchoMusicApp/Echo-Music)** — a community-built lossless audio extension.

[![Connect this repository to Cloudflare](https://img.shields.io/badge/Cloudflare-Create%20your%20Worker-F38020?logo=cloudflare&logoColor=white)](https://dash.cloudflare.com/?to=/:account/workers-and-pages)

**Create your own Worker, connected directly to this repository.** No fork or copied repository is needed. When `main` is updated, Cloudflare can automatically build and deploy the latest version to your Worker.

---

## What is this?

Lossless Extension adds lossless music sources to Echo Music. It searches **five providers at the same time**:

- **Muzo**
- **Kuwo**
- **Kugou**
- **NetEase**
- **JOOX**

When a provider has a playable FLAC stream, Echo Music can play it. If one provider is unavailable, the others can still return results.

This project does not host music files. It connects to third-party services, which can change or stop working.

## Install it (no terminal needed)

### Before you start

You need:
- [Echo Music](https://github.com/EchoMusicApp/Echo-Music) installed on your phone.
- A free [Cloudflare account](https://dash.cloudflare.com/sign-up).
- A GitHub account.
- A free Muzo Data API key. You will get this in Step 3.

### 1. Connect the original repository to Cloudflare

Click **Create your Worker** at the top of this page. This opens Cloudflare directly; it does not use the Deploy to Cloudflare template button and does not create a fork.

1. Sign in to Cloudflare or create a free account.
2. Open **Workers & Pages** and select **Create application**.
3. Choose **GitHub** and authorize the Cloudflare Workers & Pages app if asked.
4. Select the original repository: `UNIVERSAL-VLAD/lossless-extension`. Do not select a fork or a personal copy.
5. Select the `main` branch as the production branch.
6. Set the Worker name to exactly `lossless-extension`. This must match the name in the repository\u2019s `wrangler.toml` file.
7. Use these build settings:

| Setting | Value |
|---|---|
| Build command | `npm run build` |
| Deploy command | `npx wrangler deploy` |

8. Select **Save and Deploy** and wait for the first deployment to finish.

Cloudflare will now watch the connected `main` branch. New commits pushed to `main` trigger automatic builds and deployments. Each user gets a separate Worker in their own Cloudflare account, but all can run the code from the same original repository.

### 2. Get your free Muzo key

Muzo is one of the five search providers. It needs an API key to work.

1. Open the [Muzo Data website](https://data.kouzu.in/).
2. Open the [API documentation](https://data.kouzu.in/docs) or choose **Get a free key** on the website.
3. Create your free account and sign in.
4. Open your account/API key area and copy your key. It starts with `muzo_live_`.

Keep this key private. Do not post it in GitHub or share it with anyone.

### 3. Add the Muzo key to your Worker

1. Open the [Cloudflare Dashboard](https://dash.cloudflare.com/).
2. Select **Workers & Pages**, then open the Worker you just deployed.
3. Open **Settings** → **Variables and Secrets**.
4. Choose **Add** and select **Secret**.
5. Set the name to `MUZO_API_KEY`.
6. Paste your Muzo key as the value and save it.
7. If Cloudflare asks you to deploy the change, choose **Deploy**.

That is the only key you need to configure. The other four providers do not need a key from you.

Muzo's free account has a daily request allowance. You can see your usage and remaining credits on the Muzo website.

### 4. Copy your Worker address

1. In Cloudflare, open **Workers & Pages** and select your Worker.
2. Find its public `workers.dev` address. It looks similar to:

   `https://your-worker-name.your-account.workers.dev`

3. Open that address in your browser and add `/health` to the end.

For example: `https://your-worker-name.your-account.workers.dev/health`

You should see:

```json
{"ok":true}
```

If you see that message, your Worker is online.

### 5. Add it to Echo Music

1. Open **Echo Music**.
2. Tap your profile picture in the top-right corner.
3. Open **Extensions**.
4. Scroll to **Add new** and choose **Add Custom Server**.
5. Enter a name, such as `Lossless`.
6. Paste your Cloudflare Worker address into **Server URL**.
7. Save the server and enable it if Echo Music asks.

Use only the main Worker address. Do not add `/health`, `/search`, `/stream`, or a letter such as `/g`.

**Done!** Search for a song in Echo Music. The extension will search its five providers and return available results.

---

## Which providers are included?

The main address (`/`) searches all five providers in parallel:

| Provider | What it does |
|---|---|
| **Muzo** | Searches YouTube Music and checks the actual stream data before accepting a FLAC result. Requires your `MUZO_API_KEY`. |
| **Kuwo** | Searches Kuwo and checks the returned audio before accepting it as FLAC. |
| **Kugou** | Searches Kugou and verifies the returned audio before playback. |
| **NetEase** | Searches NetEase and resolves streams through its configured service. |
| **JOOX** | Searches JOOX and checks the stream data before playback. |

The extension does not rely only on a provider's quality label. It checks the audio stream where supported. Not every song is available in lossless quality.

## Other providers (not included in the main search)

These providers have separate letter routes. They are **not searched by the main `/` address**.

| Route | Provider | Why it is not in the main search |
|---|---|---|
| `/a` | Qobuz-DL | Its resolver has returned upstream authorization errors. |
| `/b` | LastBabe | Its upstream service has been unavailable. |
| `/c` | Monochrome | Playback has had intermittent buffering and upstream failures. |
| `/d` | Deezer | Previous tests did not provide reliable enough search and playback. |
| `/e` | Eljohnzc | Previous tests did not provide reliable enough search and playback. |
| `/f` | Instable | Previous tests did not provide reliable enough search and playback. |
| `/h` | ArcoD | It has had upstream and playback reliability problems. |
| `/i` | Soundfean | Its resolver has returned upstream authorization errors. |
| `/j` | Audius | Its catalog focuses on original uploads and is not suitable for broad everyday music searches. |
| `/k` | Internet Archive | Its catalog has not been useful enough for the music searches this extension is designed for. |
| `/l` | Jamendo | It has a smaller independent-music catalog and requires a separate Jamendo Client ID. |

These routes are kept separate so that experimental or unreliable providers do not affect the main search.

## Provider test pages

The five providers used by the main search also have separate browser pages. These are useful for testing one provider at a time:

| URL path | Provider |
|---|---|
| `/g/web` | NetEase |
| `/m/web` | JOOX |
| `/n/web` | Muzo |
| `/s/web` | Kuwo |
| `/t/web` | Kugou |

You do not need these pages for normal Echo Music setup.

## Troubleshooting

**The Worker page does not open**
- Check that the Worker has finished deploying in Cloudflare.
- Open the `/health` address to check whether it is online.

**Muzo results are missing**
- Check that you added a Secret named exactly `MUZO_API_KEY`.
- Make sure the key starts with `muzo_live_`.
- Check your remaining Muzo credits on the Muzo website.

**The other providers still return results, but Muzo does not**
- This can happen if the Muzo key is missing, invalid, or out of daily credits. The other providers can continue working.

**Echo Music does not find the extension**
- Make sure you pasted the base Worker address, without `/health`, `/search`, or another path.
- Check that the Worker is deployed and that `/health` returns `{"ok":true}`.

---

## Disclaimer

- This is an unofficial, community-maintained project. It is not affiliated with or endorsed by music providers.
- The extension does not host a music library. It requests metadata and stream information from third-party services.
- Third-party services can change or stop working at any time. Maintenance is provided on a best-effort basis.
- You are responsible for how you deploy and use this software, including compliance with applicable laws and third-party terms of service.
- Provider names and trademarks belong to their respective owners.

## Credits and license

The original source files and provider implementations are credited to **Silly Kat**. This project also includes community contributions and additional provider integrations. See the source files and their respective licenses for details.

Licensed under the **GNU General Public License v3.0 (GPL-3.0)**. See [LICENSE](LICENSE).
