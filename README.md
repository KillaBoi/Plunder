## Plunder

> One Electron app that claims every free Fortnite Item Shop item for you with Pirate Shop Access, straight through the same `.data` API the fortnite.com website uses.

![Node](https://img.shields.io/badge/node-%3E%3D%2020-3c873a?logo=node.js&logoColor=white)
![Electron](https://img.shields.io/badge/electron-45-47848f?logo=electron&logoColor=white)
![License](https://img.shields.io/badge/license-WTFPL-2ea44f)
![Session](https://img.shields.io/badge/session-local%20only-39e6c3)

![Plunder screenshot](docs/screenshot.png)

I pulled a Pirate Token and did not feel like clicking four hundred Claim buttons by hand over the next two weeks, so here we are. Plunder signs in to fortnite.com once, reads the Item Shop the same way the website does, and claims everything that is free. No game client, no clicking through the shop, no page rendering for the actual claims. Just HTTP.

It comes as a desktop app (Electron) or as a plain Node server with a web UI. Both share the same code.

> [!IMPORTANT]
> This is unofficial automation and it goes against Epic's Terms of Service. An account with a Pirate Token on it is worth something, so the tool is deliberately slow and human-paced (3 to 7 seconds between claims, catalog fetched once per shop day), but the risk to your account is yours. Nothing here is endorsed by Epic.

```
  step          what goes out                                    what comes back
  ─────────────────────────────────────────────────────────────────────────────────────
  0  sign in    fortnite.com login in a real Chromium window  ->  EPIC_AUTH cookie, kept locally
  1  shop       GET  /item-shop.data                          ->  every offer, price, ownership status
  2  csrf       GET  /item-shop/resources/csrf-token.data     ->  a one-time csrfToken
  3  claim      POST /item-shop/purchase.data                 ->  success + the items you were granted
                  csrfToken + offerId + expectedTotalPrice=0
  ─────────────────────────────────────────────────────────────────────────────────────
  Bundles go first, then single items. Only offers that cost 0 V-Bucks are ever touched.
```

## The short version

1. You sign in through a real browser window, once. The HttpOnly session cookie stays on your machine in `data/`.
2. The app pulls `/item-shop.data`, a 2.4 MB React Router payload with every section, offer, price and ownership flag. Among other things it tells us which offers the Pirate Shop has marked free (`delilahExcluded: false`, `finalPrice: 0`).
3. Anything that is free, not excluded and not already owned gets claimed with the exact request the website's own Confirm button sends.
4. Auto-plunder repeats this right after the daily reset and a few times a day in between, so new items get picked up without hammering the API.

> __Why the website instead of the game services?__ Third-party tools usually go through the Fortnite game client's OAuth and `fortnite-public-service` endpoints. That is the path Epic watches most closely and it breaks more often. The web shop is literally what a human does in a browser, which is why this one uses it. More on that under [Jargon](#jargon-briefly).

## Contents

- [Install](#install)
  - [Option 1: download a release](#option-1-download-a-release-no-build-tools-needed)
  - [Option 2: run from source](#option-2-run-from-source)
- [Start here](#start-here)
- [What each request does](#what-each-request-does)
  - [1. Signing in](#1-signing-in)
  - [2. Reading the shop](#2-reading-the-shop)
  - [3. Claiming an item](#3-claiming-an-item)
- [The UI, briefly](#the-ui-briefly)
- [Privacy mode](#privacy-mode)
- [When it stops working](#when-it-stops-working)
- [Jargon, briefly](#jargon-briefly)
- [Building a release](#building-a-release)
- [Thanks](#thanks)
- [License](#license)

---

## Install

### Option 1: download a release (no build tools needed)

Grab the build for your system from the [Releases page](https://github.com/KillaBoi/Plunder/releases/latest). No Node, no git, nothing to compile.

| System | File | Notes |
| --- | --- | --- |
| Windows | `Plunder-Setup-x.y.z.exe` | Installer, lets you pick a folder. Or `Plunder-x.y.z-win.zip` if you'd rather not install anything. |
| macOS (Apple Silicon) | `Plunder-x.y.z-arm64.dmg` | Drag to Applications. |
| macOS (Intel) | `Plunder-x.y.z-x64.dmg` | Drag to Applications. |
| Linux | `Plunder-x.y.z.AppImage` | `chmod +x Plunder-*.AppImage`, then run it. |

The builds are not code signed (certificates cost money), so both operating systems will complain the first time:

> [!WARNING]
> **Windows**: SmartScreen says "unknown publisher". Click **More info**, then **Run anyway**. Some antivirus tools flag Electron installers on first sight, that is a false positive.
> **macOS**: "Plunder can't be opened because Apple cannot check it". Open **System Settings, Privacy & Security**, scroll down and click **Open Anyway**. Do that once.

Everything the app stores (login session, claim history, cached images) lives in your user data folder, not next to the executable: `%APPDATA%\Plunder` on Windows, `~/Library/Application Support/Plunder` on macOS, `~/.config/Plunder` on Linux.

### Option 2: run from source

Needs Node 20 or newer. The desktop app also needs Chrome or Edge for the one-time login on Windows (it uses Electron's own Chromium otherwise).

```
git clone https://github.com/KillaBoi/Plunder.git
cd Plunder
npm install
```

Then pick one:

```
npm run electron      # desktop app, recommended
npm start             # or open the authenticated web UI URL printed by the server
```

> [!TIP]
> On Windows, `ELECTRON_RUN_AS_NODE` is sometimes set by other tooling in the shell. If `electron .` prints a plain Node stack trace about `app` being undefined, that variable is the reason. Unset it and try again.

---

## Start here

Press **Log in**. A window opens on `fortnite.com/item-shop`, you sign in with 2FA like normal, and the moment Epic hands back a session the window closes itself and the shop loads in the app. The login is remembered in the app's own profile, so on later launches it usually just works.

A good run looks like this in the log:

```
[info]    Plunder: claiming 398 free items. Bundles go first.
[success] Claimed: Scott Pilgrim Bundle (16 items)
[success] Claimed: The Power of Love (1 item)
[info]    Plunder done. 398 claimed, 0 failed, 398 of 398 processed.
```

Or flip on **Auto-plunder** and leave it. It runs five minutes after the shop resets (00:00 UTC) and double-checks every 1, 3, 6 or 12 hours in between. Each tile also has its own **Claim** button if you only want certain things.

> [!WARNING]
> Only offers priced in V-Bucks that cost 0 are ever claimed. Paid items, real-money packs and anything the Pirate Shop excludes are listed in the grid but never touched. The tool cannot spend V-Bucks even by accident.

| Setting | What it does |
| --- | --- |
| Auto-plunder | Run on a schedule instead of by hand. Off by default. |
| Interval | How often to double-check between daily resets. Default 6 hours. |
| Plunder all | Claim everything free right now, bundles first. |
| Refresh | Force a fresh catalog fetch. Normally you never need this. |
| Log out | Forget the saved session. |

---

## What each request does

| Step | What goes out, what should come back | Why |
| --- | --- | --- |
| Sign in | A real browser window loads `fortnite.com/item-shop` and you log in. The `EPIC_AUTH_<clientId>` cookie is captured once Epic's own CSRF endpoint confirms a signed-in session. | The web session is an HttpOnly cookie minted by fortnite.com's confidential OAuth client. There is no way to get it from an API token, so the browser does it once and we keep the cookie. |
| Read the shop | `GET /item-shop.data`. About 2.4 MB, decoded from React Router's turbo-stream format. | One request gives every offer with its `offerId`, price, `ownershipStatus`, `inDate`/`outDate` and `delilahExcluded` flag. |
| CSRF | `GET /item-shop/resources/csrf-token.data?_routes=routes%2Fitem-shop.resources.csrf-token`. | The purchase endpoint wants a fresh token from the same session. Fetched right before every claim. |
| Claim | `POST /item-shop/purchase.data` as `application/x-www-form-urlencoded` with `csrfToken`, `offerId` and `expectedTotalPrice=0`. | This is byte for byte what the website's Confirm button sends. The response is the loot result: the item types that were granted. |
| Offer detail | `GET /item-shop/offers/{urlName}.data`. About 20 KB. | Only when you click a tile: the big render, every included item with its ownership state, the bundle it belongs to and the dates. Cached for six hours. |

That is two small requests per claim. A full day of 400 offers takes about half an hour at the default pacing, which is the point.

### 1. Signing in

In the desktop app the login window is Electron's own Chromium with a persistent profile, so Cloudflare sees a normal browser and the session survives restarts. In web mode the same job is done by Playwright driving your installed Chrome or Edge, and the cookies land in `data/cookies.txt` for curl.

Two cookies matter and one is a trap. `EPIC_AUTH_<clientId>` is the real session. `EPIC_AUTH_SKIP_<clientId>` is what fortnite.com hands to anonymous visitors, and an early version treated it as a finished login and closed the window after three seconds. The check now requires the real cookie plus a CSRF token from Epic before it believes you.

> [!NOTE]
> If Cloudflare refuses to let the login window through at all, the UI has a fallback: sign in with your normal browser, copy the `cookie:` request header from DevTools, paste it in. Ugly, but it always works.

### 2. Reading the shop

The catalog is walked recursively and every object with an `offerId` and a `title` becomes an offer. Duplicates across sections are merged, images are picked from whichever size exists (some layouts ship an empty image object, real-money packs use `tall`/`wide`, vehicles only expose an icon through `filterData`), and each offer gets a status:

```
owned     -> already in the locker, skip
free      -> V-Bucks priced, finalPrice 0, not excluded, inside its date window: claim
paid      -> costs V-Bucks: never
realmoney -> cash pack: never
excluded  -> delilahExcluded: the Pirate Shop does not cover it
expired   -> outside inDate/outDate
```

Claims are tracked in `data/state.json` by `offerId`, so the catalog only needs to be fetched once per shop day. Ownership changes made in the app are applied locally; the next reset fetches the truth again.

### 3. Claiming an item

The claim runner takes every `free` offer, sorts bundles to the front (a bundle usually makes its single items owned too), and walks the list. Each claim fetches a CSRF token, posts the purchase, and records the result. A `success: true` with loot marks the offer claimed, anything else is logged with Epic's error and the offer is marked failed so the next run can retry it. Claims are 3 to 7 seconds apart, with a 60 second cool-down and one retry if Epic answers 429.

> [!CAUTION]
> Nothing here can undo a claim. Items can be cancelled in-game within 24 hours, the app does not do that for you.

---

## The UI, briefly

- The **hero** shows your Pirate Shop end date, how many free items are up, your 2027 token window and the shop reset countdown.
- **Stats** on the right: offers today, free to claim, claimed by Plunder, already owned.
- **Auto-plunder** with its interval and the time until the next check.
- **Filter chips** (All / Free / Claimed / Owned / Paid / Other) and a search box.
- The **grid**: one tile per offer, FREE / OWNED / FAILED badges, a Claim button on anything claimable, a check overlay when it lands.
- **Click a tile** for the detail view, like on the website: the 2048px render on the section background, a slide per included item, what you already own, when it leaves the shop, the bundle it belongs to, and a Claim button. No 3D turntable though, Epic's renderer for that is not something we can borrow.
- The **log**: every claim, failure and rate limit, pushed live over Server-Sent Events.

![Bundle detail view](docs/bundle-view.png)

Item artwork is proxied through the local server and cached in `data/img-cache/`. Epic's image CDN only serves requests referred from fortnite.com and started rate-limiting after a few hundred direct loads, so recently used images are reused from a size- and age-bounded local cache after being downloaded through the signed-in session with the right referer.

---

## Privacy mode

Press and hold your username (or right-click it) and a menu appears:

- **Show real name**
- **Blur my name**, a 10px blur, unselectable
- **Pirate alias**, a random name like "Captain Marrow Gale", with a shuffle option

The choice is stored in settings, so it survives restarts, and the alias or mask is also applied to log lines and toasts. Handy for streams and screenshots.

> [!NOTE]
> Blur keeps the real name in the DOM in order to blur it. It is for visuals, not for hiding the name from someone who opens DevTools.

---

## When it stops working

**Session expired.** Epic sessions do not last forever. The UI switches to **Log in again** and Auto-plunder pauses until you do.

**Rate limited.** Epic's edge answers `429` with a `Retry-After` if the shop endpoint is hit too often. The app reads that header, backs off for that long and says so in the log. Fetching once per shop day instead of every few minutes is what keeps this rare.

**Cloudflare challenge.** Node's built-in `fetch` is fingerprinted and challenged instantly; that is why web mode shells out to `curl`, which passes, and why the desktop app sends everything through Chromium. If a challenge still appears in a `curl` run it means the IP is in a temporary cool-down, usually minutes.

**Epic changes the payload.** It is an undocumented internal API. The parser is defensive (unknown offers are skipped, malformed responses are logged), but a big change will need a code update.

---

## Jargon, briefly

| Term | Meaning |
| --- | --- |
| __Pirate Shop Access__ | The 14-day window from a Pirate Token where Item Shop items are free. The website's name for it internally is Delilah. |
| __`delilahExcluded`__ | Flag on an offer saying the Pirate Shop does not cover it. Real-money packs, for example. |
| __`offerId`__ | `v2:/<sha256>`. The identifier the purchase endpoint expects. |
| __`expectedTotalPrice`__ | Price the client believes it is paying. Always `0` here, so a non-free item can never slip through. |
| __turbo-stream__ | React Router's single-fetch encoding: one flat array, objects referencing it by index. `src/turbo-stream.js` decodes it. |
| __`EPIC_AUTH_<clientId>`__ | The HttpOnly cookie holding the fortnite.com web session. |
| __`EPIC_AUTH_SKIP_<clientId>`__ | The anonymous-visitor cookie that is not a session, see above. |

### Reading the code instead

It is laid out in request order:

```
electron/main.js  window, login flow, image proxy fetcher
   -> src/server.js      Express: static UI, REST API, Server-Sent Events
   -> src/redeem.js      shop parsing, claim runner, scheduler, settings
   -> src/epic-client.js the .data API (curl or Chromium transport)
   -> www.fortnite.com
```

```
src/turbo-stream.js   decoder for the .data payloads
src/images.js         image proxy + disk cache
src/session.js        cookie jar helpers for web mode
src/login.js          Playwright login for web mode
scripts/              icon generator, stale-browser cleanup
.github/workflows/   release builds on tag push
```

---

## Building a release

`electron-builder` is configured in `package.json`. The Windows installer, zip, macOS dmg and Linux AppImage all come out of:

```
npm run dist:win      # on Windows
npm run dist:mac      # on macOS
npm run dist:linux    # on Linux
```

Artifacts land in `release/` and are named after the `version` field, for example `Plunder-Setup-1.0.0.exe`.

You do not have to build by hand. Pushing a tag runs `.github/workflows/release.yml`, which builds all three platforms on GitHub's runners and attaches everything to the release:

```
git tag v1.0.0
git push origin v1.0.0
```

The builds are unsigned. Windows SmartScreen will say "unknown publisher" (More info, then Run anyway) and macOS will want you to allow the app in System Settings. Code signing certificates cost money, so that is a later problem.

---

## Thanks

- Epic, for making a shop where a lucky chest can hand you the whole store for two weeks. Please don't ban me for automating the boring part. I love you Tim Sweeney <3
- The fortnite.com team, for building the web shop on top of clean `.data` endpoints instead of making everyone scrape HTML.
- The Fortnite team, especially the artists who designed the entire format, it's fantastic and I love it!
- Everyone who documented React Router's turbo-stream format before I had to.
- My Pirate Token, for existing.

## License

WTFPL, version 2. Do what you want with it. See [LICENSE](LICENSE).

Not affiliated with Epic Games. Fortnite is a trademark of Epic Games, Inc.
