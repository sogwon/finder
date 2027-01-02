# finder

English | [한국어](README.ko.md)

**Drop a folder, get a website.**

finder is a static site hosting server: drag a folder or ZIP file of HTML, CSS and JS into the browser, and it goes live at its own address in seconds. You host it yourself, so the files you upload never leave for an outside service, and Google sign-in lets you decide who can upload and who can view.

## When to use it

- When you want to share an HTML presentation or report with a single link
- When you want to show a prototype or design draft to a colleague right away
- When you want to put a build up so QA or product planning can check it
- When you want to keep a documentation site or demo page up for a little while

There is no server to prepare and no deployment config to write: drop the folder, copy the address, and you're done.

## How it works

1. **Drop** — Drag your build folder, a ZIP file, or HTML and Markdown (`.md`) files anywhere in the window. You can also pick them with a button. When signed in, choose who can see the site first: **Public**, **Domain only** or **Private**.
2. **Get an address** — When the upload finishes, you get an address of the form `domain/name/`. Example: `localhost:3000/sunny-otter-42/`
3. **Update** — In the "My sites" list, click **Update** and drop a new folder to replace everything at the same address. When you no longer need the site, **Delete** it.

## Features

| Feature | Description |
| --- | --- |
| Drag-and-drop deploys | Folders, multiple files, ZIP files and single HTML or Markdown files are supported. When you upload a whole folder, the top-level folder is stripped automatically |
| Markdown rendering | `.md` files open as formatted documents with syntax-highlighted code blocks. Tables, task lists, strikethrough, reference links and GitHub alerts (`> [!NOTE]`) are supported |
| An address per site | Each site automatically gets a readable name like `sunny-otter-42` |
| Zero-downtime updates | The new version is swapped in all at once after it has been fully received, so visitors never see a half-uploaded site |
| Automatic start page | Even without an `index.html`, the start page is the only HTML file, or else `index.md` / `README.md`, or else the only Markdown file |
| Google sign-in | Register sites to your account and manage them from any browser |
| Per-site visibility | Each site is **Public**, **Domain only** (accounts in the uploader's organization) or **Private** (only the uploader). Change it at any time in "My sites" |
| Short links | Turn a long URL into `domain/sunny-otter-42`, which shows the destination and takes the visitor there. Needs Google sign-in (see [Short links](#short-links)) |
| 31 languages | The UI, guide pages and error messages appear in the visitor's language |
| Hive Axyl banner | The bottom of the upload screen shows an advertising banner, labeled as an ad, that links to the Hive Axyl page, in the visitor's language where one exists and otherwise in English |
| Automatic expiry | Sites are deleted after 3 years by default. Updating a site restarts the clock |
| Command-line deploys | Upload a ZIP with a single `curl` command |

The basics of static hosting are covered too. finder supports extensionless URLs (`/name/about` → `about.html`, then `about.md`), a site's own `404.html`, cache validation (ETag) and range requests for seeking in video, and it automatically leaves files such as `.git`, `node_modules` and `.DS_Store` out of the deploy.

## Quick start

All you need is Node.js 22 or later. There are no packages to install.

```bash
npm start
```

Open `http://localhost:3000` and drag in a folder. With the default settings there is no sign-in and the server is reachable only from this computer.

```bash
npm test     # automated tests
```

## Choosing how to run it

Depending on the settings, you can run finder in three ways. Settings go in environment variables or in a `.env` file in the project folder.

| Mode | Who can upload | Who can view | Settings |
| --- | --- | --- | --- |
| Trying it locally | Anyone (no sign-in) | Anyone who knows the address | Defaults |
| Only signed-in users deploy | Anyone signed in with Google | Anyone who knows the address | `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET`, `REQUIRE_LOGIN=1` |
| Sharing inside an organization | Anyone signed in with Google | Accounts in the same domain as the uploading account | The settings above + `SITE_ACCESS=domain` |

For an environment shared by several people, we recommend the third mode plus `GOOGLE_ALLOWED_DOMAINS=your-company-domain`, so that only company accounts can sign in.

### Turning on Google sign-in

1. In the [Google Cloud console](https://console.cloud.google.com/apis/credentials), create an **OAuth client ID** (type: Web application).
2. Under **Authorized redirect URIs**, add `<service URL>/auth/google/callback`. Locally, that is `http://localhost:3000/auth/google/callback`.
3. Copy `.env.example` to `.env`, fill in `GOOGLE_CLIENT_ID` and `GOOGLE_CLIENT_SECRET`, and restart the server.

Once you sign in, it works like this.

- A site you deploy while signed in is registered to your account, so it shows up under "My sites" in any other browser as soon as you sign in.
- "My sites" shows only the sites registered to the signed-in account.
- Sites created before signing in can be registered to the account when you sign in from the same browser: the upload screen lists them and asks first. When a site is registered this way, its site token stops working; manage it by signing in to that account. (Sites registered before this rule was added keep their token.)

#### Signing in through Hive Axyl (optional)

finder can hand Google sign-in over to [Hive Axyl](https://hiveplatform.ai/hiveaxyl), so that each account also becomes a player in your Axyl project and can be blocked from its Console. Visitors still see the same Google screen.

1. In the Axyl Console, create a project, a Web app and a security key.
2. Under the login settings, turn on **GOOGLE** and register the **same** Google client ID and secret that finder uses.
3. Set `AXYL_APP_ID` (the app ID) and `AXYL_CLIENT_ID` (the security key's Client ID), and restart the server.

- Accounts are still identified by the Google account, so sites and short links keep their owners when you turn this on or off.
- The visitor's Google sign-in result is sent to Hive Axyl. Mention this in your privacy notice if you run a public service.
- finder checks Google's signature on the sign-in result itself, so a wrong response from Hive Axyl cannot sign someone in as another account.
- While Hive Axyl is unavailable, nobody can sign in anew; people already signed in are not affected. To go back, clear both settings and restart.
- A block set in the Console applies from the next sign-in. It does not end a session that is already open (up to 30 days).

### Per-site visibility

With Google sign-in turned on, every site registered to an account has its own visibility. Pick it under the drop area before deploying, and change it later with the selector in "My sites". Updating a site keeps its visibility.

| Visibility | Who can view |
| --- | --- |
| Public | Anyone who knows the address |
| Domain only | Accounts in the same domain as the account that uploaded the site |
| Private | Only the account that uploaded the site |

- Domain only and Private need a site registered to an account. Sites deployed without signing in are always public.
- Server-wide `SITE_ACCESS=domain` turns Public off: new sites default to Domain only, and sites set to Public are treated as Domain only.

### Restricted viewing (`SITE_ACCESS=domain`)

Opening a deployed site goes through Google sign-in, and only accounts in the same domain as the account that uploaded the site can view it (or only the uploader, for sites set to Private).

- The domain is the Google Workspace organization. A site uploaded by `alice@example.com` can be viewed only by accounts in the `example.com` organization.
- Personal Gmail accounts are treated as a single domain, `gmail.com`. A site uploaded from a Gmail account can be viewed by every Gmail user.
- A site uploaded from any other personal account that does not belong to an organization can be viewed only by the person who uploaded it.
- Visitors who are not signed in are sent to Google sign-in and, once through, returned to the page they were trying to open.
- In this mode, deploying requires sign-in as well.

## Short links

With Google sign-in turned on, the upload screen has two tabs: **Publish a site** and **Shorten a URL** (also at `domain/#links`). On the second one, signed-in users can enter a URL and get an address like `domain/sunny-otter-42`. Opening it shows a page with the full destination address, and the visitor goes there by pressing **Continue**. There is no automatic redirect, so a short link cannot hide where it leads.

- Only `http://` and `https://` URLs are accepted, without a user name or password in them.
- The name is picked at random in the same form as site names, and a site and a link never share one. Six-character links made by earlier versions keep working. The destination cannot be changed afterwards; delete the link and create a new one.
- Anyone who knows the short address can use it. With `SITE_ACCESS=domain`, only accounts in the same domain as the account that created the link can, after signing in.
- Links are deleted after `SITE_TTL_HOURS`, counted from when they were created, and creating one counts toward `DEPLOYS_PER_HOUR`. An account can have up to 500 links.
- finder does not check whether a destination is safe. To remove someone else's link, delete `DATA_DIR/links/<code>.json` and restart the server; the file also records the account that created it.

## Things to know when building a site

**Link resources with relative paths.** That is because the site is served under `domain/name/`.

| You write | Result |
| --- | --- |
| `css/style.css`, `./img/a.png`, `../x.js` | Works |
| `/css/style.css` (starts with a slash) | Breaks, because it points at the root of the domain |

If you use a build tool, set its base path to a relative path (Vite `base: './'`, Create React App `"homepage": "."`, and so on).

**The default limits** are 30MB and 5,000 files per site. You can change them in the settings.

**Markdown files** are rendered when a browser opens them. A script that loads a `.md` file with `fetch` still gets the original text, and you can always add `?raw` to the address to see it. HTML written inside Markdown is shown as text, not run, and rendered pages never run scripts. Markdown files larger than 1MB are served as plain text, and a single paragraph longer than 20,000 characters is shown without inline formatting (links, bold and so on), so that no document can keep the server busy for long.

## Running Node.js apps

With `APPS=1`, finder can also run server code, Cloud Run-style: drop a Node.js project and it is built into a container image, started, and served at `domain/name/`. It needs Docker on the machine running finder.

A minimal sample with no dependencies is in [`examples/node-hello`](examples/node-hello).

**What counts as an app.** If the top level of the upload has one of these, it is run as an app instead of served as files:

| The upload has | finder runs |
| --- | --- |
| `Dockerfile` | That Dockerfile, as is (any language) |
| `package.json` with a `start` script | `npm start` |
| `package.json` with `main` | `node <main>` |
| `package.json` and `server.js` | `node server.js` |

For Node.js projects without a Dockerfile, finder builds on `node:22-alpine`: it runs `npm ci` (or `npm install` without a lockfile), then `npm run build` if there is a build script, and drops dev dependencies. `node_modules` is never uploaded; it is installed during the build.

**The contract with your app** (the same as Cloud Run):

- Listen on the port in the `PORT` environment variable (always `8080`).
- The app receives paths with the site prefix removed: a request to `/name/api/users` arrives as `/api/users`. The prefix is in the `BASE_PATH` environment variable (`/name`) and the `X-Forwarded-Prefix` header. Links and assets in HTML you render must include it (`${process.env.BASE_PATH}/style.css`) or be relative. Redirects to `/login` are rewritten to `/name/login` for you.
- Keep no state on local disk. The container is replaced on every update and may be stopped when idle; files written inside it are lost.
- WebSocket connections are passed through.
- Because apps share one origin, finder filters a few things at the edge: apps cannot register service workers (see [Security](#security)), `Clear-Site-Data` and `Cross-Origin-Opener-Policy` are removed, and request headers with `_` in their name are not passed on (as nginx does), so `X_Finder_User_Email` can't impersonate the real header.
- For sites that are Domain only or Private (see [Per-site visibility](#per-site-visibility)), finder checks the visitor before the request reaches the app and sends their address in the `X-Finder-User-Email` header, so the app can trust it without its own sign-in.

**Lifecycle.**

- *Deploy* — The deploy finishes only once the new container answers HTTP. If the build fails or the app exits or never answers, the deploy fails with the build or app log, and the previous version keeps serving.
- *Scale to zero* — After `APP_IDLE_MINUTES` (15) without requests the container is stopped; the next request starts it again (a cold start of a second or two). Set `0` to keep apps always on.
- *Limits* — Each app gets `APP_MEMORY_MB` (512) of memory, `APP_CPUS` (0.5) CPU, at most 256 processes and a `/tmp` of `APP_TMP_MB` (64) MB, with all Linux capabilities dropped. At most `APP_MAX_RUNNING` (20) apps run at once; starting another stops the one that has been idle longest. With `APP_READONLY=1` the app's files are read-only and only `/tmp` is writable.
- *Builds* — run one at a time (`APP_BUILD_CONCURRENCY`) with `APP_BUILD_CPUS` (1) CPU and no swap. An uploaded Dockerfile can't build from, or copy out of, another site's image.
- *Logs* — `GET /api/sites/<name>/logs` returns the app's recent output.
- *Delete or expire* — Removes the container and image as well.

Secrets: there is no settings screen for environment variables yet. Include a config file in the upload only if everyone who can open the site may see it is acceptable to you, since the uploaded source is kept on the finder server.

## Languages

한국어, English, 日本語, 简体中文, 繁體中文, Español, Français, Deutsch, Português (Brasil), Русский, Italiano, Nederlands, Polski, Türkçe, Tiếng Việt, ไทย, Bahasa Indonesia, Bahasa Melayu, हिन्दी, العربية, עברית, Українська, Čeština, Svenska, Dansk, Suomi, Norsk bokmål, Ελληνικά, Magyar, Română, Filipino

- finder follows the visitor's browser language, and the visitor can also pick one at the top right of the screen. If there is no matching language, English is used.
- The language menu lists the browser's language first, then English, then the rest alphabetically by their own names (Latin script first, other scripts after).
- Arabic and Hebrew are laid out right to left.
- Translations other than Korean and English have not been reviewed by native speakers. You can fix the strings in `public/locales/<language code>.json`.

After fixing strings or adding a language, run the check and restart the server.

```bash
node scripts/check-locales.js        # checks for missing strings and {placeholder} mismatches
```

To add a language, add it to the list in `lib/languages.js` and create `public/locales/<code>.json`. The reference file is `en.json`.

## Configuration

| Variable | Default | Description |
| --- | --- | --- |
| `PORT` | `3000` | Port |
| `HOST` | (none) | If left empty, reachable only from this computer. To expose it externally, use `0.0.0.0` |
| `BASE_URL` | `http://localhost:PORT` | The service URL. Site addresses (`BASE_URL/name/`) and the sign-in redirect URI are built from this value |
| `DATA_DIR` | `./data` | Where site files are stored |
| `SITE_TTL_HOURS` | `26280` (3 years) | Retention period of sites and short links, in hours. `0` means no expiry |
| `MAX_SITE_MB` | `30` | Maximum size of a single site |
| `MAX_FILES` | `5000` | Maximum number of files in a single site |
| `DEPLOYS_PER_HOUR` | `120` | Deploys and new short links per hour per IP. `0` means no limit |
| `TRUST_PROXY` | (none) | Set to `1` when running behind a reverse proxy |
| `GOOGLE_CLIENT_ID` | (none) | Google OAuth client ID. Setting it together with the secret turns sign-in on |
| `GOOGLE_CLIENT_SECRET` | (none) | Google OAuth client secret |
| `AXYL_APP_ID`, `AXYL_CLIENT_ID` | (none) | Hive Axyl app ID and security key Client ID. Setting both (with the Google settings) handles Google sign-in through Hive Axyl |
| `GOOGLE_ALLOWED_DOMAINS` | (none) | Workspace domains allowed to sign in (comma-separated). If empty, any Google account |
| `REQUIRE_LOGIN` | (none) | If `1`, you must sign in to create a new site |
| `SITE_ACCESS` | `public` | Default visibility for new sites. If `domain`, Public is not allowed and sites default to Domain only |
| `APPS` | (none) | If `1`, uploads with a `Dockerfile` or a runnable `package.json` are run as apps in Docker |
| `DOCKER_SOCKET` | `/var/run/docker.sock` | Docker Engine socket |
| `APP_NETWORK` | (none) | When finder itself runs in a container: the Docker network shared by finder and the apps. If empty, apps are published on a random `127.0.0.1` port |
| `APP_NODE_IMAGE` | `node:22-alpine` | Base image for Node.js apps without a Dockerfile |
| `APP_MEMORY_MB` | `512` | Memory per app |
| `APP_CPUS` | `0.5` | CPUs per app |
| `APP_IDLE_MINUTES` | `15` | Stop an app after this long without requests. `0` keeps apps running |
| `APP_BUILD_MINUTES` | `10` | Build time limit |
| `APP_START_SECONDS` | `60` | How long a new container has to start answering HTTP |
| `APP_NAMESPACE` | `finder` | Prefix for container and image names, if several finder servers share one Docker |
| `APP_MAX_RUNNING` | `20` | Apps running at once. Starting one more stops the one idle longest. `0` means no limit |
| `APP_TMP_MB` | `64` | Size of each app's `/tmp` (held in memory) |
| `APP_READONLY` | (none) | If `1`, an app's files are read-only and only `/tmp` is writable |
| `APP_BUILD_CONCURRENCY` | `1` | Builds that may run at the same time |
| `APP_BUILD_CPUS` | `1` | CPUs per build |
| `APP_BUILD_CGROUP_PARENT` | (none) | cgroup (e.g. a systemd slice) to put build containers in, to cap their processes (see DEPLOY.md) |

## Putting it on the internet

All you need is a single hostname and an ordinary HTTPS certificate. No wildcard domain is required.

- Deploy the `Dockerfile` as is to a container platform that gives each app an HTTPS address, or
- deploy to a Linux server with Docker Compose (Caddy issues the HTTPS certificate automatically).

The steps for both are in [DEPLOY.md](DEPLOY.md). On a Linux server you can also turn on automatic deploys: the server checks `main` every 5 minutes, deploys new commits that passed CI, and goes back to the previous version if the new one does not respond.

## Security

Uploaded sites are served from the **same address** as the service (`domain/name/`). Scripts in a site run in the browser of whoever is viewing that site, so the following measures keep them from calling management functions with the visitor's sign-in.

- **Page token** — The management API does not accept a session cookie alone as proof of sign-in; it also requires a token bound to the session. This token is sent only when the upload screen is opened from the address bar, a bookmark, or the return from Google sign-in. It is not sent when the screen is opened by a navigation that started on the same address (a site's link or `window.open`), and requests from a site's script via `fetch` or a frame are refused. When the upload screen reloads itself (for example, to change the language), it first asks the server for a short-lived, single-use value that must match an `HttpOnly` cookie, so the token comes back only for that reload.
- **Frame and popup blocking** — The upload screen and API responses are served so that another page cannot put them in a frame or control a window it opened as a popup. An app's own `Cross-Origin-Opener-Policy` header is removed so that an app's response header cannot keep its page attached to an upload screen it opened.
- **No service workers** — A service worker could add its own response headers to a site's pages and get around the protections above, so sites and apps cannot register one. Any request for a service-worker script gets a small script that unregisters itself, which also removes workers registered before this change the next time the browser checks for an update. Offline and installable (PWA) features of uploaded sites therefore do not work.
- **Upload validation** — Paths that point outside the site folder, zip bombs, and uploads over the size or file-count limits are rejected.
- The session cookie cannot be read by scripts (`HttpOnly`), and over HTTPS it is issued in a form that other hosts cannot overwrite (`__Host-`).

Even so, this is not as complete as giving every site a separate address (origin).

- In the mode where you deploy without signing in, the management token is stored in the browser, and scripts from other sites at the same address can read it.
- Sites can see each other's stored data, and a script in one site can read the content of other sites the visitor is able to view.
- A site's script can change what the address bar shows to look like a different path on the same domain (for example, a fake sign-in screen).
- The page token assumes a modern browser (Chrome 80+, Firefox 90+, Safari 16.4+). In older browsers, sign-in is not available.

So run it in a way that **only people you trust can upload**. We recommend restricting which accounts can sign in with `GOOGLE_ALLOWED_DOMAINS`.

**Apps (`APPS=1`) run uploaded code on your server**, so the bar is higher still.

- Turn it on only where every uploader is trusted. When Google sign-in is configured, deploying an app always requires sign-in, both for a new site and for an update, and the site must belong to an account. A site token alone cannot deploy an app.
- Apps run in containers with memory, CPU and process limits and no Linux capabilities, but a container is not a strong security boundary. Apps can reach the network, including each other and anything the Docker host can reach.
- **Build steps are less restricted than running apps.** The `RUN` steps of an uploaded Dockerfile run as root with Docker's default capabilities and no process limit; finder only caps their memory, CPU and how many builds run at once. To cap processes too (a fork bomb in a build), put builds in a cgroup with a task limit (`APP_BUILD_CGROUP_PARENT`, see DEPLOY.md).
- An app's disk writes outside `/tmp` are not capped unless `APP_READONLY=1` is set, so keep an eye on disk space.
- finder's sign-in cookies are removed from requests before they reach an app, and an app cannot overwrite them.
- finder needs access to the Docker socket, which amounts to root on that machine. Run it on a machine dedicated to finder.

## Command line and API

```bash
# New site (keep the token from the response)
curl -X POST --data-binary @site.zip http://localhost:3000/api/sites

# Update (with Google sign-in configured, a token cannot deploy an app; use the upload screen while signed in)
curl -X PUT --data-binary @site.zip -H "Authorization: Bearer <token>" http://localhost:3000/api/sites/<name>

# Change visibility (public | domain | private; domain and private need a site registered to an account)
curl -X PATCH -H "Authorization: Bearer <token>" -H "Content-Type: application/json" \
  -d '{"access":"private"}' http://localhost:3000/api/sites/<name>

# Delete
curl -X DELETE -H "Authorization: Bearer <token>" http://localhost:3000/api/sites/<name>
```

In a mode where sign-in is required, you cannot create a new site from the command line.

| Method | Path | Description |
| --- | --- | --- |
| `POST` | `/api/deploys` | Start a deploy. For a new site, `{"access": "public" \| "domain" \| "private"}` sets its visibility. For an update, send the body `{"site": "<name>"}` plus the token |
| `PUT` | `/api/deploys/:id/files?path=<path>` | Upload a single file (the body is the file content) |
| `PUT` | `/api/deploys/:id/zip` | Upload a ZIP |
| `POST` | `/api/deploys/:id/publish` | Publish. Returns `token` for a new site |
| `DELETE` | `/api/deploys/:id` | Cancel a deploy |
| `POST` | `/api/sites?access=<visibility>` | Create a new site from a ZIP in one step |
| `GET` `PUT` `PATCH` `DELETE` | `/api/sites/:name` | Get / update from a ZIP / change visibility (`{"access": "…"}`) / delete |
| `GET` | `/api/sites` | List the signed-in account's sites |
| `POST` | `/api/sites/:name/claim` | Register a site to the signed-in account. Needs the site token, which stops working afterwards |
| `GET` | `/api/sites/:name/logs?lines=200` | Recent output of an app site |
| `GET` `POST` | `/api/links` | List the signed-in account's short links / create one (`{"url": "https://…"}`) |
| `DELETE` | `/api/links/:code` | Delete a short link |
| `GET` | `/api/me` | The signed-in user |
| `GET` | `/auth/google?return=<path>` | Start Google sign-in |
| `POST` | `/auth/logout` | Sign out |

- Send the site token in the `Authorization: Bearer <token>` header.
- When calling from the browser with a sign-in session, the page token (`X-Finder-Page` header) must be sent as well.
- Error responses have the form `{ "error": "<message in the request's language>", "code": "err.tooLarge" }`. `code` does not depend on the language. When an app fails to build or start, the response also has `log`.
- Site responses include `kind`: `static` or `app`.

## How it's built

- **No dependencies** — Only Node.js built-in modules are used. ZIP extraction, static file serving, Markdown rendering, syntax highlighting, OAuth sign-in and localization are all implemented in-house.
- **File-based storage** — No database: site files and metadata live in the `DATA_DIR` folder. Copying the folder is your backup.
- **Atomic publishing** — Uploads are collected in a temporary folder, and the whole folder is moved into place on publish.
- **Server-rendered localization** — The server fills in the strings in the visitor's language before sending the page, so there is no flicker as the language switches. Numbers, sizes and dates are formatted with the browser's `Intl`.

```
server.js                  Routing (upload screen / API / sites), page rendering, startup
lib/store.js               Site and deploy storage, publishing (atomic swap), expiry cleanup
lib/links.js               Short links: URL validation, storage, expiry
lib/auth.js                Google sign-in (OAuth + PKCE), session cookie, page token
lib/axyl.js                Hive Axyl sign-in API (optional)
lib/i18n.js                Language selection, string lookup
lib/footer.js              Hive Axyl banner link per language
lib/languages.js           List of supported languages
lib/zip.js                 ZIP extraction (streaming, path and size validation)
lib/static.js              Static file responses
lib/markdown.js            Markdown → HTML (escapes raw HTML, filters link schemes)
lib/highlight.js           Syntax highlighting for code blocks (server-side, no scripts)
lib/mdpage.js              Rendered Markdown page: styling, CSP, caching
lib/paths.js               Upload/request path validation
lib/names.js               Site name generation
public/                    Upload screen (the server fills index.html with strings per language)
public/locales/            Strings per language
scripts/check-locales.js   Translation file check
test/                      Automated tests
DEPLOY.md                  Production deployment steps
```

## Limitations

- Absolute paths that start with a slash do not work inside a site.
- Site names are generated automatically; you cannot choose your own.
- ZIP64 (4GB or larger, or 65,535 or more entries) and password-protected ZIPs are not supported.
- There are no redirect rules within a site, response header settings, SPA fallback or custom domains.
- It is designed for a single server with a local disk. Scaling out to multiple servers is not supported.

## License

[MIT](LICENSE)
