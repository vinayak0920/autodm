<p align="center">
  <img src="src/cloud/public/assets/apavin-logo.png" width="72" alt="Apavin">
</p>

<h1 align="center">AutoDM</h1>
<p align="center"><b>by <a href="https://apavin.com/autodm">Apavin</a></b><br>
Someone comments "LINK" on your reel, they get your link in DMs. Free and open source.</p>

<p align="center">
  <a href="https://apavin.com/autodm"><b>Use it free at apavin.com/autodm</b></a> ·
  <a href="#self-host-one-account">Self-host</a> ·
  <a href="#hosted-mode-many-accounts">Run the hosted version</a>
</p>

<p align="center"><img src="docs/landing.png" width="860" alt="AutoDM landing page"></p>

---

AutoDM is a free alternative to ManyChat-style Instagram auto DMs, on **Meta's official Instagram API**. No password sharing, no browser bots, no scraping.

- **Comment to DM.** A keyword on any post, or only on the reels you pick, sends a private DM with your link button. Optional public reply under the comment.
- **Keyword DMs, story replies and story mentions.** Each gets its own rules.
- **Feels human.** Up to five versions of each message picked at random, with the person's username filled in.
- **Safe by default.** Webhook signatures checked, duplicate deliveries ignored, a cooldown per person, and sending capped below Meta's hourly limit.
- **Two ways to run it.** Self-host one account from a `rules.json` with zero dependencies, or run the hosted mode where many people connect their own Instagram with one click, as apavin.com/autodm does.

> Not affiliated with or endorsed by Meta or Instagram.

## Use it free

Go to **[apavin.com/autodm](https://apavin.com/autodm)**, sign in with a free Apavin account, click **Connect Instagram**, and write your first rule. You need an Instagram Business or Creator account with "Allow access to messages" switched on (Settings → Messages and story replies → Message controls → Connected tools).

| Rules editor with a live tester | Activity | Phone |
| --- | --- | --- |
| <img src="docs/rules.png" width="420" alt="Rules editor"> | <img src="docs/activity.png" width="420" alt="Activity feed"> | <img src="docs/mobile.png" width="160" alt="Dashboard on a phone"> |

## What Instagram allows

Instagram only lets a business message people who reached out first, so AutoDM replies to:

| Trigger | When it fires | Limits from Meta |
|---|---|---|
| `comment` | Someone comments on your post or reel | One private reply per comment, within 7 days |
| `dm` | Someone sends you a DM | Reply within 24 hours of their message |
| `story_reply` | Someone replies to your story | Same as DMs |
| `story_mention` | Someone mentions you in their story | Same as DMs |

It **cannot** cold DM people who never interacted with you. No tool on the official API can.

## Self-host one account

### Try it locally in 2 minutes

Requires **Node.js 20+**.

```bash
git clone https://github.com/vinayak0920/autodm.git
cd autodm
cp .env.example .env               # set IG_APP_SECRET and WEBHOOK_VERIFY_TOKEN to anything for now
cp rules.example.json rules.json
npm run dev                        # dry run: logs what it would send
```

In another terminal:

```bash
npm run test-webhook -- comment "send me the guide" priya
npm run test-webhook -- dm "how much does it cost?"
npm run test-webhook -- story_reply "love this"
```

The first terminal shows exactly which DM would be sent. When your rules behave the way you want, connect it to Instagram.

---

### Connecting your Instagram

You'll need an Instagram **Business or Creator** account (Settings → Account type and tools → Switch to professional account). No Facebook Page is needed.

#### 1. Turn on message access in Instagram
In the Instagram app: **Settings → Messages and story replies → Message controls → Connected tools → Allow access to messages** → On.

#### 2. Create a Meta app
1. Go to [developers.facebook.com/apps](https://developers.facebook.com/apps) → **Create app**.
2. Pick the use case **"Manage messaging & content on Instagram"**.
3. In the left menu open **Instagram → API setup with Instagram login**.

#### 3. Get your token and secret
On the API setup page:
1. Under **Generate access tokens**, click **Add account**, log in with your Instagram account, then click **Generate token**. Copy it into `IG_ACCESS_TOKEN`.
2. Copy the **Instagram app secret** into `IG_APP_SECRET`.
3. Set `WEBHOOK_VERIFY_TOKEN` in `.env` to any random string you make up.

Make sure the app has these permissions: `instagram_business_basic`, `instagram_business_manage_messages`, `instagram_business_manage_comments`.

#### 4. Put the bot online
Meta needs a public **HTTPS** URL. Pick one:

- **Testing from your laptop:** `npx cloudflared tunnel --url http://localhost:3000` (or ngrok). Use the `https://…` URL it prints.
- **Always-on hosting:** see [Deploying](#deploying) below.

Start it for real: `npm start` (with `DRY_RUN=false`).

#### 5. Configure the webhook
Back on the API setup page, under **Configure webhooks**:
1. **Callback URL:** `https://your-url/webhook`
2. **Verify token:** the same value as `WEBHOOK_VERIFY_TOKEN`
3. Click **Verify and save**. The bot logs `Webhook verified by Meta`.
4. Subscribe to the **`comments`** and **`messages`** fields.

Then run `npm run subscribe` to make sure your account itself is subscribed.

#### 6. Go Live and get Advanced Access
This step trips most people up:

- Meta **only delivers webhooks to apps in Live mode** (toggle at the top of the dashboard; it needs a privacy policy URL).
- **Comment webhooks require Advanced Access**, which means passing Meta **App Review** and completing **Business Verification**. DMs and story replies may work before that, but comment-to-DM won't fire until review is approved.

For App Review, request Advanced Access for the three permissions above. Explain that the app replies to people who comment or message your own account, and attach a short screen recording of the bot working. Meta changes these requirements from time to time, so the dashboard is the source of truth.

> 💡 If your webhooks are rejected with "invalid signature", try the main **App secret** from *App settings → Basic* instead of the Instagram app secret.

---

### Writing rules

Edit `rules.json`; changes load automatically. Rules are checked **top to bottom** and the first match wins.

```json
{
  "rules": [
    {
      "name": "free-guide",
      "trigger": "comment",
      "keywords": ["guide", "link"],
      "dm": ["Hey {username|there}! Here's your guide 🎁", "Hi {username|there}! Sending it now ✨"],
      "link": { "title": "Get the guide", "url": "https://example.com/guide" },
      "publicReply": ["Sent! Check your DMs 📩", "Check your inbox 🙌"],
      "cooldownMinutes": 60
    }
  ]
}
```

| Field | Required | Description |
|---|---|---|
| `name` | – | Unique label, shown in logs |
| `trigger` | ✅ | `comment`, `dm`, `story_reply` or `story_mention` |
| `keywords` | ✅* | Word or list of words. Case-insensitive, whole-word match, emoji OK |
| `match` | – | `contains` (default), `exact` (comment is only the keyword), or `any` (every event) |
| `dm` | ✅ | Message, or a list to pick from at random (feels less robotic) |
| `link` | – | `{ "title": "max 20 chars", "url": "https://…" }`, shown as a button |
| `publicReply` | – | Comments only. Public reply(s) under the comment |
| `posts` | – | Only fire on these media IDs (default: all posts) |
| `cooldownMinutes` | – | Don't reply to the same person for this rule again for N minutes (default 60, `0` = off) |
| `enabled` | – | Set `false` to switch a rule off |

\* Not needed when `"match": "any"`.

**Placeholders:** `{username}` is the person's handle. `{name}` is their display name (DM triggers only). Add a fallback with a pipe: `{username|there}` → "there" if unknown.

**Finding a post's media ID:** the bot logs it at `LOG_LEVEL=debug` when someone comments, or use the Graph API `me/media` endpoint.

---

### Deploying

It's a single long-running Node process listening on `PORT`. Anywhere that runs Node or Docker works.

**Docker**
```bash
docker build -t autodm .
docker run -d --name autodm --env-file .env \
  -v $(pwd)/rules.json:/app/rules.json -v insta-data:/app/data -p 3000:3000 autodm
```

**Render / Railway / Fly.io / any VPS:** start command `npm start`, set the `.env` values as environment variables, and attach a persistent disk at `/app/data` (or set `DATA_DIR`) so duplicate protection and the refreshed token survive restarts.

> ⚠️ Free tiers that sleep when idle can miss or delay webhooks. Use an always-on instance.

---

### Configuration

| Variable | Default | Description |
|---|---|---|
| `IG_ACCESS_TOKEN` | – | Long-lived Instagram user token |
| `IG_APP_SECRET` | – | Used to verify webhook signatures |
| `WEBHOOK_VERIFY_TOKEN` | – | Your chosen string for the webhook handshake |
| `IG_USER_ID` | auto | Your Instagram professional account ID |
| `PORT` | `3000` | |
| `DRY_RUN` | `false` | Log instead of sending |
| `LOG_LEVEL` | `info` | `debug` shows every webhook payload |
| `RULES_FILE` | `rules.json` | |
| `DATA_DIR` | `data` | Where state (seen events, cooldowns, refreshed token) is kept |
| `GRAPH_API_VERSION` | `v23.0` | |
| `MAX_SENDS_PER_HOUR` | `600` | Meta's limit for private replies is 750/hour per account |
| `AUTO_REFRESH_TOKEN` | `true` | Refreshes the token daily so it never hits the 60-day expiry |

### Commands

| Command | What it does |
|---|---|
| `npm start` | Run the bot |
| `npm run dev` | Dry run with debug logs |
| `npm run test-webhook -- <type> "<text>" [username]` | Send a fake signed webhook to your local bot |
| `npm run subscribe` | Subscribe your account to `comments,messages` webhooks |
| `npm run refresh-token` | Print a refreshed token |
| `npm test` | Run the test suite |

---

### Troubleshooting

- **"Webhook verification failed":** the dashboard's verify token doesn't match `WEBHOOK_VERIFY_TOKEN`.
- **Verified, but nothing arrives:** check that the app is **Live**, the fields are subscribed (`npm run subscribe`), and "Allow access to messages" is on. Comments also need Advanced Access.
- **"invalid signature":** wrong `IG_APP_SECRET` (see the tip in step 6).
- **Error about the 24-hour or 7-day window:** the person interacted too long ago; Meta won't allow the message.
- **Nothing happens for a keyword:** run with `LOG_LEVEL=debug` and you'll see "matched no rule". Check spelling and rule order.

## Hosted mode (many accounts)

`npm run cloud` (or `AUTODM_MODE=cloud` in Docker) runs the version behind apavin.com/autodm: a landing page, a dashboard, and **Business Login for Instagram**, so each person connects their own account with one click instead of creating a Meta app.

```
Person ──► /autodm/connect ──► instagram.com login ──► /autodm/oauth/callback
                                                        │  60-day token, encrypted (AES-256-GCM)
                                                        │  account subscribed to comments + messages
Meta webhook ──► /autodm/webhook ──► the account's rules ──► private reply / DM
```

### Set up the Meta app (once)

> **Meta apps created since late October 2026 only get Unified login** ("API setup with Instagram login is not available for newer apps"). For those, set `IG_LOGIN_CONFIG_ID` to the id of a Facebook Login for Business configuration, use the app's main App ID and App secret, and follow [docs/app-review.md](docs/app-review.md). People then connect through Meta's login screen and pick their Instagram account; calls go to graph.facebook.com and the token does not expire. The steps below are for older apps that still have Instagram login.

1. [developers.facebook.com/apps](https://developers.facebook.com/apps) → **Create app** → use case **Manage messaging and content on Instagram**.
2. **Instagram → API setup with Instagram login → Set up Instagram business login.** Add the redirect URL `https://YOUR_DOMAIN/autodm/oauth/callback`. Copy the Instagram app ID and secret into `IG_APP_ID` and `IG_APP_SECRET`.
3. **Configure webhooks:** callback `https://YOUR_DOMAIN/autodm/webhook`, verify token = `WEBHOOK_VERIFY_TOKEN`, subscribe to `comments` and `messages`.
4. **App settings → Basic:** privacy policy URL, plus the two callbacks Meta asks for: deauthorize `https://YOUR_DOMAIN/autodm/meta/deauthorize` and data deletion `https://YOUR_DOMAIN/autodm/meta/data-deletion`. AutoDM handles both (signed requests are verified) and shows a deletion status page.
5. Until **App Review** grants Advanced Access to `instagram_business_basic`, `instagram_business_manage_messages` and `instagram_business_manage_comments`, only Instagram accounts added under **App roles → Instagram testers** can connect. Business Verification is needed for that review. Record your screen connecting an account and a comment getting its DM; that is what reviewers ask for.

### Run it

```bash
cp .env.cloud.example .env     # fill in the Meta app, secrets and sign-in mode
npm install                    # only needed for MongoDB storage
npm run cloud
```

Storage is a JSON file in `DATA_DIR` by default, or MongoDB when `MONGODB_URI` is set. Run **one instance** per database: duplicate protection lives in memory and is written behind.

### Deploy on Vercel

This is how apavin.com/autodm runs. `api/index.js` serves the whole hosted mode as one Vercel function, `vercel.json` routes every path to it and runs a daily cron for token refresh. Nothing is kept in memory between requests: each one reads from MongoDB and saves before it answers, and writes merge field by field so requests running at the same time keep each other's changes.

1. Import the repository in Vercel (framework preset: Other). No build step.
2. Add the environment variables from `.env.cloud.example`, plus `MONGODB_URI` (required here) and `CRON_SECRET` (any random string; Vercel sends it to the cron).
3. Deploy. If the app lives under another site's path, as at apavin.com, rewrite `/autodm/*` from that site to this project (see "Hosting it behind your own login").

Works on the Hobby plan for personal use; Vercel's terms ask for Pro when the project is commercial.

### Deploy on Cloudflare

AutoDM runs as a [Cloudflare Container](https://developers.cloudflare.com/containers/) behind a small Worker (`deploy/cloudflare/worker.js`, config in `wrangler.jsonc`). One named instance handles everything and sleeps after 30 idle minutes; state lives in MongoDB, so it carries on after waking. A daily cron trigger (03:17 UTC) wakes it so Instagram tokens are refreshed even on accounts that get no comments for weeks. Needs the Workers Paid plan.

1. Edit `vars` in `wrangler.jsonc` (your `PUBLIC_URL`, `SSO_START_URL`).
2. Add the secrets once: `npx wrangler secret put IG_APP_ID`, then the same for `IG_APP_SECRET`, `WEBHOOK_VERIFY_TOKEN`, `SESSION_SECRET`, `ENCRYPTION_KEY`, `SSO_SECRET` and `MONGODB_URI`. In MongoDB Atlas, allow access from anywhere (0.0.0.0/0), because container IPs are not fixed.
3. Deploy with `npx wrangler deploy` (Docker must be running), or add `CLOUDFLARE_API_TOKEN` and `CLOUDFLARE_ACCOUNT_ID` as GitHub repository secrets and every push to `main` deploys through `.github/workflows/deploy-cloudflare.yml`.
4. Point your site's `/autodm` rewrite at `https://autodm.<your-subdomain>.workers.dev`.

### Hosting it behind your own login

With `AUTH_MODE=sso`, AutoDM trusts a short-lived token from your site instead of having its own accounts. Your site answers `/autodm/start`:

- signed out: send the person to your login, coming back to `/autodm/start`
- signed in: redirect to `/autodm/sso?token=PAYLOAD.SIG`, where `PAYLOAD` is base64url JSON `{"sub": "<user id>", "email": "...", "name": "...", "exp": <unix seconds, at most 10 minutes ahead>}` and `SIG` is base64url HMAC-SHA256 of `PAYLOAD` with `SSO_SECRET`

Each token works once. Everything else under `/autodm` is served by AutoDM, for example through a Next.js rewrite:

```js
// next.config.mjs
async rewrites() {
  return [
    { source: "/autodm", destination: "https://your-autodm-service/autodm" },
    { source: "/autodm/:path*", destination: "https://your-autodm-service/autodm/:path*" },
  ];
}
```

For a personal install, `AUTH_MODE=password` with `ADMIN_PASSWORD` gives you a plain login page instead.

### Hosted mode settings

See [`.env.cloud.example`](.env.cloud.example). The ones people ask about: `MAX_ACCOUNTS_PER_USER` (3), `MAX_RULES_PER_ACCOUNT` (25), `MAX_SENDS_PER_HOUR` (190 per Instagram account, kept under Meta's automated messaging cap).

## How it works

| Part | What it does |
| --- | --- |
| `src/rules.js` | Rule validation and matching: whole-word, exact or any; emoji and non-Latin keywords; `{username|fallback}` placeholders. |
| `src/handler.js` | Turns webhook events into replies with duplicate protection, cooldowns and the public comment reply. Shared by both modes. |
| `src/instagram.js` | Small client for graph.instagram.com with retries, button messages and a plain-text fallback. |
| `src/queue.js` | One send at a time per account, under the hourly cap. |
| `src/cloud/oauth.js` | Business Login for Instagram: authorize URL, code exchange, 60-day token. |
| `src/cloud/engine.js` | One rules engine per connected account, weekly token refresh, reconnect detection. |
| `src/cloud/server.js` | Pages, SSO, the JSON API, webhooks and Meta's deauthorize and data deletion callbacks. |
| `src/cloud/store.js` | State in memory, saved to a JSON file or MongoDB with merging writes. |
| `api/index.js`, `vercel.json` | Hosted mode as one Vercel function, plus the daily token refresh cron. |
| `src/cloud/public/` | Landing page and dashboard. Plain HTML, CSS and JS, no build step, fonts bundled. |

## Contributing

Pull requests are welcome. Keep it dependency-free (MongoDB stays optional) and run `npm test` first: the suite covers the rules engine, both servers, Instagram login, the SSO hand-off, the API and Meta's callbacks against a fake Graph API.

## Responsible use

Follow [Meta's Platform Terms](https://developers.facebook.com/terms/) and [messaging policies](https://developers.facebook.com/docs/messenger-platform/policy/policy-overview). Only send people what they asked for. Spammy automation gets accounts restricted, even through the official API.

---

Made by [Apavin](https://apavin.com) · More [free tools](https://apavin.com/free-tools) · MIT License
