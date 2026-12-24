# Security Policy

## Supported Versions

Only the latest minor release (`0.4.x`) of `@ihyeon/return-review-console` receives security fixes.

## Scope & Local-First Model

`@ihyeon/return-review-console` is a local-first tool that binds to `127.0.0.1`, stores data in a local SQLite database (`console.sqlite`), and ships with synthetic fixture data. The default local app and public demo disable error collection. Only an explicitly enabled QA server accepts same-origin network diagnostics (HTTP 5xx or connection failures) in a volatile FIFO of 64 batches. QA endpoints can read these until eviction or process exit. No external analytics service is used.

Use fictional data. Recognized contact details and credentials are rejected in new notes. Other text can persist in browser drafts, local SQLite records and retry receipts, history copies, backups, or demo IndexedDB. This filter cannot identify every name or address. Reset the demo to clear its records and clear the site data on shared browsers. Close the local server before removing its dedicated data directory and delete any separate backup copies when no longer needed. Existing records are not rewritten.

Security reports covering local HTTP server protections (`Host`/`Origin` checks, static asset path handling, security headers), SQLite backup/restore validation, CLI argument handling, or bundled web UI assets are welcome.

## Reporting a Vulnerability

Please do not open a public issue with unpatched exploit details.

- **Preferred:** Report privately via [GitHub Security Advisories](https://github.com/hyeonse-swing/return-review-console/security/advisories/new).
- **Alternative (non-sensitive hardening or general questions):** Open an issue at [GitHub Issues](https://github.com/hyeonse-swing/return-review-console/issues).

Include the affected package version, Node.js version, OS, reproduction steps, and expected vs. observed impact. We aim to acknowledge private reports within 7 days and coordinate a fix before public disclosure.
