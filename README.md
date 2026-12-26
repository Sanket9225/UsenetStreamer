# UsenetStreamerUA

<p align="center">
  <img src="assets/icon.png" alt="UsenetStreamer logo" width="180" />
</p>

This fork tracks upstream UsenetStreamer and adds configurable global and per-indexer
User-Agent overrides, printable-ASCII validation, expanded Direct Newznab matching,
and GitHub Container Registry publishing. Current fork release: `v1.9.0-ua.1`,
based on upstream `v1.9.0`.

<p align="center">
  <strong>Your Usenet-powered bridge between Prowlarr/NZBHydra, Infinidysk, and Stremio.</strong><br />
  Query your favorite indexers, stream directly over WebDAV, and manage it all from a friendly web dashboard.
</p>

<p align="center">
  <a href="https://discord.gg/tUwNjXSZZN"><img src="https://img.shields.io/badge/Discord-Join-blue?logo=discord&logoColor=white" alt="Join Discord" /></a>
  <a href="https://github.com/sponsors/Sanket9225"><img src="https://img.shields.io/badge/Sponsor-GitHub%20Sponsors-ea4aaa?logo=githubsponsors&logoColor=white" alt="Sponsor on GitHub" /></a>
  <a href="https://ghcr.io/netfiller-droid/usenetstreamerua:latest"><img src="https://img.shields.io/badge/Docker-ghcr.io%2Fnetfiller--droid%2Fusenetstreamerua-blue?logo=docker" alt="Docker image" /></a>
</p>

---

## 🔗 Quick Links

- **Docker image:** `ghcr.io/netfiller-droid/usenetstreamerua:latest`
- **Admin dashboard:** `https://your-addon-domain/admin/`, then enter your admin token (`ADDON_SHARED_SECRET`)
- **Manifest template:** `https://your-addon-domain/<stream-token>/manifest.json`
- **Discord:** [Community chat](https://discord.gg/tUwNjXSZZN)
- **Sponsor:** [GitHub Sponsors](https://github.com/sponsors/Sanket9225)
- **Self-hosting guide:** [Jump to instructions](#-deployment)

---

> **Disclaimer:** UsenetStreamer is not affiliated with any Usenet provider or indexer, does not host or distribute media, and is offered strictly for educational purposes.

> **⚠️ Upgrade notice:** If you are upgrading from a version older than 1.7.6, you may need to reinstall the addon in Stremio for changes to take effect.

## 💜 Support Development

**[Sponsor on GitHub &rarr;](https://github.com/sponsors/Sanket9225)** — your sponsorship keeps the addon maintained, hosted, and packed with new features.

---

## ✨ Feature Highlights

### 🆕 Recent Enhancements
- **Stream Protection modes** — unified protection selector in the dashboard: `none`, `auto-advance`, `health-check`, `health-check-auto-advance`, `smart-play-only`, and `smart-play`.
- **Smart Play (background triage)** — background health checks add a dedicated Smart Play stream that can auto-pick healthy candidates while checks continue.
- **Custom sorting chain** — `NZB_SORT_ORDER` drives result ordering with any combination of: `language`, `release_group`, `size`, `resolution`, `quality`, `encode`, `visual_tag`, `audio_tag`, `keyword`, `date`, `files`. Default chain: `quality,size,files`.
- **Per-indexer capability gating** — ID-based plans run only on indexers that advertise required caps support (e.g., skip `imdbid` tvsearch where unsupported).
- **Anime ID support** — accepts `kitsu:`, `mal:`, and `anilist:` IDs and resolves them to IMDb/TVDb via bundled mapping databases (Fribb, Kitsu-IMDB, Manami).
- **Daily & late-night shows** — talk shows, news, soaps, quiz shows and wrestling are also searched by the day they aired, because that is how they are released (`Jimmy.Fallon.2026.12.16` instead of `S14E42`).

### 🚀 Performance & Caching
- Parallel queries to Prowlarr or NZBHydra with automatic deduplication.
- Two-tier cache (Stremio responses + verified NZBs) to keep repeat requests instant.

### 🔍 Smart Search & Language Filtering
- IMDb/TMDb/TVDb and anime-ID (`kitsu:`, `mal:`, `anilist:`) aware search plans with TVDB-prefixed ID support (no Cinemeta needed). Anime IDs are resolved to IMDb/TVDb via bundled mapping databases.
- Release titles parsed for resolution, quality, and audio language — sorting is fully configurable via `NZB_SORT_ORDER` (e.g. `quality,size,files`, `language,quality,date`, or any combination).
- Preferred language groups (single or multiple) rise to the top and display with clear 🌐 labels.
- Optional dedupe filter (enabled by default) collapses duplicates when normalized title + Usenet group match within the publish window; keeps preferred result by paid indexer, then lower file count.
- A single per-quality cap (e.g., 4) keeps only the first few results for each resolution before falling back to the next tier.

### ⚡ Instant Streams from Infinidysk
- Completed Infinidysk jobs are recognized automatically and surfaced with a ⚡ tag.
- Instant streams are floated to the top of the list so you can start watching immediately.

### 🔌 Built-in Easynews Indexer
- Toggle Easynews in the admin panel, drop in your username/password, and get native search results without running the standalone proxy.
- Movies/series use strict Cinemeta matching for precise hits, while external text-only addons stay in loose mode.
- Easynews results skip triage (they're treated as ✅ verified) but still flow through the usual dedupe/sorting pipeline.

### 🩺 NNTP Health Checks
- Optional triage downloads a handful of NZBs, inspects archive contents, and flags bad uploads before Stremio sees them.
- Archive checks are used to peek inside NZBs and verify two things before selection:
  1) Infinidysk can stream the archive (uncompressed RAR or 7z, also nested; not compressed ones, not ZIP)
  2) playable video files are present in the payload
- Decisions are cached per download URL and per normalized title, so later requests inherit health verdicts instantly.

### 🔐 Secure-by-Default
- **Admin token** (`ADDON_SHARED_SECRET`) — used to access the admin dashboard where you can edit settings and credentials. Credentials are write-only (never exposed back to the UI).
- **Stream token** (`ADDON_STREAM_TOKEN`) — a separate token used only for streaming; it cannot access the admin dashboard or modify any settings.

---

## 🗺️ How It Works

1. **Stremio request:** Stremio calls `/stream/<type>/<id>.json` (optionally with `?lang=de` or other hints).
2. **Indexer search:** UsenetStreamer plans IMDb/TMDb/TVDb/anime-ID searches plus fallbacks and queries Prowlarr/NZBHydra simultaneously.
3. **Release parsing:** Titles are normalized for resolution, size, and language; oversize files above your cap are dropped.
4. **Triage & caching (optional):** Health checks sample NZBs via NNTP; decisions and NZBs are cached.
5. **Infinidysk streaming:** Chosen NZBs feed Infinidysk, which exposes a WebDAV stream back to Stremio.
6. **Instant detection:** Completed Infinidysk jobs are matched by normalized title and tagged ⚡ for instant playback.

---

## 🐳 Deployment

### Docker (recommended)

Replace `change-me` with your own admin token, for example from `openssl rand -hex 24`. Anyone who can guess it can change your settings.

```bash
mkdir -p ~/usenetstreamer-config
docker run -d --restart unless-stopped \
  --name usenetstreamer \
  --log-opt max-size=10m \
  --log-opt max-file=1 \
  -p 7000:7000 \
  -e ADDON_SHARED_SECRET=change-me \
  -e CONFIG_DIR=/data/config \
  -v ~/usenetstreamer-config:/data/config \
  ghcr.io/netfiller-droid/usenetstreamerua:latest
```

#### Docker Compose

```yaml
services:
  usenetstreamer:
    image: ghcr.io/netfiller-droid/usenetstreamerua:latest
    container_name: usenetstreamer
    restart: unless-stopped
    ports:
      - "7000:7000"
    logging:
      driver: "json-file"
      options:
        max-size: "10m"
        max-file: "1"
    environment:
      ADDON_SHARED_SECRET: change-me
      CONFIG_DIR: /data/config
    volumes:
      - ./usenetstreamer-config:/data/config
```

`7000:7000` opens the addon to your whole network. On a server that is reachable from the internet, write `127.0.0.1:7000:7000` and put a [reverse proxy with HTTPS](#reverse-proxy--https) in front.

Then browse to `http://<your-server-ip>:7000/admin/`, or to your domain, and enter your admin token to fill in your credentials. The `CONFIG_DIR` variable tells the addon to store `runtime-env.json` under the mounted path so your admin settings survive container recreations. The container ships with Node 22, exposes port 7000, and supports both `linux/amd64` and `linux/arm64` thanks to `buildx`.

### Infinidysk (the streaming server)

Outside Stremio's native mode, UsenetStreamer hands each NZB to a streaming server. Use [Infinidysk](https://github.com/infinidysk/infinidysk), the successor of NZBDav. UsenetStreamer only needs its WebDAV, so it runs without the FUSE mount and the extra permissions that needs:

```yaml
services:
  infinidysk:
    image: ghcr.io/infinidysk/infinidysk-next:latest
    container_name: infinidysk
    restart: unless-stopped
    ports:
      - "3000:3000"
    environment:
      PUID: 1000
      PGID: 1000
      INFINIDYSK__MOUNT__FUSE: "false"
    volumes:
      - ./infinidysk:/config
```

On a server that is reachable from the internet, write `127.0.0.1:3000:3000` here as well. Open port 3000, create the admin account and add your Usenet provider. Then fill in the Infinidysk section of the UsenetStreamer dashboard:

| UsenetStreamer | Where to find it |
| --- | --- |
| URL and WebDAV URL | The address of Infinidysk, e.g. `http://infinidysk:3000` |
| API key | Infinidysk: Settings → Automation → Download client → Connection |
| WebDAV username and password | Infinidysk: Settings → Platform → WebDAV |

**Still on NZBDav?** It keeps working with the same settings, but it is outdated. [Infinidysk's upgrade guide](https://www.infinidysk.com/v2/upgrade/) brings over your library, API key and WebDAV login. In UsenetStreamer you then only change the two URLs, and only if the address changed. The setting names still start with `NZBDAV_`, so existing setups keep working.

### Reverse proxy & HTTPS

Stremio requires HTTPS. Place Nginx/Caddy/Traefik in front of the addon, terminate TLS, and forward to `http://127.0.0.1:7000`. Expose `/manifest.json`, `/stream/*`, `/nzb/*`, `/assets/*`, and `/admin/*`. Update `ADDON_BASE_URL` accordingly.

---

## 🍼 Beginner-Friendly End-to-End Setup

Prefer a hand-held walkthrough? Read [`docs/beginners-guide.md`](docs/beginners-guide.md) for a soup-to-nuts tutorial that covers:

- Picking a Usenet provider + indexer, spinning up a VPS, and installing Docker.
- Deploying Prowlarr, Infinidysk, and UsenetStreamer with a single `docker compose` file.
- Opening firewall ports, wiring DuckDNS, and configuring Caddy for HTTPS the beginner way.

Refer to that guide whenever you need a step-by-step checklist; the rest of this README focuses on day-to-day usage details.

## 🛠️ Admin Dashboard

Visit `https://your-addon-domain/admin/` and enter your admin token to:

- Load and edit every runtime setting with validation and helpful hints.
- Trigger connection tests for indexer manager, Infinidysk, and NNTP provider.
- Copy the ready-to-use manifest URL right after saving.
- Restart the addon safely once changes are persisted.

The dashboard and stream routes are protected by secret tokens. Rotate secrets/tokens if you ever suspect exposure: clear the stream token in the dashboard and save to get a new one (or change it in your Docker settings if you set it there), then install the addon again. Hide the tokens in screenshots, and in every address that you share.

---

## ⚙️ Configuration & Environment Variables *(prefer the admin dashboard)*

- **Indexer sources:** `INDEXER_MANAGER` (`none`, `prowlarr`, `nzbhydra`), `INDEXER_MANAGER_URL`, `INDEXER_MANAGER_API_KEY`, `INDEXER_MANAGER_INDEXERS`, `INDEXER_MANAGER_STRICT_ID_MATCH`.
- **Direct Newznab mode:** `NEWZNAB_ENABLED`, `NEWZNAB_FILTER_NZB_ONLY`, numbered `NEWZNAB_*` entries, optional `NEWZNAB_CAPS_CACHE`.
- **Addon security + routing:** `ADDON_BASE_URL` (HTTPS), `ADDON_SHARED_SECRET` (required), optional `ADDON_STREAM_TOKEN` (separate stream token).
- **Sorting + filtering:** `NZB_SORT_MODE` (legacy/back-compat), `NZB_SORT_ORDER` (priority chain, default `quality,size,files`), `NZB_PREFERRED_LANGUAGE`, `NZB_DEDUP_ENABLED`, `NZB_MAX_RESULT_SIZE_GB`, `NZB_ALLOWED_RESOLUTIONS`, `NZB_RESOLUTION_LIMIT_PER_QUALITY`, `NZB_RELEASE_EXCLUSIONS`.
- **Stream naming:** `NZB_DISPLAY_NAME_PATTERN`, `NZB_NAMING_PATTERN` with token-list support (`title`, `stream_quality`, `source`, `codec`, `group`, `size`, `files`, `date`, `languages`, `indexer`, `health`, etc.).
- **Infinidysk:** `NZBDAV_URL`, `NZBDAV_API_KEY`, WebDAV credentials, category controls, and history/cache options.
- **Easynews:** `EASYNEWS_ENABLED`, `EASYNEWS_USERNAME`, `EASYNEWS_PASSWORD`, optional size/text-mode flags.
- **TMDb/TVDb/anime metadata assist:** `TMDB_ENABLED`, `TMDB_API_KEY`, `TMDB_SEARCH_MODE` (`english_only` / `english_and_regional`), `TMDB_SEARCH_LANGUAGES`, `TVDB_ENABLED`, `TVDB_API_KEY`, plus built-in anime ID mapping support.
- **Daily shows:** `DAILY_SHOWS_ENABLED` (default `true`), `DAILY_SHOWS_IDS` for shows that are not recognized on their own (IMDb IDs, such as `tt0115147,tt3444938`).
- **Stream protection + health checks:** `NZB_STREAM_PROTECTION`, `NZB_AUTO_ADVANCE_STRATEGY`, `NZB_SMART_PLAY_MODE`, and `NZB_TRIAGE_*` NNTP/triage controls.
- **Archive-check knobs:** `NZB_TRIAGE_STAT_SAMPLE_COUNT` (default `0`) and `NZB_TRIAGE_ARCHIVE_SAMPLE_COUNT` (default `1`): how many extra articles of the first archive part, and how many other parts, a health check looks at. More finds more broken releases, but takes longer.

See `.env.example` for the complete list and defaults.

---

## 🧠 Advanced Capabilities

### Language-based ordering
- Switch to `language_quality_size` sorting to pin one or more preferred languages (set via dashboard or `NZB_PREFERRED_LANGUAGE=English,Tamil`).
- Matching releases get a ⭐ tag plus `🌐 <Language>` badges, but non-matching streams stay available.

### Instant cache awareness
- Completed Infinidysk titles and still-mounted NZBs are resolved by normalized titles.
- Instant streams jump to the top of the response and are logged in Stremio metadata (`cached`, `cachedFromHistory`).

### Health triage decisions
- Triage can mark NZBs `✅ verified`, `⚠️ unverified`, or `🚫 blocked`, reflected in stream tags.
- Approved samples optionally store NZB payloads in memory, letting Infinidysk mount them without re-fetching.

### Stream protection modes
- **None** — no health checks, no auto-advance.
- **Auto-Advance** — no health checks; fallback only when a stream fails.
- **Upfront Health Check** — triage before returning stream list.
- **Upfront Health Check + Auto-Advance** — upfront filtering plus fallback queueing.
- **Background Health Check + Smart Play** — return immediately, verify in background, Smart Play picks healthy results.
- **Background Health Check + Smart Play + Auto-Advance** — Smart Play plus auto-advance protection.

---

## 🖥️ Platform Compatibility

| Platform | Status |
| --- | --- |
| Stremio 4.x desktop (Win/Linux) | ✅ Tested |
| Stremio 5.x beta | ✅ Tested |
| Android TV / Mobile | ✅ Tested |
| iOS via Safari/TestFlight | ✅ Tested |
| Web (Chromium-based browsers) | ✅ Tested |
| tvOS / Apple TV (Omni/Vidi/Fusion) | ✅ Tested |

Anything that can load HTTPS manifests and handle `externalPlayer` hints should work. Open an issue or drop by Discord if you hit a platform-specific quirk.

---

## 🤝 Support & Community

- **Discord:** [Join the chat](https://discord.gg/tUwNjXSZZN)
- **Sponsor:** [Keep development humming](https://github.com/sponsors/Sanket9225)
- **Issues & PRs:** [GitHub tracker](https://github.com/Sanket9225/UsenetStreamer/issues)

Huge thanks to everyone testing, filing bugs, and sharing feature ideas.
