# Changelog

All notable changes in this fork are documented here.

This fork tracks upstream releases and uses the `-ua` suffix for fork-specific releases.

## [1.9.0-ua.1] - 2026-12-26

### Changed

- Synced the fork with upstream `1.9.0` while retaining the fork's User-Agent overrides, Newznab support, and GHCR publishing workflow.
- Updated package and runtime version metadata to `1.9.0-ua.1`.
- Updated the built-in User-Agent defaults to match upstream `1.9.0`.

### Compatibility

- Existing configuration and User-Agent overrides remain supported.
- Axios is updated to `1.22.0` as in upstream `1.9.0`.

---

## [1.8.4-ua.3] - 2026-10-01

### Changed

- Simplified admin token hint in the index.html (removed warning redundancy).
- Revised User-Agent Overrides section text for improved clarity.
- Removed migration notice for versions before v1.7.6 from admin index.

### Fixed

- Fixed typo in User-Agent section heading.

### Compatibility

- Axios remains pinned to `1.17.0`.
- No breaking changes; existing configurations remain valid.

### Files changed during this release window

- `admin/index.html`
- `README.md` (User-Agent section revisions)

---

## [1.8.4-ua.2] - 2026-09-27

### Added

- Added GitHub Container Registry publishing via `.github/workflows/docker-publish.yml`.
- Added global `USER_AGENT_SEARCH` and `USER_AGENT_DOWNLOAD` fields to the admin dashboard.
- Added per-indexer Search and Download User-Agent overrides.
- Added printable-ASCII validation for User-Agent values.
- Added Direct Newznab lookup by slug, display name, configured name, numeric ID, and ordinal.

### Changed

- Updated the built-in search User-Agent to `Prowlarr/2.6.5.5623 (ubuntu 24.04)`.
- Updated the built-in download User-Agent to `SABnzbd/5.1.3`.
- Documented User-Agent precedence: per-indexer override, global override, then built-in default.
- Sanitized custom User-Agent values before using them as HTTP headers.
- Added consistent `User-Agent`, `Accept`, and `Accept-Encoding` headers to Newznab capability checks, searches, and tests.
- Improved per-indexer User-Agent fallback behavior in NZBDav uploads and triage downloads.
- Extended proxy and User-Agent lookup to numeric indexer IDs and ordinals.
- Updated Docker documentation and fork branding to:
  `ghcr.io/netfiller-droid/usenetstreamerua:latest`.
- Updated package and runtime version metadata to `1.8.4-ua.2`.

### Fixed

- Prevented malformed User-Agent values from causing Node HTTP header errors.
- Added save/test validation so invalid User-Agent values are rejected before requests are sent.
- Removed stale duplicate admin initialization code.
- Fixed a malformed preset status character in the admin UI.

### Compatibility

- Axios remains pinned to `1.17.0`.
- Blank User-Agent overrides continue to use the built-in defaults.
- Existing configurations require no migration.

**Full Changelog**: https://github.com/netfiller-droid/UsenetStreamerUA/compare/1.8.4.1...v1.8.4-ua.2

## [1.8.4-ua.4] - 2026-10-30

### Fixed

- Fixed global User-Agent overrides (`USER_AGENT_SEARCH`/`USER_AGENT_DOWNLOAD`) not persisting when saved via the admin panel; added them to server config keys so they are written to runtime-env.

### Compatibility

- Axios remains pinned to `1.17.0`.
- Precedence unchanged: per-indexer override → global override → built-in default.

