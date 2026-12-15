# Lossless Extension

> **Made for [Echo Music](https://github.com/EchoMusicApp/Echo-Music).** A community-built music search and playback extension.

[![Step 1 - Fork on GitHub](https://img.shields.io/badge/1-Fork%20on%20GitHub-181717?logo=github&logoColor=white)](https://github.com/UNIVERSAL-VLAD/lossless-extension/fork)
[![Step 2 - Open Cloudflare](https://img.shields.io/badge/2-Open%20Cloudflare-F38020?logo=cloudflare&logoColor=white)](https://dash.cloudflare.com/?to=/:account/workers-and-pages)

**You do not need to download the ZIP, install a program, or use a terminal.** Follow the buttons and screenshots/labels described below.

## What does this do?

Lossless Extension searches five music providers at the same time:

- Muzo
- Kuwo
- Kugou
- NetEase
- JOOX

It can return available lossless tracks and play them through Echo Music.

### You can also use it directly in a browser

**The browser version is a complete music player, not just a test page.** After deployment, open your Worker address in Chrome, Firefox, Edge, or another modern browser. You can:

1. Search for a song, artist, or album.
2. See the search results, artwork, provider, and quality information.
3. Press a result to play it.
4. Use the audio controls at the bottom to pause, resume, or seek.

You do not need Echo Music to use the browser player. The same main service is used by the browser player and the Echo Music extension. Actual song availability depends on the providers, and a browser must support the audio format returned for that track.

## Before you start

You need:

- A GitHub account.
- A free Cloudflare account.
- A phone or computer with a web browser.
- Echo Music only if you also want to use the extension inside Echo Music.
- A free Muzo API key. The instructions below show exactly how to get it.

**Important: why do I have to make a fork?**

Cloudflare only lets you connect repositories that your GitHub account (or an organization you manage) is allowed to give Cloudflare access to. The original repository belongs to the project owner, so a new user cannot directly connect it to their own Cloudflare account just because it is public.

That means the personal-Worker setup below uses a GitHub fork. Cloudflare deploys from your fork. When you want the newest project version, use GitHub's **Sync fork** button; Cloudflare then automatically deploys the update from your fork.

If you do not want to manage a fork, you can use a shared Worker address if the project owner provides one. A shared Worker is maintained by its owner; it is not a separate Worker in your Cloudflare account.

---

# Part 1 — Make your own copy on GitHub

This is called a **fork**. It is just a copy of the project in your GitHub account. You do not need to understand or edit the code.

1. Press the **Fork on GitHub** button at the top of this page.
2. GitHub opens a page titled **Create a new fork**.
3. Find the box named **Owner**. Leave your own GitHub account selected.
4. Find **Repository name**. Leave the suggested name as `lossless-extension`.
5. If you see a checkbox named **Copy the main branch only**, leave it checked. The project only needs the `main` branch for deployment.
6. Press the green **Create fork** button.
7. Wait until GitHub opens your new repository. Check that the address looks like `github.com/YOUR-USERNAME/lossless-extension`.

You now have your own copy. Keep this GitHub page open; you will need it in the next part.

# Part 2 — Create your Worker on Cloudflare

A **Worker** is the small online server that runs the extension. It will belong to your Cloudflare account.

## Step 1: Open Cloudflare

1. Press the **Open Cloudflare** button at the top of this page.
2. If Cloudflare asks you to sign in, enter your email and password.
3. If you do not have an account, press **Sign up** and follow the account creation steps.
4. If Cloudflare asks you to verify your email, open the email from Cloudflare and press its verification link.
5. Return to the Cloudflare dashboard.

## Step 2: Start creating the Worker

1. In the left-hand menu, find **Workers & Pages** and click it.
2. On the Workers & Pages page, click **Create application**.
3. Choose **GitHub** or **Connect to Git** (the wording can vary slightly).
4. If a GitHub authorization page appears, check that it says **Cloudflare Workers & Pages**.
5. Click **Authorize** or **Install & Authorize**.
6. If GitHub asks which repositories Cloudflare can access, choose **Only select repositories** if that option is available.
7. Select your fork: `YOUR-USERNAME/lossless-extension`. Do not select another person's repository.
8. Click **Install**, **Save**, or **Connect** to finish giving Cloudflare access.
9. Return to Cloudflare. If the repository list is empty, look for **Add account** or **Add GitHub account**, select your GitHub account, and repeat the authorization.

## Step 3: Select your project

1. In Cloudflare's repository list, click `lossless-extension` under your GitHub username.
2. If Cloudflare asks you to choose a branch, select **main**.
3. If Cloudflare asks for a project or Worker name, enter exactly:

   `lossless-extension`

   This name is important. Do not add spaces or change the spelling.

## Step 4: Enter the build settings

Cloudflare may show a page called **Build settings**, **Configure your project**, or similar.

Enter these values:

| Box on Cloudflare | What to enter |
|---|---|
| Production branch | `main` |
| Root directory | `/` or leave the default |
| Build command | `npm run build` |
| Deploy command | `npx wrangler deploy` |

If you see a **Build output directory** box, leave it empty. This project is a Worker, not a static website.

Check the Worker name one more time: it must be `lossless-extension`.

1. Review the settings.
2. Click **Save and Deploy**.
3. Wait until Cloudflare says the deployment is successful. The first deployment can take a few minutes.

If Cloudflare shows an error, do not keep changing random settings. Check the troubleshooting section below.

# Part 3 — Get your free Muzo API key

Muzo is one of the five providers. It needs a key so your Worker can send requests to it.

1. Open [https://data.kouzu.in/](https://data.kouzu.in/).
2. On the website, find and click **Get a free key**. If you cannot find it, open [Muzo's API documentation](https://data.kouzu.in/docs).
3. Create an account if the website asks you to.
4. Sign in.
5. Open the account, dashboard, or API key section shown on the website.
6. Copy the API key. It should start with `muzo_live_`.
7. Keep the key private. Do not paste it into a GitHub file, a public message, or the README.

# Part 4 — Add the Muzo key to Cloudflare

1. Return to [Cloudflare Dashboard](https://dash.cloudflare.com/).
2. In the left menu, click **Workers & Pages**.
3. Click your Worker named **lossless-extension**.
4. At the top of the Worker page, click **Settings**.
5. Find **Variables and Secrets**. Click it if it is a separate tab or section.
6. Click **Add** or **Add variable**.
7. Choose **Secret** (not plain text variable).
8. In the **Variable name** or **Name** box, type exactly:

   `MUZO_API_KEY`

9. In the **Value** box, paste the key you copied from Muzo.
10. Click **Save** or **Deploy**. If Cloudflare asks you to confirm a new deployment, click **Deploy**.
11. Wait for the deployment to finish.

That is the only API key you need to add. Kuwo, Kugou, NetEase, and JOOX do not require a key from you.

# Part 5 — Check that it works in your browser

1. Open Cloudflare.
2. Click **Workers & Pages**.
3. Click **lossless-extension**.
4. Find the public address ending in `.workers.dev`. It may be shown near the top of the page under **Domains & Routes** or **Visit**.
5. Click that address. It should open the Lossless browser player.
6. Click the search box.
7. Type a normal song or artist name.
8. Press **Search** on the page or press Enter.
9. Wait for the results.
10. Click a result to start playback. The audio player appears at the bottom of the page.

**You can stop here if you only wanted the browser player.** The next part is only needed if you also want to use the extension inside Echo Music.

You can also check the server status by adding `/health` to the Worker address. For example:

`https://YOUR-WORKER.workers.dev/health`

A working server responds with:

```json
{"ok":true}
```

# Part 6 — Add it to Echo Music (optional)

1. Open **Echo Music** on your phone.
2. Tap your profile picture in the top-right corner.
3. Tap **Extensions**.
4. Find **Add new**.
5. Tap **Add Custom Server**.
6. In the name box, type `Lossless`.
7. In **Server URL**, paste your Worker address, for example `https://YOUR-WORKER.workers.dev`.
8. Do not add `/health`, `/search`, `/stream`, or any letter route to the end.
9. Save the server.
10. If Echo Music shows an enable switch, turn it on.
11. Return to search in Echo Music and search for a song.

---

# How to get future updates

Your Worker watches the `main` branch of **your fork**. It does not automatically copy changes from the original project.

When you want the newest version:

1. Open your fork on GitHub: `https://github.com/YOUR-USERNAME/lossless-extension`.
2. Make sure you are on the **main** branch.
3. Look above the file list for **Sync fork**.
4. Click **Sync fork**.
5. Click **Update branch**.
6. Wait for GitHub to finish updating your fork.
7. Cloudflare detects the new commit on your fork's `main` branch and starts a deployment automatically.
8. In Cloudflare, open **Workers & Pages** → **lossless-extension** → **Deployments** to see whether the new deployment succeeded.

If GitHub says your fork has conflicts and cannot be updated automatically, stop there. Do not delete files or choose **Force update** without understanding the changes.

---

# Which providers are included?

The main service searches all five providers:

| Provider | What it does |
|---|---|
| **Muzo** | Searches YouTube Music and checks stream data before accepting a FLAC result. Requires your `MUZO_API_KEY`. |
| **Kuwo** | Searches Kuwo and checks the returned audio before accepting it as FLAC. |
| **Kugou** | Searches Kugou and verifies the returned audio before playback. |
| **NetEase** | Searches NetEase and resolves streams through its configured service. |
| **JOOX** | Searches JOOX and checks stream data before playback. |

The extension checks audio data where supported; it does not blindly trust a provider's quality label. Not every song is available in lossless quality.

## Other providers (experimental, separate routes)

These are not included in the main search because previous tests found reliability or catalog limitations.

| Route | Provider | Why it is separate |
|---|---|---|
| `/a` | Qobuz-DL | Resolver returned upstream authorization errors. |
| `/b` | LastBabe | Upstream service was unavailable. |
| `/c` | Monochrome | Intermittent buffering and upstream failures. |
| `/d` | Deezer | Search and playback were not reliable enough. |
| `/e` | Eljohnzc | Search and playback were not reliable enough. |
| `/f` | Instable | Search and playback were not reliable enough. |
| `/h` | ArcoD | Upstream and playback reliability problems. |
| `/i` | Soundfean | Resolver returned upstream authorization errors. |
| `/j` | Audius | Focuses on original uploads rather than a broad mainstream catalog. |
| `/k` | Internet Archive | Not useful enough for typical music searches. |
| `/l` | Jamendo | Smaller independent-music catalog; requires a separate Jamendo Client ID. |

## Browser test pages

These pages let you test one provider at a time. They are optional; the normal browser player at the Worker address searches all five main providers.

| Address ending | Provider |
|---|---|
| `/g/web` | NetEase |
| `/m/web` | JOOX |
| `/n/web` | Muzo |
| `/s/web` | Kuwo |
| `/t/web` | Kugou |

---

# Troubleshooting

### I cannot find my GitHub repository in Cloudflare

- Make sure you created the fork in Part 1.
- Make sure you are signed in to the same GitHub account in the browser.
- In Cloudflare, choose **Add account** or **Add GitHub account** if shown.
- On GitHub, open **Settings** → **Applications** → **Installed GitHub Apps** and check that **Cloudflare Workers & Pages** has access to your fork.

### Cloudflare says the Worker name is wrong

The Worker name must be exactly `lossless-extension`. Open the project settings and correct the name.

### The deployment fails

- Open your Worker in Cloudflare.
- Click **Deployments** or **Builds**.
- Open the failed deployment to see the error.
- Check that the production branch is `main`, the build command is `npm run build`, and the deploy command is `npx wrangler deploy`.

### The browser page opens but search does not work

- Check that `/health` returns `{"ok":true}`.
- Check that the `MUZO_API_KEY` secret is saved with the exact name `MUZO_API_KEY`.
- Check whether the Muzo account has remaining daily credits.
- Try another song. A provider may not have every track.

### Search works but a song will not play

Not every provider has every song, and a browser may not support every audio stream. Try another result or another song.

### Echo Music cannot find the server

Paste only the base Worker address, such as `https://YOUR-WORKER.workers.dev`. Do not add `/health` or another path.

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
