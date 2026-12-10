# Security Policy

## Supported Versions

Only the latest minor release (`0.4.x`) of `@ihyeon/return-review-console` receives security fixes.

## Scope & Local-First Model

`@ihyeon/return-review-console` is a local-first tool that binds to `127.0.0.1`, stores data in a local SQLite database (`console.sqlite`), and ships with synthetic fixture data. It collects no telemetry, sends no analytics to external servers, and requires no external credentials.

Security reports covering local HTTP server protections (`Host`/`Origin` checks, static asset path handling, security headers), SQLite backup/restore validation, CLI argument handling, or bundled web UI assets are welcome.

## Reporting a Vulnerability

Please do not open a public issue with unpatched exploit details.

- **Preferred:** Report privately via [GitHub Security Advisories](https://github.com/hyeonse-swing/return-review-console/security/advisories/new).
- **Alternative (non-sensitive hardening or general questions):** Open an issue at [GitHub Issues](https://github.com/hyeonse-swing/return-review-console/issues).

Include the affected package version, Node.js version, OS, reproduction steps, and expected vs. observed impact. We aim to acknowledge private reports within 7 days and coordinate a fix before public disclosure.
