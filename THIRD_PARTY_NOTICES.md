# Third-party notices

## BitChord FLAC Addon

- Project: https://github.com/Unknown2077/bitchord-flac-addon
- License: GNU General Public License v3.0 only (GPL-3.0-only)
- Upstream revision inspected: `b3cccc3fea7d3b46cc6777dfef59861b96b53d46`
- Adapted components: FLAC STREAMINFO parsing, HTTP byte-range and Content-Range parsing, generic title/artist relevance scoring, and EWMA/circuit-breaker source health tracking.
- Local changes: TypeScript interfaces, stricter input validation, isolated diagnostic routes, and unit tests.

The corresponding GPL-3.0 license text is provided in the repository's `LICENSE` file.
No upstream audio-provider resolvers, catalog access code, credentials, or DRM-related
logic were copied into these utility modules.
