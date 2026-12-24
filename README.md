# Lossless Extension

Listen to music in **lossless quality (FLAC)** inside the [Echo Music](https://github.com/EchoMusicApp/Echo-Music) app, or directly in your browser.

## Read this first

**There is no APK to download here.** This is an add-on for Echo Music, not a separate app.

The add-on needs a small server on the internet. You will make your own, for free, by pressing a few buttons. You do not need to write code or install anything on a computer, and you only do it once.

You need:

- The **Echo Music** app. If you do not have it, download the APK from [Echo Music Releases](https://github.com/EchoMusicApp/Echo-Music/releases).
- A free [GitHub account](https://github.com/signup).
- A free [Cloudflare account](https://dash.cloudflare.com/sign-up). Cloudflare is the company that will run your server.
- A free [data.kouzu.in account](https://data.kouzu.in/). This is where you get the key for Muzo, the main music source. Step 1 shows you how.

---

## Step 1: Get your free Muzo key

Muzo is the main music source. The key is like a password that lets your server use it.

1. Open [data.kouzu.in](https://data.kouzu.in/).
2. Press **Get a free key** and make an account.
3. Copy the key. It starts with `muzo_live_`.
4. Save it somewhere private, such as your notes app. **Do not show it to anyone.**

## Step 2: Make your server

1. Press this button:

   [![Deploy to Cloudflare](https://deploy.workers.cloudflare.com/button)](https://deploy.workers.cloudflare.com/?url=https://github.com/UNIVERSAL-VLAD/lossless-extension)

2. Sign in to Cloudflare.
3. When it asks for GitHub, connect your GitHub account and allow access.
4. Find the box named `MUZO_API_KEY` and paste your key from Step 1.
5. **Leave everything else as it is.**
6. Press the button at the bottom to create and deploy.
7. Wait until it says it is finished. This can take a few minutes.

> **No `MUZO_API_KEY` box?** Finish anyway, then follow [Add the Muzo key later](#add-the-muzo-key-later).

## Step 3: Copy your server address

1. Open [Cloudflare](https://dash.cloudflare.com/?to=/:account/workers-and-pages) and press **lossless-extension** in the list.
2. Find the address that ends in `.workers.dev` and open it.
3. A music page should appear. Search for a song and press it to check that it plays.
4. Copy the address from the top of your browser. It looks like this:

   `https://lossless-extension.YOUR-NAME.workers.dev`

You can stop here if you only want to listen in the browser.

## Step 4: Add it to Echo Music

1. Open **Echo Music**.
2. Tap your profile picture in the top-right corner.
3. Tap **Extensions**.
4. Find **Add new** and tap **Add Custom Server**.
5. For the name, type `Lossless`.
6. For **Server URL**, paste the address from Step 3.
7. Save. If you see a switch next to it, turn it on.

**Done!** Search for a song in Echo Music and play it.

---

## Something is not working

### Add the Muzo key later

1. Open [Cloudflare](https://dash.cloudflare.com/?to=/:account/workers-and-pages) and press **lossless-extension**.
2. Press **Settings** and find **Variables and Secrets**.
3. Press **Add** and choose **Secret** as the type.
4. For the name, type exactly `MUZO_API_KEY`.
5. For the value, paste your key.
6. Press **Deploy** or **Save**.

### A song does not play in lossless

Not every song exists in lossless quality. Try another song first. If no song works, check that your Muzo key is saved and that your Muzo account still has credits for today. The free key has a daily limit.

### Echo Music cannot find my server

Copy the address again from Step 3. It must start with `https://` and end in `.workers.dev`, with nothing after it.

### Cloudflare shows an error in Step 2

Open **lossless-extension** in Cloudflare, press **Deployments**, and retry the failed one. If it fails again, delete **lossless-extension** from Cloudflare and from your GitHub account, then repeat Step 2.

### How do I get updates?

Your server checks for updates every 6 hours and installs them by itself. To update right now, open your copy of `lossless-extension` on GitHub, then press **Actions** → **Sync upstream updates** → **Run workflow**. If GitHub says that workflows are turned off, turn them on there first.

---

## Where does the music come from?

### Sources that work

You do not have to choose one. The add-on searches all of them for you.

| Source | Good to know |
|---|---|
| **Muzo** | The main source. Needs your free key. |
| **Kuwo** | Works without a key. |
| **Kugou** | Works without a key. |
| **NetEase** | Works without a key. |
| **JOOX** | Works without a key. A backup that is often too busy to answer. |

### Sources that do not work

We tried these and removed them from the add-on.

| Source | Why it was removed |
|---|---|
| **Monochrome** | Too many people were using its public access, so the service closed it. |
| **ArcoD** | Its server has been turned off for some time. |
| **Qobuz-DL** | The service refused our requests. |
| **Soundfean** | The service refused our requests. |
| **LastBabe** | The service was offline. |
| **Deezer** | Search and playback were not reliable. |
| **Eljohnzc** | Search and playback were not reliable. |
| **Instable** | Search and playback were not reliable. |
| **Audius** | Has mostly uploads from independent artists, so most popular songs are missing. |
| **Internet Archive** | Rarely has the songs people search for. |
| **Jamendo** | Has a small catalog of independent music and needs a separate key. |

---

<details>
<summary><b>For developers</b></summary>

- **Build settings:** production branch `main`, build command `npm run build`, deploy command `npx wrangler deploy`.
- **Tests:** `npm ci`, then `npm test`.
- **Health check:** `/health` answers `{"ok":true}`.
- **One source at a time:** each source has its own test page and add-on address: `/n` Muzo, `/s` Kuwo, `/t` Kugou, `/g` NetEase, `/m` JOOX. Add `/web` for the test page, for example `/n/web`.
- **FLAC checks:** the audio data is checked before a stream is reported as FLAC. Quality labels from a source are not trusted.
- **Updates:** the `Sync upstream updates` workflow merges this repository's `main` into your copy with the built-in `GITHUB_TOKEN`. When the same lines conflict, your version is kept. Cloudflare secrets are not touched.

</details>

## Legal

This is an unofficial community project. It is not connected to or approved by any music service, and all names and trademarks belong to their owners. It does not store any music: it asks other services for it, and those services can change or stop at any time. You are responsible for how you use it, including following the law and the terms of those services.

The original source files are credited to **Silly Kat**, with community contributions. Licensed under [GPL-3.0](LICENSE). See also [third-party notices](THIRD_PARTY_NOTICES.md).
