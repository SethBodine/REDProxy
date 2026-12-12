# Security policy

## Supported version

The latest commit on `main` is supported. Releases or tags are not currently maintained separately.

## Reporting a vulnerability

Do not open a public issue containing a working exploit, credentials, private feed URLs, or personal data. Use GitHub's **Report a vulnerability** feature (private vulnerability reporting) if enabled for this repository. If it is unavailable, contact the repository maintainer privately through the contact details on their GitHub profile.

Include the affected commit, impact, reproduction steps, and a suggested fix where possible. Please allow reasonable time to investigate and release a fix before public disclosure.

## Deployment security

This project is intended for one owner or a small trusted group. It is not designed as a public multi-tenant feed service. The IP allowlist must be configured in Cloudflare and must not be committed to the repository. Reddit OAuth values and the Cloudflare account's deployment controls must remain in Cloudflare's secret/configuration stores.
