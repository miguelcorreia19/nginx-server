# Changelog

## [Unreleased]

## [5.1.11] — 2026-12-31

Security release. The image is rebuilt from the unchanged Dockerfile, so that its `apk upgrade --available` picks up the SQLite and musl security builds Alpine 3.24 now publishes for both architectures. No application, configuration or Dockerfile change.

### Security

- **`sqlite-libs` `3.54.1-r1` → `3.54.1-r2`**, fixing **CVE-2026-154739** (HIGH, *heap buffer overflow in FTS5 NEAR queries*) and **CVE-2026-154740** (HIGH, *heap buffer overflow in FTS5 `fts5MergePrefixLists()`*). These are what failed the daily security scan of 5.1.10 on 2026-12-31 (run #49) on `linux/amd64` and `linux/arm64`. Exploiting either needs an attacker who can run SQL against an FTS5 table or supply a crafted database file. Nothing in the shipped configuration allows that: the image has no `sqlite3` command-line shell, and the library is there only for `python3` and `nodejs`. Neither nginx-server's own code nor Certbot opens an SQLite database. Fail2ban, when enabled, keeps its ban history in one, but it creates that file itself, uses ordinary tables only (no FTS5), and passes client-derived values as bound parameters. The fix is taken because the scan policy requires every available fix.
- **`musl` and `musl-utils` `1.2.6-r3` → `1.2.6-r5`**, two security patches Alpine added to its C library on 2026-12-30; the scan did not report them. One completes the fix for CVE-2026-107891 (a missed integer overflow check when compiling a regular expression). The other, OVE-20261229-0001, makes `getifaddrs()`/`if_nameindex()` ignore netlink messages that do not come from the kernel, which a process with `CAP_NET_ADMIN` could otherwise forge.
- **Residual findings are not resolved by this release.** The same five HIGH findings as in 5.1.10 remain: CVE-2026-69247, CVE-2026-69249 and GHSA-537c-gmf6-5ccf (`py3-cryptography-47.0.0-r0`), and CVE-2026-97687 and CVE-2026-97689 (`py3-urllib3-2.7.0-r0`). So do three MEDIUM and one LOW in the Python packages, and nginx.org's unfixed CVE-2009-4487. Their triage is unchanged: [docs/architecture.md → Known scanner findings](docs/architecture.md#known-scanner-findings-in-the-released-image). Scanned before publication on both architectures with Trivy 0.76.2 and the vulnerability database of 2026-12-31 07:08 UTC: no CRITICAL finding, all 36 Python distributions analysed, and within the scan policy.

### nginx-server image

- **No functional change.** Of the image's 148 Alpine packages, only the three above differ from 5.1.10 on either architecture. nginx 1.31.11, Alpine 3.24.4, Certbot `5.12.1-r0` (on `py3-acme` 5.6.0-r0), Node.js 24.24.0-r0, OpenSSL 3.5.10-r0 and Python 3.14.11-r0 are unchanged.

### Internal

- `js/package.json` and `js/package-lock.json` report `5.1.11`.

## [5.1.10] — 2026-12-28

Maintenance release. Certbot moves to 5.12.1-r0 because Alpine 3.24 no longer publishes the 5.10.0-r0 build the image pinned, so the image could no longer be built. New and renewed Let's Encrypt certificates now get a P-384 key instead of P-256, which is Certbot's new default.

### Changed

- **Certbot `5.10.0-r0` → `5.12.1-r0`.** Alpine 3.24 replaced the 5.10.0 build on 2026-12-23 (aports `ad30fb7d`), so the pin stopped resolving and the weekly fresh rebuild of 2026-12-28 failed on both architectures at the build step. The published 5.1.9 image was not affected and still passes the daily scan. Alpine kept `py3-acme` at 5.6.0-r0 and `py3-josepy` at 2.2.0-r0, although Certbot 5.12.1 declares `acme>=5.12.1` and `josepy>=2.4.0`, so the combination was verified rather than assumed, on `linux/amd64` and `linux/arm64`:
  - every `acme` and `josepy` name Certbot 5.12.1 uses exists in the installed versions, and Certbot's bundled test suite passes against them (1246 passed, 26 skipped);
  - against a Pebble test CA, the image issued and renewed certificates (through `certbot_renew.sh`), restored them and their ACME accounts after container replacement, chose the right account among several, and reissued a certificate whose domains changed;
  - the same test passes with the first containers running 5.1.9: 5.1.10 restores the certificates, accounts and backup they wrote, and renews them.
- **New certificates use an ECDSA P-384 key (`secp384r1`).** Certbot 5.11 changed its default curve from P-256, and this image does not set one. Existing P-256 certificates are kept and served as they are; each moves to P-384 at its next normal renewal, with no action needed. The generated TLS configuration needs no change: P-384 certificates were served over TLS 1.2 and TLS 1.3. This matters only to clients that do not support P-384, and to anything that pins the certificate's public key, although a renewal already replaced the key before this release.
- `apk-tools` and `libapk` `3.0.13-r0` → `3.0.15-r0`. These and `certbot`/`certbot-pyc` are the only differences from 5.1.9 among the image's 148 Alpine packages, on either architecture. nginx 1.31.11, Alpine 3.24.4, Node.js 24.24.0-r0, OpenSSL 3.5.10-r0 and Python 3.14.11-r0 are unchanged.

### Security

- **No finding is added or resolved.** The scan reports the same findings as for 5.1.9: five HIGH (CVE-2026-69247, CVE-2026-69249 and GHSA-537c-gmf6-5ccf in `py3-cryptography-47.0.0-r0`; CVE-2026-97687 and CVE-2026-97689 in `py3-urllib3-2.7.0-r0`), three MEDIUM and one LOW in the Python packages, and nginx.org's unfixed CVE-2009-4487. Alpine 3.24 still publishes no fixed build of these packages. Their triage is unchanged: [docs/architecture.md → Known scanner findings](docs/architecture.md#known-scanner-findings-in-the-released-image). Scanned before publication on both architectures with Trivy 0.76.2 and the vulnerability database of 2026-12-28 13:15 UTC: no CRITICAL finding, all 36 Python distributions analysed, and within the scan policy.
- **Two josepy advisories that the scan does not report yet.** Certbot 5.12 asks for josepy 2.4.0 because of [GHSA-9vrr-mv4r-2xhg](https://github.com/certbot/josepy/security/advisories/GHSA-9vrr-mv4r-2xhg) (CPU exhaustion when parsing a key with private values) and [GHSA-8x3q-h44v-5jrc](https://github.com/certbot/josepy/security/advisories/GHSA-8x3q-h44v-5jrc) (a JWS without signatures verifies), both rated high. Alpine 3.24 ships 2.2.0-r0, which is affected, in this release as in 5.1.9. Upstream says ACME clients such as Certbot are unlikely to be affected by the first and are unaffected by the second: Certbot only signs its own requests, and only parses messages from the ACME server it is configured to use.

### Internal

- `js/letsencrypt/utils.js` and `js/letsencrypt/certbot_account.py` needed no code change. `certbot certificates` now prints the key's strength (`Key Type: ECDSA (P-384)`), a line the parser does not read; `js/tests/letsencrypt-utils.test.js` parses a listing transcribed from Certbot 5.12.1.
- New workflow `.github/workflows/dockerhub-description.yml` publishes `README.md` as the Docker Hub description on every release tag, on README changes to `main`, and by hand, with relative links rewritten to `https://github.com/miguelcorreia19/nginx-server/tree/main/…`. It needs a `DOCKERHUB_TOKEN` repository secret; see CONTRIBUTING.md → Docker Hub description.
- `js/package.json` and `js/package-lock.json` report `5.1.10`.

## [5.1.9] — 2026-12-20

Security release. The image is rebuilt from the unchanged Dockerfile, so that its `apk upgrade --available` picks up the BusyBox and SQLite security builds Alpine 3.24 now publishes for both architectures. No application, configuration or Dockerfile change.

### Security

- **BusyBox `1.37.0-r32` → `1.37.0-r35`** (`busybox`, `busybox-binsh`, `ssl_client`). This is what failed the daily security scan of 5.1.8 from 2026-12-17 (run #33) on `linux/amd64` and `linux/arm64`: **CVE-2026-38754** (HIGH), *heap overflow in ash's `ifsbreakup()`*, fixed in `r33`. Against the vulnerability database of 2026-12-20, 5.1.8 also fails on **CVE-2026-124747** (HIGH), *heap buffer overflow in `wget` FTP resume*, fixed in `r35`. The update also fixes CVE-2026-38753 (MEDIUM, use-after-free in awk's `awk_sub()`), CVE-2026-38755 (MEDIUM, heap overflow in ash's `evalcommand()`) and CVE-2025-60876 (LOW, header injection through the `wget` request target). Alpine records each fix against the whole `busybox` source package, so all three subpackages are reported. Alpine published the fixed builds for x86_64 on 2026-12-16 but for aarch64 only on 2026-12-20, so this release waited for both.

  None of these is reachable in the shipped configuration. Every script the image runs — `entrypoint.sh`, `reload.sh`, `certbot_renew.sh`, `fail2ban.sh` and `healthcheck.sh` — is executed by GNU bash, not BusyBox ash. ash (`/bin/sh`) only runs three fixed command strings from the Node layer (`certbot certificates`, the `crontab` update and `crond`) and the cron entry, whose only variable part is a `CERTBOT_RENEW_CRONJOB` schedule that is validated first; none of these carries data from outside the container. When Fail2ban is enabled it also runs its ban and unban actions through `/bin/sh`; the only client-derived value in them is the offending IP address, which Fail2ban has already parsed as an address. The image's only awk call (`healthcheck.sh`) is a fixed program reading `/proc/<pid>/status` and does not use `sub`/`gsub`. Nothing in the image calls `wget`.
- **`sqlite-libs` `3.54.1-r0` → `3.54.1-r1`**, fixing **CVE-2026-119586** (HIGH), *arbitrary command execution via the `.recover` command*, the other HIGH finding of run #33. `.recover` belongs to the `sqlite3` command-line shell, which the image does not install; `sqlite-libs` is present only as a library for `python3` and `nodejs`, so the vulnerable code is not in the image's reach.
- **Residual findings are not resolved by this release.** The same five HIGH findings as in 5.1.8 remain: CVE-2026-69247, CVE-2026-69249 and GHSA-537c-gmf6-5ccf (`py3-cryptography-47.0.0-r0`), and CVE-2026-97687 and CVE-2026-97689 (`py3-urllib3-2.7.0-r0`). So do three MEDIUM and one LOW in the Python packages, and nginx.org's unfixed CVE-2009-4487 (unrated, reported as UNKNOWN). Alpine 3.24 still publishes no fixed build of either Python package. Their triage is unchanged: [docs/architecture.md → Known scanner findings](docs/architecture.md#known-scanner-findings-in-the-released-image). No nginx.org advisory applies to nginx 1.31.11. Scanned before publication on both architectures with Trivy 0.76.2 and the vulnerability database of 2026-12-20 13:09 UTC: no CRITICAL finding, all 36 Python distributions analysed, and within the scan policy.

### nginx-server image

- **No functional change.** The base is still `nginx:1.31.11-alpine3.24`, and nginx 1.31.11-r1, Alpine 3.24.4, Certbot `5.10.0-r0` (on `py3-acme` 5.6.0-r0), Node.js 24.24.0-r0, OpenSSL 3.5.10-r0 and Python 3.14.11-r0 are unchanged. Of the image's 148 Alpine packages, only the four above and, incidentally, `apk-tools` and `libapk` (`3.0.12-r0` → `3.0.13-r0`) differ from 5.1.8 on either architecture.

### Internal

- The vulnerability policy and the security workflow are unchanged. The failing daily scans of 5.1.8 were correct policy violations (Alpine fixes available), not a scanner or parser fault.
- `js/package.json` and `js/package-lock.json` report `5.1.9`.

## [5.1.8] — 2026-12-12

Security release. The image is rebuilt from the unchanged Dockerfile, so that its unversioned `apk add nodejs` picks up the Node.js security build Alpine 3.24 now publishes. No application, configuration or Dockerfile change.

### Security

- **`nodejs` `24.22.3-r0` → `24.24.0-r0`** (Alpine 3.24 `main`, both architectures). This is what failed the daily security scan of 5.1.7 (run #26, vulnerability database of 2026-12-11) on `linux/amd64` and `linux/arm64`: four HIGH findings with a fix — **CVE-2026-143941** (*denial of service via use-after-free in HTTP/2 stream resets*), **CVE-2026-143942** (*user impersonation via incomplete TLS renegotiation certificate validation*), **CVE-2026-143943** (*server impersonation via improper IPv6 TLS hostname verification*) and **CVE-2026-143948** (*denial of service via unhandled passphrase prompt during PEM public key parsing*). The update also fixes CVE-2026-143884, CVE-2026-143936, CVE-2026-143937, CVE-2026-143938, CVE-2026-143940, CVE-2026-143947, CVE-2026-143949, CVE-2026-144275, CVE-2026-144276, CVE-2026-144277 and CVE-2026-144283 (MEDIUM). Run #26 also listed CVE-2026-123873 (LOW) against `nodejs`; the vulnerability database of 2026-12-12 no longer reports it for 24.22.3-r0.

  None of the four HIGH findings is reachable in the shipped image. Node.js only runs the one-shot `entrypoint.js` configuration step and the mode handlers it calls (renewal, backup); it exits before nginx starts serving and never listens on a port. The runtime JavaScript, and its only runtime dependency `luxon`, import none of `http`, `https`, `http2`, `tls`, `net` or `crypto`, and parse no PEM keys: certificates and keys are only copied as files. The fix is taken because the scan policy requires every available fix, not because of exposure.
- **Residual findings are not resolved by this release.** The same five HIGH findings as in 5.1.7 remain: CVE-2026-69247, CVE-2026-69249 and GHSA-537c-gmf6-5ccf (`py3-cryptography-47.0.0-r0`), and CVE-2026-97687 and CVE-2026-97689 (`py3-urllib3-2.7.0-r0`). So do three MEDIUM and one LOW in the Python packages, and nginx.org's unfixed CVE-2009-4487 (unrated, reported as UNKNOWN). Alpine 3.24 still publishes no fixed build of either Python package. Their triage is unchanged: [docs/architecture.md → Known scanner findings](docs/architecture.md#known-scanner-findings-in-the-released-image). No nginx.org advisory applies to nginx 1.31.11. Scanned before publication on both architectures with Trivy 0.76.2 and the vulnerability database of 2026-12-12 13:08 UTC: no CRITICAL finding, all 36 Python distributions analysed, and within the scan policy.

### nginx-server image

- **No functional change.** The base is still `nginx:1.31.11-alpine3.24`, and nginx 1.31.11-r1, Alpine 3.24.4, Certbot `5.10.0-r0` (on `py3-acme` 5.6.0-r0), OpenSSL 3.5.10-r0, BusyBox 1.37.0-r32, `sqlite-libs` 3.54.1-r0 and Python 3.14.11-r0 are unchanged. Of the image's 148 Alpine packages, only `nodejs` and, incidentally, `apk-tools` and `libapk` (`3.0.11-r0` → `3.0.12-r0`) differ from 5.1.7 on either architecture. `node --version` reports `v24.24.0`.

### Internal

- The vulnerability policy and the security workflow are unchanged. The failing daily scan of 5.1.7 (run #26) was a correct policy violation (an Alpine fix available), not a scanner or parser fault.
- `js/package.json` and `js/package-lock.json` report `5.1.8`.

## [5.1.7] — 2026-12-10

Security release. nginx moves to 1.31.11 for six advisories published on 2026-12-09, and the rebuild picks up Alpine's `sqlite-libs` and `python3` security builds. No application, configuration or Dockerfile change beyond the base-image tag.

### Security

- **nginx `1.31.10` → `1.31.11`** (base image `nginx:1.31.11-alpine3.24`), fixing six advisories nginx.org published on 2026-12-09, each vulnerable through 1.31.10 and fixed in 1.31.11 and 1.30.9. nginx.org no longer rates advisories, so all six are reported as UNKNOWN; each fails the scan policy because it names a fixed release. The published 5.1.6 image is subject to all six.
  - **CVE-2026-137663** — *Use-after-free when discarding request body* (vulnerable 0.8.21–1.31.10).
  - **CVE-2026-141128** — *Segmentation fault in TLS 1.3 keepalive connections* (vulnerable 1.13.0–1.31.10).
  - **CVE-2026-141132** — *Buffer overflow when using `underscores_in_headers`* (vulnerable 1.23.0–1.31.10).
  - **CVE-2026-141133** — *Memory disclosure via `$document_root`* (vulnerable 0.7.44–1.31.10).
  - **CVE-2026-141135** — *Use-after-free in HTTP/3 with OCSP* (vulnerable 1.25.0–1.31.10).
  - **CVE-2026-141138** — *Buffer overflow in `ngx_http_mp4_module`* (vulnerable 1.21.4–1.31.10).

  Two of these are reached by the configurations this image generates. CVE-2026-137663 is on the request-body discard path, which runs whenever nginx answers a request that carried a body without proxying it — the built-in port-80→HTTPS redirect does exactly this for a POST. CVE-2026-141128 is on TLS 1.3 keepalive connections, which every HTTPS site keeps alive. The other four need configuration this image does not generate: `underscores_in_headers on;` (CVE-2026-141132), an exposed `$document_root` (CVE-2026-141133), HTTP/3 with OCSP stapling (CVE-2026-141135), and the mp4 module serving a crafted file (CVE-2026-141138) — though a site file or config override could enable them. The new base keeps the same nginx build options and modules (HTTP/2, HTTP/3, SSL, realip, stream SSL/preread) and OpenSSL 3.5.10.
- **`sqlite-libs` `3.53.4-r0` → `3.54.1-r0`** (picked up by `apk upgrade --available`), fixing three HIGH findings — **CVE-2026-119373**, **CVE-2026-119374** and **CVE-2026-119379** — plus CVE-2026-119371, CVE-2026-119372, CVE-2026-119375, CVE-2026-119376, CVE-2026-119378 and CVE-2026-119591 (MEDIUM) and CVE-2026-119377 (LOW). The published 5.1.6 image fails the scan policy on the three HIGH findings.
- **`python3` `3.14.10-r2` → `3.14.11-r0`** (with its `pyc`, `python3-pyc`, `python3-pycache-pyc0` and `python3-ndbm` subpackages, via `apk upgrade --available`), fixing **CVE-2026-115791** (HIGH) plus CVE-2026-16052, CVE-2026-107784, CVE-2026-116566, CVE-2026-119170 and CVE-2026-124249 (MEDIUM) and CVE-2026-115559 (LOW). CVE-2026-115791 entered Trivy's vulnerability database after the 5.1.6 daily scan this release answers (run #24, database of 2026-12-09), so it is not among that run's nine violations; the pre-release scan here, on the database of 2026-12-10, reports it as a fourth HIGH policy violation of the published image. python3 is in the image because Certbot and Fail2ban depend on it.
- **Residual findings are not resolved by this release.** The same five HIGH findings as in 5.1.6 remain: CVE-2026-69247, CVE-2026-69249 and GHSA-537c-gmf6-5ccf (`py3-cryptography-47.0.0-r0`), and CVE-2026-97687 and CVE-2026-97689 (`py3-urllib3-2.7.0-r0`). So do three MEDIUM and one LOW in the same two packages, and nginx.org's unfixed CVE-2009-4487 (unrated, reported as UNKNOWN). Alpine 3.24 still publishes no fixed build of either Python package. Their triage is unchanged: [docs/architecture.md → Known scanner findings](docs/architecture.md#known-scanner-findings-in-the-released-image). Scanned before publication on both architectures with Trivy 0.76.2 and the vulnerability database of 2026-12-10 07:07 UTC: no CRITICAL finding, all 36 Python distributions analysed, and within the scan policy.

### nginx-server image

- **No functional change.** The base moves to `nginx:1.31.11-alpine3.24`; Certbot stays at `5.10.0-r0` (on `py3-acme` 5.6.0-r0), Node.js at 24.22.3, OpenSSL at 3.5.10-r0 and BusyBox at 1.37.0-r32. The image still has 148 Alpine packages on both architectures; compared with 5.1.6 only nginx and its five modules (`1.31.10-r1` → `1.31.11-r1`), the five `python3` packages (`3.14.10` → `3.14.11-r0`), `sqlite-libs` (`3.53.4-r0` → `3.54.1-r0`), and incidentally `libffi` (`3.8.2-r0` → `3.8.3-r0`) and `xz-libs` (`5.8.4-r0` → `5.8.5-r0`) differ. nginx reports "built with OpenSSL 3.5.9 … (running with OpenSSL 3.5.10)". Verified on `linux/amd64` and `linux/arm64`: HTTP/1.1 and HTTP/2 over TLS, TLS 1.2 and 1.3 (TLS 1.1 refused), keepalive over TLS 1.3, reverse proxying to a dynamically resolved upstream, the port-80→HTTPS redirect discarding a POST body, request bodies proxied over TLS, and the healthcheck all behave as before. Against a Pebble test CA, Let's Encrypt mode issued at startup, renewed through `certbot_renew.sh` with an nginx reload, and restored its certificates and ACME accounts after a container replacement.

### Internal

- The vulnerability policy and the security workflow are unchanged. The failing daily scan of 5.1.6 (run #24) was a correct policy violation — three Alpine HIGH fixes available and six nginx advisories with a fixed release — not a scanner or parser fault.
- `js/package.json` and `js/package-lock.json` report `5.1.7`.

## [5.1.6] — 2026-12-02

Bug-fix release. Where an ACME server has several accounts — which 5.1.5 legitimately restores — new Let's Encrypt certificates can be requested again, with an account chosen explicitly. Renewals and existing certificates are unchanged.

### Fixed

- **New certificates were never requested when the ACME server had several accounts.** Since 5.1.5 a replacement container restores every account an installed certificate renews with. A container replaced under 4.0.0–5.1.4 that then issued a certificate had registered a second account, so its backup holds two, and both come back. Certificate requests ran `certbot certonly` without an account, and with two accounts for one server Certbot 5.10.0 cannot choose non-interactively: it stops with *Please choose an account* before contacting the CA. A new site was therefore never issued. Reproduced against the published 5.1.5 with a local ACME test server: two accounts, a certificate under each, both restored and renewed after a container replacement, then a third site fails with exactly that error. Existing certificates renewed normally throughout, because `certbot renew` uses the account recorded in each renewal config.
- **A certificate whose domains changed could be lost.** Startup replaces such a certificate by deleting its lineage and requesting a new one. With several accounts the request failed after the deletion, leaving the site without a certificate. The account is now decided before anything is deleted. A replaced certificate keeps the account it already had. If no account may be used, the current certificate is kept and stays served.

### Added

- **`account` in a `config.json` entry** names the ACME account to request that site's certificate with, by its Certbot account ID: 32 lowercase hexadecimal characters, the account's directory name under `/etc/letsencrypt/accounts/<server>/`. It is optional and applies only when a certificate is requested. It is never passed to `certbot renew`, never rewrites a renewal config, and never reissues an existing certificate. A malformed value fails startup like any other invalid entry. A well-formed ID that does not exist for the site's ACME server stops only that site's request, with a message naming the server and its accounts. See [docs/letsencrypt.md → Several ACME accounts for one server](docs/letsencrypt.md#several-acme-accounts-for-one-server).

### Changed

- **Every certificate request now chooses its account explicitly** (`--account`). The choice is made for the ACME server the request actually goes to: production for `letsencrypt`, staging for `letsencrypt-staging`, or a `server` set in a Certbot `cli.ini`. It applies Certbot's own precedence, which `js/letsencrypt/certbot_account.py` obtains from Certbot's parser. The rules:
  - a replaced certificate keeps its own account;
  - otherwise the account `config.json` names is used, and never another one in its place;
  - otherwise the server's only account is used;
  - with no account, Certbot registers one, as on a first start;
  - with several accounts and none named, no request is made, and startup reports why and which setting chooses.

  An account of another server is never used, and no choice is ever made by order, age or name. Installations with at most one account per server behave as before and need no configuration.
- A request that is not made is an error for that site only. The site's status line says `not requested — no ACME account could be chosen`, or `not replaced` for an existing certificate. Every other site is served, backups are written, and renewals stay scheduled. The 5.1.5 startup warning about several accounts now points to the `account` setting instead of saying that issuance is impossible.

### Security

- Account IDs are validated at startup and again immediately before Certbot runs, and are passed as their own argument. No other value can reach `--account`. The account probe is read-only: it registers nothing, writes nothing and contacts no CA. It reports an unloadable account by exception type only, never by file contents.
- No account is created, deleted, consolidated or replaced to resolve the ambiguity, and no renewal config is modified. The 5.1.5 account restore is unchanged.
- **No package changes, and no new findings.** Rebuilt with `--pull --no-cache` from the unchanged base (`nginx:1.31.10-alpine3.24`), the image has the same 148 Alpine packages as 5.1.5 on both architectures, with no pending updates. nginx 1.31.10, Alpine 3.24.4, Certbot `5.10.0-r0`, Node.js 24.22.3, Python 3.14.10 and OpenSSL 3.5.10 are unchanged, and no dependency was added. Scanned before publication on both architectures with Trivy 0.76.2 and the vulnerability database of 2026-12-02 19:16 UTC: no CRITICAL finding, all 36 Python distributions analysed, and within the scan policy. The residual findings are those of 5.1.5: five HIGH, in `py3-cryptography` (CVE-2026-69247, CVE-2026-69249, GHSA-537c-gmf6-5ccf) and `py3-urllib3` (CVE-2026-97687, CVE-2026-97689), with no Alpine build that fixes them; three MEDIUM and one LOW; and nginx.org's unfixed CVE-2009-4487. Their triage is unchanged: [docs/architecture.md → Known scanner findings](docs/architecture.md#known-scanner-findings-in-the-released-image).

### Known limitations

- A `server` set in Certbot's own `cli.ini` (a custom ACME server) is not a documented configuration of this image. Requests follow it, but Certbot then also ignores the account recorded in each renewal config when renewing, so several accounts for such a server cannot renew non-interactively. That is Certbot behaviour, not changed here.
- Accounts from Let's Encrypt's retired ACMEv1 endpoint, which Certbot links into the v2 directory on first use, are not considered when choosing. This image has never created such accounts.

### Internal

- `js/tests/issuance-account.test.js` (34 tests) covers the selection rules: zero, one and several accounts, a configured account that exists, is missing, belongs to another server or cannot be loaded, replaced lineages of the same and of another server, unusable account data, production and staging, and repeated runs. It also covers the probe's interface and what reaches Certbot: the chosen account as its own argument, and options, paths, shell syntax and malformed IDs refused before Certbot runs. `js/tests/issuance-account-handler.test.js` (9 tests) pins the step in startup: after the 5.1.5 account restore, only for real requests, before deletion when a certificate is replaced, a refused request keeping the current certificate in service, and recovery on the next start. `js/tests/validate.test.js` covers the new field.
- `tests/integration/letsencrypt-account-restore.sh` now runs, against Pebble:
  - two accounts with a certificate under each, a container replacement, a new site refused without `account` and issued with it, its renewal config recording that account;
  - a later `account` change that reissues nothing, renewal of all certificates each with its own account, a certificate whose domains change replaced with its own account, and a second replacement;
  - with one account, a new site issued with it automatically;
  - account selection checked offline against the image's own Certbot: production, staging and a custom server, a staging/custom-server conflict, unloadable accounts, no account data printed and no side effects.

  Renewal runs without a `server` in `cli.ini`, so Certbot uses each renewal config's account as in production, and no account is ever passed to a renewal. Against 5.1.5 the test fails where the new site should be issued with the configured account (*Please choose an account*).
- The Dockerfile comment on the Certbot pin now names the account probe as a second reason the pin is load-bearing. No build instruction changed.
- `js/package.json` and `js/package-lock.json` report `5.1.6`.

## [5.1.5] — 2026-12-02

Bug-fix release. A container that restores its Let's Encrypt certificates from `CERTBOT_BACKUP_PATH` now also restores the ACME account they renew with, so the restored certificates keep renewing. This had been broken since 4.0.0.

### Fixed

- **Renewal after a container replacement.** Since 4.0.0, a new container started on an existing backup volume installed each certificate from the backup, but not the ACME account that certificate's renewal config names (`account = …`). That account lives in `accounts/<server>/<account-id>/`, which the backup has always held. Certificates were served normally, but every renewal failed with `Account at /etc/letsencrypt/accounts/…/<account-id> does not exist`. That error came from the cron renewal `certbot_renew.sh` runs, and also from manual runs, where test setups that set the ACME server themselves instead saw *You must agree in order to register with the ACME server*. Left alone, the certificates expired. The bulk restore of releases before 4.0.0 copied `accounts/` along with everything else; its per-certificate replacement installed only `renewal/`, `live/` and `archive/`.

  Startup now checks every installed, configured certificate after recovering certificates from the backup and before requesting any new one. It restores the account the certificate renews with when that account is missing. This is a new step, `js/letsencrypt/restore_accounts.js`; certificate validation, recovery and the backup format are unchanged. Reproduced against a local ACME test server with 5.1.4 on `linux/amd64` and `linux/arm64`: renewal fails in the replacement container with the error above, and succeeds once only the account directory is added. With this release, the replacement container renews its restored certificates into their existing lineages with their original account, nginx reloads onto them, and the backup records them.
- **Existing backups work as they are.** Backups written by 4.0.0–5.1.4 (and earlier) already contain `accounts/`, so upgrading — which means starting a new container on the same volume — brings the account back on the first start. That includes containers whose renewals have been failing since an earlier replacement. The manual `cp -a /home/letsencrypt/accounts /etc/letsencrypt/` workaround documented for 5.1.3 and 5.1.4 is no longer needed.
- **Only the accounts installed certificates use are restored**, and each one only if it is missing locally; an existing account is never overwritten. Restoring more would be harmful: verified with Certbot 5.10, `certbot certonly` cannot choose between two accounts of one ACME server non-interactively ("Please choose an account"), so an extra account in the backup could stop new certificates from being issued. A certificate requested in a replacement container therefore reuses the restored account instead of registering another one.

### Security

- **Account keys keep their protection.** A restored account gets Certbot's own modes, whatever the backup copy had: directories `0700`, `private_key.json` `0400`, `regr.json` and `meta.json` `0644`, owned by root. Only those three files are copied. The backup copy is read without following any symbolic link, and is refused unless every file is a regular file with valid JSON of the expected shape (the key must hold a private JWK). Refusals and errors name paths only, never file contents. The account is staged in a private directory outside `accounts/` and installed with a single rename, so a failure or crash never leaves a partial account where Certbot looks. A staged copy left by a crash is removed on the next start. Server URLs and account IDs from renewal configs are validated before they are used to build paths.
- **Nothing is registered or accepted in place of a missing account.** If an account cannot be restored — the backup lacks it, its copy is incomplete or corrupt, or `CERTBOT_BACKUP` is off — the certificate stays installed and served. Startup logs an error naming the account and the reason, and adds `renewal: will fail` to that certificate's status line. No new account is registered and no terms of service are accepted on the operator's behalf.
- **No package changes, and no new findings.** Rebuilt with `--pull --no-cache` from the unchanged Dockerfile and base (`nginx:1.31.10-alpine3.24`), the image has the same 148 Alpine packages as 5.1.4 on both architectures; Alpine 3.24 has published no update for them since. nginx 1.31.10, Alpine 3.24.4, Certbot `5.10.0-r0` (on `py3-acme` 5.6.0-r0), Node.js 24.22.3, Python 3.14.10, OpenSSL 3.5.10 and BusyBox 1.37.0-r32 are unchanged. Scanned before publication on both architectures, Trivy 0.76.2 found no CRITICAL finding, and all 36 Python distributions Alpine installs were analysed; the image is within the scan policy. The residual findings are those of 5.1.4: five HIGH, in `py3-cryptography` (CVE-2026-69247, CVE-2026-69249, GHSA-537c-gmf6-5ccf) and `py3-urllib3` (CVE-2026-97687, CVE-2026-97689), with no Alpine build that fixes them; three MEDIUM and one LOW; and nginx.org's unfixed CVE-2009-4487. Their triage is unchanged: [docs/architecture.md → Known scanner findings](docs/architecture.md#known-scanner-findings-in-the-released-image).

### Known limitations

- **A backup without the account cannot be repaired from the certificate.** The account key exists only in `accounts/`. Such a certificate is served until it expires. To move it to a new account, reissue it into the same lineage with `certbot certonly … --force-renewal --agree-tos` and restart the container: [docs/troubleshooting.md → Renewal fails because the ACME account is missing](docs/troubleshooting.md#renewal-fails-because-the-acme-account-is-missing).
- **Two accounts for one server.** A container replaced under 4.0.0–5.1.4 that then issued a certificate registered a second account, and its backup holds both. Both are restored, because each renews its own certificates. Until the certificates are moved onto one account, Certbot cannot issue new certificates for that server; startup warns about this. See [docs/troubleshooting.md → New certificates fail with "Please choose an account"](docs/troubleshooting.md#new-certificates-fail-with-please-choose-an-account).
- A certificate that expired while its renewals were failing is not restored; it is requested again as on a first start. If no other certificate brought the account back, that request registers a new account, as it always has.

### Internal

- `js/tests/restore-accounts.test.js` (58 tests, real files and symlinks) covers the restore itself:
  - restoring a referenced account, modes and ownership, and a backup→restore round trip through `backupCertbotState`;
  - several certificates on one account, several accounts, production and staging apart, unreferenced accounts left alone;
  - an existing account never overwritten, idempotence;
  - missing, incomplete, corrupt and truncated backup copies, a backup with no accounts at all, `CERTBOT_BACKUP` off;
  - symbolic links in the backup and in `/etc/letsencrypt`, unsupported server URLs and account IDs, injected install failures, interrupted restores.
- `js/tests/account-restore-handler.test.js` pins the step's place in startup (after recovery, before issuance), and that a certificate without its account is reported, still served, and never reissued for it.
- `tests/integration/letsencrypt-account-restore.sh`, a new CI job, runs the whole lifecycle against a local ACME test server (Pebble 2.10.3, pinned by digest) on an internal Docker network, without Let's Encrypt or the internet:
  - issue certificates, back up, remove the container, start a replacement on the same volume;
  - restore the certificates and accounts, renew through `certbot_renew.sh` once due, and check the reload, the served certificate, the healthcheck and the backup;
  - replace the container again;
  - start a replacement on a backup without the account.

  It covers one account and two. Against 5.1.4 it fails at the renewal with the error above. `ORIGINAL_IMAGE` lets an older release write the first backup.
- `docs/letsencrypt.md` replaces the known-issue workaround with what the backup holds and which parts of it are sensitive, what a replacement restores, how to check that renewal will work (`certbot renew --dry-run` does not: it uses a separate staging account), and what upgrading from 4.0.0–5.1.4 means. `docs/troubleshooting.md` covers a missing account and the two-account state; `docs/architecture.md` describes the step.
- `js/package.json` and `js/package-lock.json` report `5.1.5`.

## [5.1.4] — 2026-12-02

Security release. The image is rebuilt from the unchanged Dockerfile, so that its `apk upgrade --available` picks up the OpenSSL and BusyBox security builds Alpine 3.24 published on 2026-12-01. No application, configuration or Dockerfile change.

### Security

- **OpenSSL `3.5.9-r1` → `3.5.10-r0`** (`openssl`, `libssl3`, `libcrypto3`; Alpine aports `cfb6d670`, upstream [OpenSSL 3.5.10](https://github.com/openssl/openssl/releases/tag/openssl-3.5.10)). This is what failed the daily security scan of 5.1.3 on 2026-12-01 on both architectures: **CVE-2026-124709** (HIGH), *unbounded memory retention in QUIC server for rejected streams*, which Alpine had fixed in `3.5.9-r2` that morning, reported once for each of the three packages. Against the vulnerability database of 2026-12-02, 5.1.3 also fails on **CVE-2026-107494** (HIGH), *unbounded QUIC `RETIRE_CONNECTION_ID` frame sending queue*. The update also fixes CVE-2026-84786, CVE-2026-120666 and CVE-2026-121482 (MEDIUM) and CVE-2026-107493 and CVE-2026-84785 (LOW). The HIGH ratings are Red Hat's (CVSS 7.5); OpenSSL rates every CVE fixed in 3.5.10 as Low. Neither HIGH finding is reachable in the shipped configuration: both are in OpenSSL's own QUIC stack, which nothing in the image uses. nginx implements QUIC itself and takes only OpenSSL's QUIC TLS callbacks (`SSL_set_quic_tls_cbs`), and the generated configurations do not enable HTTP/3. Node.js, Python's `ssl`, `cryptography` and `curl` import no QUIC API.
- **BusyBox `1.37.0-r31` → `1.37.0-r32`** (`busybox`, `busybox-binsh`, `ssl_client`; aports `b52cea3a`), fixing **CVE-2026-140044** (HIGH), *information disclosure via unconfigured HTTP daemon document root*, a further policy violation of 5.1.3 under the 2026-12-02 database. The fix gives Alpine's OpenRC `httpd` service an explicit document root and user. Those files belong to `busybox-extras-openrc`, which the image does not install (nor `busybox-extras` or OpenRC), and the image's BusyBox has no `httpd` applet, so the image was not exposed. Alpine records the fix against the whole `busybox` source package, so all three subpackages are reported. The BusyBox binary is built from the same sources as `r31`.
- **Residual findings are not resolved by this release.** The same five HIGH findings as in 5.1.3 remain: CVE-2026-69247, CVE-2026-69249 and GHSA-537c-gmf6-5ccf (`py3-cryptography-47.0.0-r0`), and CVE-2026-97687 and CVE-2026-97689 (`py3-urllib3-2.7.0-r0`). So do CVE-2026-69248, CVE-2026-97688 and CVE-2026-59890 (MEDIUM), GHSA-xmj3-9gf7-h52w (LOW), and nginx.org's unfixed CVE-2009-4487 (unrated, reported as UNKNOWN). Alpine 3.24 still publishes no fixed build of either Python package. Their triage is unchanged: [docs/architecture.md → Known scanner findings](docs/architecture.md#known-scanner-findings-in-the-released-image). Scanned before publication on both architectures: no CRITICAL finding, and within the scan policy.

### nginx-server image

- **No functional change.** The base is still `nginx:1.31.10-alpine3.24` with the same upstream image, and nginx 1.31.10, Alpine 3.24.4, Certbot `5.10.0-r0`, Node.js 24.22.3 and Python 3.14.10 are unchanged. Of the image's 148 Alpine packages, only the six above differ from 5.1.3 on either architecture. nginx, Node.js, Python and `cryptography` load the new OpenSSL through the same `libssl.so.3`/`libcrypto.so.3` (nginx reports "built with OpenSSL 3.5.9, running with OpenSSL 3.5.10"). Compared with 5.1.3 on `linux/amd64` and `linux/arm64`, custom-certificate mode with RSA and ECDSA certificates (TLS 1.3 and 1.2 with the same ciphers, TLS 1.0/1.1 refused, HTTP/2 and HTTP/1.1, the served certificate, reverse proxying and its forwarded headers, the port-80 redirect, the refusing default vhost) and development mode's self-signed certificate behave identically. Against a Pebble test CA, Let's Encrypt mode issued at startup, renewed through `certbot_renew.sh` with an nginx reload, and came back after a restart.

### Known issue (not changed by this release)

- **Renewal after a container replacement**, as described under 5.1.3: a container that restores a certificate from `CERTBOT_BACKUP_PATH` does not restore the ACME account, so its renewals fail until `docker exec <container> cp -a /home/letsencrypt/accounts /etc/letsencrypt/` is run once.

### Internal

- The vulnerability policy and the security workflow are unchanged. The failing daily scans of 5.1.3 were correct policy violations (Alpine fixes available), not a scanner or parser fault.
- `js/package.json` and `js/package-lock.json` report `5.1.4`.

## [5.1.3] — 2026-12-01

Security release. nginx moves to 1.31.10 for CVE-2026-132779, the rebuild picks up Alpine's libxml2 and libexpat security builds, and Certbot moves to 5.10.0-r0 because Alpine 3.24 no longer publishes the 5.6.0-r0 build the image pinned. The vulnerability monitoring, which had stopped evaluating the image when nginx.org changed its advisory page, works again and now fails on any nginx advisory that has a fix, rated or not.

### Security

- **nginx `1.31.9` → `1.31.10`** (base image `nginx:1.31.10-alpine3.24`), fixing **CVE-2026-132779**, *Excessive CPU usage in TLS 1.3 with ssl_early_data* ([nginx security advisories](https://nginx.org/en/security_advisories.html): vulnerable 1.21.4–1.31.9, fixed in 1.31.10 and 1.30.8). nginx.org rated it "medium" before it removed ratings. The configurations this image generates never set `ssl_early_data`, which is off by default: on 5.1.2 the server offered no early data (session tickets with a maximum of 0) and accepted it only once a site file added `ssl_early_data on;`. Deployments that enabled early data in their own site files or config overrides were exposed. The new base keeps the same nginx build options and modules (HTTP/2, HTTP/3, SSL, realip, stream SSL/preread) and OpenSSL 3.5.9.
- **libxml2 `2.13.9-r3` → `2.13.9-r5`**, fixing six HIGH findings — CVE-2026-11979, CVE-2026-86138, CVE-2026-86139, CVE-2026-86140, CVE-2026-86142 and CVE-2026-86143 — plus CVE-2026-0990, CVE-2026-1757 and CVE-2026-86137 (MEDIUM) and CVE-2026-0989, CVE-2026-0992 and CVE-2026-86141 (LOW). The published 5.1.2 image fails the scan policy on the six HIGH findings.
- **libexpat `2.10.0-r0` → `2.11.0-r0`**, fixing CVE-2026-124317, CVE-2026-128241 and CVE-2026-134703 (MEDIUM).
- **Residual findings are not resolved by this release.** Certbot 5.10.0 does not change the Python packages under it: `py3-cryptography-47.0.0-r0`, `py3-urllib3-2.7.0-r0`, `py3-openssl-26.1.0-r0` and `py3-setuptools-82.0.1-r1` are the same builds as in 5.1.2, and Alpine 3.24 still publishes no fixed build of either `py3-cryptography` or `py3-urllib3`. The same five HIGH findings therefore remain — CVE-2026-69247, CVE-2026-69249 and GHSA-537c-gmf6-5ccf (`cryptography`), CVE-2026-97687 and CVE-2026-97689 (`urllib3`) — with CVE-2026-69248, CVE-2026-97688 and CVE-2026-59890 (MEDIUM) and GHSA-xmj3-9gf7-h52w (LOW), and nginx.org's unfixed CVE-2009-4487. Their triage is unchanged: [docs/architecture.md → Known scanner findings](docs/architecture.md#known-scanner-findings-in-the-released-image). Scanned before publication on both architectures: no CRITICAL finding, and within the scan policy.

### Changed

- **Certbot `5.6.0-r0` → `5.10.0-r0`.** Alpine 3.24 replaced the 5.6.0 build on 2026-11-29, so the old pin no longer resolved and the weekly fresh rebuild had been failing at the build step. Alpine kept `py3-acme` at 5.6.0-r0 although Certbot 5.10.0 declares `acme>=5.10.0`, so the pair was verified rather than assumed: every `acme` name Certbot 5.10.0 uses exists in acme 5.6.0, Certbot's bundled test suite passes against it (1221 passed, 26 skipped), and against a Pebble test CA on `linux/amd64` and `linux/arm64` the image issued, renewed, reissued on a domain change, deleted and restored certificates, and took over and renewed a lineage that 5.6.0 had issued. `certbot certificates` (including the `Identifiers:` field), `certbot delete`, the lineage layout and the failure cases the code relies on behave exactly as under 5.6.0. Existing lineages and backups are used as they are.
- Other package updates from the new base and `apk upgrade --available`: `python3` `3.14.10-r1` → `r2` (with the new `python3-ndbm` subpackage), `zstd-libs` `1.5.7-r2` → `1.6.0-r1`, `libffi` `3.5.2-r1` → `3.8.2-r0`, `apk-tools`/`libapk` `3.0.9` → `3.0.11`. Node.js stays at 24.22.3, OpenSSL at 3.5.9-r1, Alpine at 3.24.

### Known issue (not changed by this release)

- **Renewal after a container replacement.** When a new container restores a certificate from `CERTBOT_BACKUP_PATH`, it installs the certificate but not the ACME account it was issued under, so the first renewal that falls due fails (*You must agree in order to register with the ACME server*), and so does every later renewal run. Reproduced against a test CA with 5.1.2 and 5.1.3 alike; this release does not change it. Until it is fixed, copy the account back once after replacing the container: `docker exec <container> cp -a /home/letsencrypt/accounts /etc/letsencrypt/`.

### Internal

- **The security scan reads the nginx.org advisory page again.** On 2026-11-25 nginx.org removed the "Severity:" line from every advisory ([nginx/nginx.org@b9f18f60](https://github.com/nginx/nginx.org/commit/b9f18f60d2)). The report script skipped every entry without one, found none, and from that day every daily scan stopped on both architectures with *Security report input unusable* (exit 2) instead of evaluating the image — which hid the libxml2 findings above. A rating is now optional, an unrated advisory is shown as UNKNOWN, and the old ratings are still understood. The parser no longer skips anything: every list entry that mentions a vulnerability must parse completely (title, "Not vulnerable:" and "Vulnerable:" versions in a known form), every "Vulnerable:" line and CVE identifier on the page must belong to a parsed advisory, and the page must be the advisory page and complete; anything else is a scanner failure that names the entry or describes what was fetched. The fixed minimum of ten entries is gone. The fetch step logs and keeps the response's status, content type, size and final URL.
- **An nginx advisory with a fixed release now fails the scan, whatever its rating.** With no ratings on nginx.org, the severity could no longer decide, and a fixable nginx vulnerability would only have produced a warning. The policy now fails on any nginx.org advisory that applies to the installed nginx and lists a newer fixed release; one without a fix is listed in the summary and raised as a warning for triage. The weekly rebuild also treats such an advisory, cleared by the rebuild, as a reason to rebuild and release. The rest of the policy is unchanged.
- **Advisories are matched per release branch.** nginx.org writes one vulnerable range across branches (`1.21.4-1.31.9`) and each branch's fix separately (`1.31.10+, 1.30.8+`). A release at or above the fix listed for its own branch, or listed exactly, is no longer reported inside the range (so 1.30.8 is not affected by CVE-2026-132779, while 1.30.7 and 1.31.9 are), and a fix on one branch is never taken for another. An installed nginx version that is not plain `major.minor.patch` is refused as unusable input.
- nginx.org findings are listed in the job summary (they are not part of Trivy's report and appeared nowhere but in the counts), and attributed to the upstream base image when its nginx has them too, rather than to nginx-server.
- `js/tests/security-report.test.js` covers both page formats with excerpts of the real page, rated and unrated advisories, mainline and stable releases on both sides of a fix, CVE-2026-132779 for 1.31.9 (exit 1) and 1.31.10 (exit 0), unfixed advisories, malformed versions and pages, and exit codes 0, 1 and 2; `js/tests/letsencrypt-utils.test.js` parses a `certbot certificates` listing transcribed from Certbot 5.10.0.
- `js/package.json` and `js/package-lock.json` report `5.1.3`.

## [5.1.2] — 2026-11-22

Security maintenance release. The image is rebuilt from the unchanged Dockerfile, so that its `apk upgrade --available` picks up the Alpine 3.24 security builds of libxml2 and OpenSSL published since 5.1.1. No application or configuration change is intended.

### Security

- **libxml2 `2.13.9-r2` → `2.13.9-r3`, fixing CVE-2026-86144 (HIGH).** libxml2's XInclude processing did not pass on the parser flags (such as `XML_PARSE_NONET`). Alpine 3.24 backports the upstream fix in `2.13.9-r3` ([Alpine](https://security.alpinelinux.org/vuln/CVE-2026-86144), [OSV](https://osv.dev/vulnerability/ALPINE-CVE-2026-86144)). Because 5.1.1 still had the old build while a fixed one was available, its daily security scan failed from 2026-11-21. libxml2 comes from the upstream `nginx:1.31.9-alpine3.24` image, which still ships `2.13.9-r2`. In this image it is used only by nginx's optional xslt and njs dynamic modules and the `xsltproc` and `njs` tools, and the shipped configuration loads none of them.
- **OpenSSL `3.5.9-r0` → `3.5.9-r1`** (`openssl`, `libssl3`, `libcrypto3`), with Alpine's fixes for the [2026-11-10 OpenSSL advisory](https://openssl-library.org/news/secadv/20261110.txt): CVE-2026-95691, CVE-2026-95692 and CVE-2026-107496 (MEDIUM), and CVE-2026-88822 and CVE-2026-88823 (LOW). The upstream OpenSSL version is still 3.5.9.
- **Residual findings are not resolved by this release.** The same five HIGH findings as in 5.1.1 remain: `py3-cryptography-47.0.0-r0` (CVE-2026-69247, CVE-2026-69249, GHSA-537c-gmf6-5ccf) and `py3-urllib3-2.7.0-r0` (CVE-2026-97687, CVE-2026-97689). So do the three MEDIUM and one LOW Python findings and the nginx.org CVE-2009-4487 (LOW). Alpine 3.24 still publishes no fixed build of either Python package, so the policy reports these HIGH findings as awaiting an Alpine build rather than failing on them. Their triage is unchanged: [docs/architecture.md → Known scanner findings](docs/architecture.md#known-scanner-findings-in-the-released-image).

### nginx-server image

- **No functional change.** nginx 1.31.9, Alpine 3.24, Certbot `5.6.0-r0` and Node.js 24.22.3 are unchanged, and so are the upstream base's `linux/amd64` and `linux/arm64` images. Of the image's 147 Alpine packages, only the four above differ from 5.1.1 on either architecture. The only other change inside the image is the version that `js/package.json` reports.

### Internal

- `js/package.json` and `js/package-lock.json` report `5.1.2`.

## [5.1.1] — 2026-11-18

Maintenance release. The `nginx-server` image has no intended runtime change; it is rebuilt from the same Dockerfile and published so that the repository version and the Docker Hub tags stay aligned. The substantive changes are in the Cloudflare example and in the vulnerability monitoring.

### nginx-server image

- **No functional change.** nginx stays at 1.31.9 (`nginx:1.31.9-alpine3.24`), Alpine at 3.24 and Certbot at `certbot=5.6.0-r0`. Inside the image, only the version that `js/package.json` and `js/package-lock.json` report differs from 5.1.0. Rebuilt with `--pull --no-cache` before publication, the image has the same 147 Alpine packages at the same versions as 5.1.0 on both architectures (Alpine 3.24.4, OpenSSL 3.5.9, Node.js 24.22.3), with no pending `apk` upgrade; the upstream `nginx:1.31.9-alpine3.24` tag now resolves to a new index digest, but to the same `linux/amd64` and `linux/arm64` images as before.
- **Known findings are not resolved by this release.** Scanned before publication with the workflow's settings on both architectures: 0 CRITICAL and the same five HIGH findings as 5.1.0 — `py3-cryptography-47.0.0-r0` (CVE-2026-69247, CVE-2026-69249, GHSA-537c-gmf6-5ccf) and `py3-urllib3-2.7.0-r0` (CVE-2026-97687, CVE-2026-97689) — plus the same three MEDIUM and one LOW, with no finding added or removed. Alpine 3.24 still publishes no fixed build for either package, so the policy reports them as HIGH findings awaiting an Alpine build and passes. Their triage is in [docs/architecture.md → Known scanner findings](docs/architecture.md#known-scanner-findings-in-the-released-image): one demonstrated false positive, two `cryptography` findings whose APIs are unused, one conditional and one reachable `urllib3` finding — documented, not formally accepted.

### Cloudflare example

- **`examples/cloudflare-custom-certs`: the Certbot sidecar moves from `certbot/dns-cloudflare:v5.6.0` to `v5.10.0`.** Scanned with Trivy 0.76.2 on `linux/amd64` and `linux/arm64` (identical per version), `v5.6.0` has 5 CRITICAL and 34 HIGH findings, among them its CA bundle (`certifi` with the compromised emSign roots), the `urllib3` 2.6.3 under the ACME client and the OpenSSL bundled in its `cryptography` wheel; `v5.10.0` has none of those and 0 CRITICAL / 5 HIGH, all five in the copies pip vendors inside itself (`urllib3` 2.7.0, `msgpack` 1.1.2, `setuptools` 70.3.0), which Certbot never imports — they are in `v5.6.0` too, and only became visible through the SBOM pip 26.2.2 ships. Verified against a local ACME test server and a mock Cloudflare API on an isolated network, on both architectures: the unchanged sidecar script issues, exports with the same modes, gates `nginx-server` through the healthcheck, renews, and reuses and renews a lineage created by `v5.6.0`. The sidecar's pin is now documented as independent of the Certbot inside `nginx-server`, which this example never runs.
- **Existing deployments keep the old sidecar until they are updated.** The sidecar is a separate upstream image, not part of this release's image: take the updated `docker-compose.yml` (or change the tag yourself) and run `docker compose up -d certbot-cloudflare`. The lineage in the `letsencrypt` volume is kept and reused.

### Internal

- The security report refuses a scan that left out the Python packages Alpine installs for Certbot. Without `--detection-priority comprehensive` (or after a scanner regression) Trivy omits them, and the five known HIGH findings vanished from an otherwise passing report. Every Python distribution the scan's own OS inventory says an Alpine package installed must now appear among the scanned Python packages, and the workflow's `--expect-python-from certbot` requires Certbot's to be listed, so an incomplete scan exits as a scanner failure (status 2) instead of reading as a clean image. No vulnerability counts or identifiers are involved; the summary states how many distributions were analysed.
- nginx.org's `minor` and `none` advisory ratings are reported as LOW instead of UNKNOWN (CVE-2009-4487, rated "none", was the one UNKNOWN finding of 5.1.0). Neither rating fails the policy, before or after.
- `docs/architecture.md` replaces the September 2026 Docker Scout record with the triage of the 5.1.0 findings (one demonstrated false positive, unused `cryptography` APIs, the conditional and the reachable `urllib3` paths), recorded as documented rather than accepted risk; `docs/security-scanning.md` documents the coverage check and the scanner's limitations.
- The weekly fresh-rebuild check now resolves the published image to its per-architecture digest once and pulls, scans and inspects that digest, as the daily check already did. It used to scan the `latest` tag from the local Docker daemon, and Trivy's daemon source ignores `--platform` when the daemon holds several platforms of one tag, so the comparison could silently describe the other architecture. Regression tests cover the per-architecture digests and the independent per-architecture jobs.
- The reload-watcher test accepts the uutils coreutils wording of an option error (`unexpected argument '-…' found`) alongside the GNU, BusyBox and BSD wordings. uutils is the coreutils of Ubuntu 26.04, which the `ubuntu-latest` runners moved to; the Jest job had failed there. Test-only.
- `js/package.json` and `js/package-lock.json` report `5.1.1`.

## [5.1.0] — 2026-11-18

Security and maintenance release: the nginx security upgrade, dynamically resolved upstreams for proxied Docker services, automated vulnerability monitoring, and `latest` brought back in line with the current release on both architectures.

### Security

- **Upgraded the base image from `nginx:1.31.4-alpine3.24` to `nginx:1.31.9-alpine3.24`.** 1.31.4 is affected by every nginx advisory fixed up to and including 1.31.9 — among them HTTP/2 flow-control memory corruption (CVE-2026-123007) and a second HTTP/2 use-after-free (CVE-2026-123633), the TLS 1.3 request-body infinite loop (CVE-2026-118899) and the resolver use-after-free (CVE-2026-123634) — and 1.31.9 is the first release listed as not vulnerable to any of them ([nginx security advisories](https://nginx.org/en/security_advisories.html)). Only the base tag moves: Alpine stays on 3.24 and Certbot stays pinned at `certbot=5.6.0-r0` (still published in the 3.24 community repo), so the `Identifiers:` parsing contract and the rest of the runtime stack are unchanged, and no HTTP/2, TLS, HSTS, request-body or security-header policy was touched. Verified directly from the built image — `nginx -V` reports `nginx/1.31.9` with `--with-http_v2_module`, and `nginx -t`, a live HTTP/2 handshake and `tests/integration/dynamic-upstream-dns.sh` all pass against it.
- **Automated vulnerability monitoring** — `.github/workflows/security.yml`, documented in [docs/security-scanning.md](docs/security-scanning.md). Every day it scans the published `latest` image separately for `linux/amd64` and `linux/arm64` with Trivy 0.76.2: Alpine packages, the Node dependencies, the Python packages Alpine installs for Certbot, and nginx itself against the [nginx.org advisory list](https://nginx.org/en/security_advisories.html) — Trivy reports nothing for the nginx.org-built nginx package, not even for 1.31.4. A run fails on any CRITICAL finding and on any HIGH finding with a fix this project can apply (an Alpine package fix, a newer nginx, a project npm dependency); HIGH findings that only a new Alpine build can fix are reported as warnings instead, and every finding goes to the job summary, a downloadable artifact and GitHub code scanning. Every week the Dockerfile is also rebuilt natively on amd64 and arm64 runners with `--pull --no-cache`, never published, and compared with the published image and its upstream base, including the Alpine updates available to the published image; that run fails when the rebuild still violates the policy, or when it clears a CRITICAL/HIGH finding of the published image, i.e. when a re-release is due. The jobs have read-only repository access (plus `security-events: write` for the SARIF upload), no secrets, and no pull-request trigger. Trivy is installed from its pinned GitHub release and refused unless its SHA-256 matches — both pinned archives were verified against Trivy's sigstore signatures first — instead of through `trivy-action`/`setup-trivy`, given their March 2026 compromise ([GHSA-69fq-xp46-6x23](https://github.com/advisories/GHSA-69fq-xp46-6x23)); every action is pinned to a full commit SHA.
- **Known findings without a fix at release.** Scanned for both architectures, the released image has no CRITICAL findings and five HIGH findings, all in Python packages Alpine 3.24 installs for Certbot, for which Alpine 3.24 currently publishes no fixed build — so rebuilding does not clear them: `py3-cryptography-47.0.0-r0` (CVE-2026-69247, CVE-2026-69249, GHSA-537c-gmf6-5ccf — the exposure already recorded in [docs/architecture.md](docs/architecture.md#accepted-exposure-transitive-py3-cryptography-findings)) and `py3-urllib3-2.7.0-r0` (CVE-2026-97687, CVE-2026-97689, not yet triaged). The daily scan reports them as warnings; once Alpine ships fixed packages, the weekly rebuild fails to ask for a re-release.

### Changed

- **Proxying to Docker services now uses dynamically resolved upstreams.** A site that proxied to another container with a literal `proxy_pass http://service:port` had that name resolved once, at configuration load, so a backend recreated under a new IP kept receiving connections at the old address (`502 Bad Gateway`) until nginx was reloaded or restarted. Every proxying example (`examples/custom-certs`, `examples/custom-configs`, `examples/dev`, `examples/cloudflare-custom-certs`) and the documented site configs now proxy through a named `upstream` with `zone`, `resolver 127.0.0.11 valid=1s` and `server <service>:<port> resolve`, which re-resolves the name through Docker's embedded DNS at runtime. Verified against nginx 1.31.4, including that nginx now starts while the backend does not exist yet. The validity is one second on purpose: Docker can hand a freed address to another container, and nginx keeps sending requests to the old address until the cached answer expires — measured at about one second with `valid=1s`, against about ten with the `10s` first considered. Upstream and zone names are scoped to the site as well as the backend (`<site>_<service>_upstream`), because every site file shares one `http` context and two sites proxying the same service under one name are refused as `duplicate upstream`. Existing site files with a literal `proxy_pass` are accepted exactly as before; they gain the fix only once migrated. See `docs/configuration.md` → Proxying to other Docker containers, and the new troubleshooting entry for the stale-IP symptom and its temporary reload workaround.
- **`latest` now points at this release, for both `linux/amd64` and `linux/arm64`.** Until now `latest` was the 2.0.0 image (same manifest digest as `2.0.0`), published for `linux/amd64` only, so it trailed the 3.0.0–5.0.0 releases and had no arm64 image. `5.1.0` and `latest` are published by one multi-platform build and resolve to the same manifest.

### Added

- `tests/integration/dynamic-upstream-dns.sh`, a Docker integration test (also a CI job) that builds the image and proves the re-resolution end to end: nginx starts with the backend absent, the backend is recreated on a different IP while another container takes over its old address, and traffic converges on the replacement within a bound sized for the one-second validity — and stays there — with no nginx reload or restart. It also checks that two sites proxying the same service are refused under one upstream name and accepted under site-scoped names.

### Internal

- The Dockerfile architecture assertions (`js/tests/build-startup-assertions.test.js`) find the `node-builder` and runtime stages from their `FROM` lines instead of matching the literal `nginx:1.31.9-alpine3.24` tag. The old parser fell back to the whole Dockerfile whenever that tag stopped matching, so every base-image bump broke unrelated assertions and the runtime-only checks inspected both stages; a missing stage now fails the suite with an explicit message instead. The version policy is kept as dedicated assertions — both stages use the same exactly pinned `nginx:<x.y.z>-alpine<a.b>` base, and the Dockerfile header contract states those versions — and regression tests show stage identification is unchanged for other base versions.
- Added `js/tests/security-report.test.js` and `js/tests/security-workflow.test.js`, covering the scan's failure policy and the workflow's action pinning, permissions, schedules and scanner pin.
- `js/package.json` and `js/package-lock.json` report `5.1.0`; the 5.0.0 release had left them at `4.0.0`.

## [5.0.0] — 2026-09-05

A republication of the 4.0.0 runtime under a new version, with no runtime, configuration or behaviour change: both platform images behind `5.0.0` are identical to those behind `4.0.0` (same per-platform manifest digests — `linux/amd64` `sha256:132ebbd2…`, `linux/arm64` `sha256:112a0367…`), and the bundled `js/package.json` still reports `4.0.0`.

### Internal

- `js/tests/backup-pruning.test.js` stubs the `fs.appendFileSync` call through which `letsencryptMode()` appends the renewal cron line to the container-only `/etc/crontabs/root`, as the other suites that drive the real `letsencryptMode()` already did. Test-only — `js/tests/` is excluded from the image.

## [4.0.0] — 2026-09-03

### Added

#### Optional Fail2ban support

Added optional Fail2ban integration for automated protection against common abuse patterns and brute-force attempts.

Features:

- Disabled by default (`FAIL2BAN_ENABLED=true` required).
- Automatic protection using:
  - `nginx-http-auth`
  - `nginx-botsearch`
  - `nginx-forbidden`

- Configurable:
  - `FAIL2BAN_BANTIME`
  - `FAIL2BAN_FINDTIME`
  - `FAIL2BAN_MAXRETRY`
  - `FAIL2BAN_IGNOREIP`

- Non-fatal startup behavior.
- Automatic detection of missing Docker `NET_ADMIN` capability.
- Docker log integration.
- Native Fail2ban override support through:
  - `/etc/fail2ban/jail.d`
  - `/etc/fail2ban/filter.d`

Documentation:

- Added dedicated Fail2ban guide.
- Added complete Fail2ban example.

---

#### New documentation structure

Documentation has been reorganized into dedicated guides:

- `docs/configuration.md`
- `docs/ssl-modes.md`
- `docs/letsencrypt.md`
- `docs/troubleshooting.md`
- `docs/fail2ban.md`
- `docs/architecture.md`

Additional contributor documentation:

- `CONTRIBUTING.md`

The README has been reduced significantly and now acts primarily as a project landing page.

---

### Changed

#### Let's Encrypt renewal architecture

Certificate renewals now use a webroot-based challenge flow.

Benefits:

- Port 80 remains available during renewals.
- No temporary nginx reconfiguration during renewal.
- Simpler renewal process.
- Reduced operational risk.
- Eliminated the previous renewal-time port-80 outage scenario caused by unexpected process termination.

Existing installations are migrated automatically.

No certificate reissuance is required.

No user action is required.

Certificate issuance continues to use standalone mode during initial certificate creation.

---

#### Renewal performance improvements

nginx is now reloaded only when at least one certificate was actually renewed.

Daily renewal checks that do not renew certificates no longer trigger unnecessary nginx reloads.

---

#### Certificate renewal migration

Legacy standalone renewal configurations are automatically migrated to the webroot renewal format.

Migration characteristics:

- Automatic
- Idempotent
- Non-destructive
- Backed up before modification
- No certificate regeneration

---

#### Stricter startup configuration validation

`config.json` is now validated more strictly before any certificate or nginx configuration work begins. An entry that fails these checks is a fatal startup error naming the affected site — it is never silently skipped.

New rules:

- `names` is now required for every entry, in every mode — including `http`, which previously allowed it to be omitted. **This may reject existing HTTP-mode configurations that omit `names`; add it to continue.**
- An unsupported `mode` value is now a fatal error (an omitted `mode` still defaults to `letsencrypt`).
- A wildcard name combined with `letsencrypt`/`letsencrypt-staging` is now a fatal validation error, raised before any certificate work begins — replacing the previous behavior of warning and silently skipping the site. Wildcards remain valid for `custom` and `http`.
- `mode: "custom"` now requires both `cert_file` and `privkey_file` to be set.
- `mode: "letsencrypt"`/`"letsencrypt-staging"` now requires a usable email — the entry's `email`, or the `CERTBOT_EMAIL` environment variable — validated at startup instead of failing later at certificate issuance.

This validates configuration shape only. See the next entry for the filesystem checks that were added on top of it.

---

#### Filesystem preflight for production sites

In production (`ENVIRONMENT=production`/`prod`), every config.json entry's local files are now checked *before* any certificate or nginx handler runs, closing the gap left by the previous entry: a missing required file is now a fatal startup error, never a silent skip.

New rules, enforced after schema validation and before any handler mutates certificate or nginx state:

- Every entry now requires its site config, `/home/nginx/sites/<id>.conf`, to exist. Missing it is fatal, naming the site and the expected path.
- A `custom` entry's `cert_file` and `privkey_file` must exist under `CUSTOM_CERTS_PATH` (default `/home/custom-certificates`). Missing either is fatal.
- All entries are checked before any handler runs, so one site with a missing file aborts startup before any other site's certificate/nginx state is touched.

This replaces the previous warn-and-skip behavior for a `custom` entry with a missing certificate/key file. It does not change:

- the live-symlink behavior for HTTP-mode site files (added previously);
- how a Certbot issuance/renewal failure is handled — a site whose certificate cannot be obtained is simply left unserved (see *Removed → Self-signed fallback* below); this preflight does not change that;
- development mode, which has its own preflight — see the next entry.

---

#### Development mode now requires `dev.conf` at startup

Previously, a missing `/home/nginx/sites/dev.conf` in development mode (`ENVIRONMENT=development`/`dev`) logged a message and exited **successfully** (`exit 0`), which let `entrypoint.sh` continue on to start nginx anyway — with the custom nginx config override mapping, `nginx -t` validation, Fail2ban setup, and renewal-config migration all silently skipped as a side effect of that early exit.

A missing `dev.conf` is now a **fatal startup error**, checked before the development handler does anything, exactly like production's per-entry preflight:

```
Fatal: development startup preflight failed: Development mode: required site config /home/nginx/sites/dev.conf does not exist
```

**This is a breaking change for any development setup that relied on omitting `dev.conf` and having the container start anyway.** Mount a `dev.conf` at `/home/nginx/sites/dev.conf` to continue — see [docs/ssl-modes.md → development mode](docs/ssl-modes.md#development-mode-self-signed).

With a valid `dev.conf`, development startup is unchanged: the `dev` handler still runs, followed by the same nginx override mapping, `nginx -t`, Fail2ban, and renewal-migration steps as before.

---

#### Generated nginx configuration is rebuilt on every startup

Startup now owns `/etc/nginx/conf.d/80/` and `/etc/nginx/conf.d/443/` in **both environments**: after preflight and before any mode handler runs, it clears both directories. Production then restores the default `:80` and `:443` vhosts; development restores none, because its own generated fragment declares the HTTPS `default_server`. Every handler — `letsencrypt`, `custom`, `http` and `dev` — is now purely additive, adding only what its own mode currently has configured.

Previously the only broad cleanup lived inside the Let's Encrypt handler and ran only when it had at least one entry of its own, so **restarting the same container could retain active site configuration from a previous startup**. Restarting now applies configuration changes completely:

- a site removed from `config.json` is no longer served — in any mode, including when no Let's Encrypt sites remain to trigger the old cleanup;
- setting `http_redirect: false` removes the site's existing HTTP → HTTPS redirect;
- changing a site's `mode` leaves only the new mode's configuration active, instead of linking the same site from both port directories;
- removing a site *and* deleting its file in `sites/` no longer leaves a dangling reference that failed `nginx -t` and prevented the container from starting;
- switching a container between `development` and `production`, **in either direction**, leaves only the new environment's configuration active — a container restarted into development no longer keeps serving its previous production sites and redirects, and one restarted into production gets its default vhosts back.

A restarted container now converges on the same state a freshly created one would for its current `ENVIRONMENT`. In both environments the destructive reset runs only *after* preflight has passed, so a missing required file fails without leaving a half-cleared tree. Reconciliation failure is fatal: startup aborts before any handler runs rather than continuing from a partially reset state.

Not affected: Certbot issuance/renewal behaviour, unused per-site fragments under `/etc/nginx/conf/`, and old certificate material — all inert once nothing references them.

---

#### Removing a Let's Encrypt site now deletes its certificate

`config.json` is the source of truth for the Certbot certificates this image manages. On every startup, a certificate whose name no longer matches a `letsencrypt` or `letsencrypt-staging` entry is deleted with `certbot delete`.

This already happened when *some* Let's Encrypt sites remained, but not when the configured set became empty — the handler returned before the cleanup, so removing the **last** Let's Encrypt site kept its certificate forever while removing one of two deleted it. Both transitions are now consistent, and the same rule applies when an entry's `mode` changes to `custom` or `http`.

**This is destructive.** Removing a site from `config.json` and restarting discards its certificate; re-adding the site later requests a new one, which counts against Let's Encrypt rate limits. To take a site offline without losing its certificate, keep its entry and stop routing traffic to it. See [docs/letsencrypt.md → Certificate lifecycle](docs/letsencrypt.md#certificate-lifecycle-removing-a-site-deletes-its-certificate).

A startup with no configured Let's Encrypt sites still issues nothing, generates no site configuration, and starts no renewal cron — it only reconciles certificates. Certificates supplied for `custom` sites are never touched.

---

#### Startups with no Let's Encrypt sites no longer require Certbot

A startup with zero `letsencrypt`/`letsencrypt-staging` entries now skips Certbot entirely when the local filesystem proves there is nothing to reconcile — no `/etc/letsencrypt/renewal/*.conf` and no populated certificate backup that would be restored.

The previous entry made certificate cleanup run even with zero configured entries, which meant an `http`/`custom`-only deployment invoked `certbot certificates` on every startup purely to discover it had nothing to do — and would fail to start if Certbot were unhealthy. That dependency is gone for deployments that have never used Let's Encrypt.

The cleanup policy itself is unchanged. Any sign of managed state keeps the full path: an existing renewal config (including a corrupt or partial one), a populated backup, or a directory that cannot be read. A failed deletion leaves its renewal config in place, so it is still retried on the next startup; only after a successful cleanup does a later zero-entry startup skip Certbot.

---

#### Fixed: `CERTBOT_BACKUP=false` now disables backups completely

`CERTBOT_BACKUP=false` disabled *writing* the certificate backup but still allowed an existing backup to be *restored*, because environment values are strings and the restore path used a bare truthiness test (`Boolean("false") === true`) while the write paths tested `!== 'false'`.

All the backup gates — restore, write, and the startup state check — now share one enablement predicate, so `CERTBOT_BACKUP` means the same thing everywhere:

- unset, empty, or `false` — disabled: nothing is written and nothing is restored;
- any other non-empty value — enabled, exactly as before.

Only the documented literal `false` is special-cased; no new spellings (`FALSE`, `0`, `no`, `off`) were introduced, and `CERTBOT_BACKUP_PATH` is unchanged. As a side effect, a startup with no Let's Encrypt sites and backups disabled is no longer held on the slow path by a populated backup directory it would never have restored.

---

#### Changed: backups are now validated per certificate instead of copied wholesale

Loading certificates from a backup on a fresh container is unchanged as a feature, but is no longer a bulk copy of the whole backup over `/etc/letsencrypt`. Each certificate is now considered on its own, and only for sites currently configured as `letsencrypt`/`letsencrypt-staging`: its backup copy is validated in a temporary directory first, installed by a crash-safe transaction, and checked again against live Certbot state before the operation completes.

This removes several behaviours the bulk copy had. A leftover certificate in the backup is no longer installed and then deleted again; nor is one whose site is now `http` or `custom`, nor any certificate at all when no Let's Encrypt site is configured. A backup from the wrong environment is no longer installed and then thrown away, and a damaged backup can no longer copy its damage into a previously clean container. When a backup is unusable the site simply requests a new certificate, as it would have anyway.

Startup also no longer restores anything while merely *reading* certificate state, so what is on disk is now interpreted before anything is written.

#### Added: leftover certificate files are recognised and left alone

A certificate name holding files under `live/` or `archive/` with no renewal config is now reported and otherwise untouched — no backup is installed over it, and no certificate is requested for it.

Requesting one would not work: Certbot obtains the certificate from Let's Encrypt and only then fails to store it, because those paths already occupy the name, so the certificate is spent and lost. Startup now avoids that entirely and tells you which paths are in the way; removing or renaming them returns the site to the normal path.

---

#### Added: automatic recovery of a certificate Certbot cannot read

When a still-configured certificate becomes unreadable to Certbot, startup now tries to recover it from its backup instead of only reporting the problem. This uses the existing `CERTBOT_BACKUP` opt-in — there is no new setting, and with backups disabled nothing changes.

The backup copy is checked in isolation first, in a temporary directory with nothing live touched, and is installed only when Certbot can read it there *and* it matches the site's certificate name, configured domains, environment and validity. The installed result is then checked against live Certbot state before the previous copy is discarded; if anything fails, the original is put back and the site is left exactly as it was, with issuance still suppressed. Recovery is per certificate — no other certificate is replaced — and the backup itself is only ever read.

Installation is crash-safe. The certificate is hidden from Certbot before its material is touched and made visible again by a single final step, so an interruption leaves either the original or the recovered certificate, never a mixture. A restore interrupted by a crash is resolved on the next startup before anything else inspects certificate state; one that cannot be resolved deterministically stops startup rather than risking what may be the only remaining copy.

A certificate recovered during a startup keeps its previous backup copy for that startup; the next healthy startup updates it normally.

---

#### Fixed: a certificate Certbot cannot list no longer consumes issuances

When Certbot cannot enumerate a certificate that is still configured, startup used to fall through to its ordinary "this certificate does not exist, create it" path. That does not repair anything: Certbot cannot reissue into a certificate name whose renewal config it cannot read, so it creates a second lineage called `<id>-0001` instead. That name matches no configured site, so the next startup removed it as stale — and then tried again. Each cycle spent a real certificate and threw it away, while the site stayed unavailable throughout.

Issuance is now suppressed for these sites. Their local certificate files and their protected backup copy are left untouched, the warning explains why nothing is being issued, and no self-signed fallback is written, since one was never linked for such a site anyway. The site remains unavailable until its renewal config is repaired or replaced — the same outcome as before, without the repeated certificate requests.

Suppression applies only where local renewal state proves the name is already taken. A genuinely new site with no renewal config still issues normally, healthy sites are unaffected, and any `<id>-0001` left behind by an earlier version is still cleaned up as stale.

---

#### Fixed: a damaged certificate no longer overwrites its own backup

When Certbot cannot list a certificate that `config.json` still configures, startup preserves it locally and warns rather than deleting it. The backup write then copied that suspect state over its backed-up counterpart anyway, so a single startup replaced the last known-good copy — and every restart repeated it, leaving the backup useless as a recovery source after one restart. The daily renewal job did the same, more often.

Both backup writes now skip such a certificate. Its `renewal/<id>.conf`, `live/<id>` and `archive/<id>` are protected together as one recovery unit: whatever the backup already holds is left untouched, and if the backup has no copy, none is created from the suspect state. Every other certificate — and Certbot's non-certificate state, such as account data — continues to back up exactly as before, including certificates that changed in the same run.

This preserves recovery material; it does not restore anything. Automatic recovery from a backup remains a separate decision.

---

#### Changed: certificate lineages Certbot cannot list are now reconciled

Certbot enumerates certificates from its renewal configs, so a renewal config it cannot read makes that certificate invisible to `certbot certificates` — and therefore invisible to startup reconciliation, which iterates exactly that list. Such a lineage was previously never cleaned up when its site was removed, and never mentioned when its site was kept.

Startup now finds them by comparing the `renewal/*.conf` filename stems against what Certbot actually reported. The comparison runs after discovery, so anything a backup restore added during the same startup is included. The same `config.json`-is-source-of-truth rule then applies, with one deliberate exception:

- a lineage that is **no longer** a configured `letsencrypt`/`letsencrypt-staging` site is deleted through the existing `certbot delete` path, like any other stale certificate;
- a lineage that is **still configured** is **kept** and reported with a warning naming the site and its renewal config. Deleting it would discard certificate material that may still be usable and force a new issuance against rate limits, so startup only makes the condition visible and continues with the normal flow for that site.

An omitted `mode` counts as `letsencrypt`, so those entries are protected too. Certbot can report such a deletion as failed while still removing the renewal config; startup reports that honestly as a partial cleanup instead of a clean deletion, and leaves the inert `live/`/`archive/` files alone rather than removing them by hand. The zero-site completion message no longer claims cleanup finished when unresolved state remains.

Detection is a filename set difference, not a reading of Certbot's warning text or exit status — Certbot exits `0` whether or not a renewal config was skipped. It proves only that a lineage was not enumerated, not why, which is why the logs call these lineages *undiscoverable* rather than corrupt.

---

#### Changed: explicit runtime version contract

The image now targets one explicit, tested runtime stack instead of whatever the floating `nginx:alpine` tag happened to resolve to at build time:

| Component | Pinned to |
| --- | --- |
| nginx | 1.31.4 |
| Alpine | 3.24 |
| Certbot | 5.6.0-r0 |

Both build stages use `nginx:1.31.4-alpine3.24`, and Certbot is installed as `certbot=5.6.0-r0` rather than resolved by name. Tags such as `nginx:1.31-alpine` or `nginx:alpine3.24` were not used, since they still leave the nginx patch selection floating.

The Certbot pin is load-bearing rather than cosmetic: startup parses `certbot certificates` output, so a silent Certbot upgrade is a startup risk and not merely a dependency change. If the pinned package ever stops being available, the build now fails rather than quietly installing a different version. This does not pin every transitive Alpine package, and no base-image digest is used.

---

#### Changed: runtime versioning and rebuild guarantees are now stated accurately

The Dockerfile header claimed that "both the base tag and the certbot package version are pinned explicitly, so neither can drift on a rebuild". Only the Certbot half was true. `nginx:1.31.4-alpine3.24` is a mutable tag rather than a digest, and most runtime packages are installed by name, so a rebuild can legitimately produce different package versions. The header now describes what the build actually constrains, and the rationale moved to [docs/architecture.md → Runtime Versioning and Rebuilds](docs/architecture.md#runtime-versioning-and-rebuilds).

Documented there as deliberate project decisions:

- **The base image stays on a mutable tag.** A digest would fix the starting image exactly, but would also hold it at that snapshot until someone manually updated it; this project prefers to take compatible upstream changes to the nginx/Alpine line it targets as they arrive. A digest alone would not make the build reproducible in any case — `apk upgrade --available` and the unversioned `apk add` packages resolve against the Alpine repositories at build time no matter how `FROM` is written. The guide describes base-image resolution and APK repository resolution as the two independent sources of drift, and states the tag choice as this project's trade-off rather than general advice.
- **`apk upgrade --available` stays.** It is what let the image clear the base image's eight OpenSSL findings (3.5.7 → 3.5.8) with no repository change at all — evidence for retaining that instruction specifically, not an argument about how `FROM` is written.
- **A rebuild needs the normal validation.** Because package patch versions can move without a repository change, a rebuilt image is not assumed identical to the previous one; it gets the existing Jest suite and shell syntax checks rather than a new workflow.
- **`certbot=5.6.0-r0` is a compatibility pin, not housekeeping.** The Let's Encrypt parser targets the `certbot certificates` output contract observed in Certbot 5.6, including the `Identifiers:` field. The guide records what a future Certbot upgrade has to validate first — the real binary's output and the existing certificate test suite.

Comments describing BusyBox and inotify-tools as "the pinned runtime" were corrected: neither package is version-pinned. They now say the behaviour was verified/observed/characterized against the versions the image currently ships (BusyBox 1.37.0, inotify-tools 4.23.9.0), which the runtime audit re-confirmed. The behavioural explanations themselves are unchanged.

#### Documented: accepted `py3-cryptography` security exposure

A runtime scan of the built image (Docker Scout, September 2026) reported no Critical findings and three High findings, all against `cryptography 47.0.0` — Alpine's `py3-cryptography-47.0.0-r0`, which arrives transitively with the pinned Certbot/ACME stack. Alpine v3.24 published no fixed build, so rebuilding or changing the base tag within the same Alpine branch does not clear them.

The project accepts this exposure for now rather than migrating to a different Alpine/Certbot stack solely to clear a scanner report, and [docs/architecture.md → Security Model](docs/architecture.md#accepted-exposure-transitive-py3-cryptography-findings) records the reasoning together with the conditions that should trigger a revisit.

**This is not a security fix.** No package version was upgraded, and the record deliberately does not claim the findings are false positives, inapplicable, or harmless — applicability of the vulnerable code paths to this project's Certbot usage was not established, and the scan was not corroborated with a second scanner.

---

#### Fixed: startup aborted once a certificate existed

Certbot 5.6 labels a certificate's domain list `Identifiers:`; the startup parser looked for the older `Domains:` label, so a discovered certificate came back without its domain list and startup aborted with `TypeError: Cannot read properties of undefined (reading 'filter')`.

The practical effect was that a fresh deployment started normally and every restart after that failed, because the first startup issued the certificate the next startup could not parse.

The parser now reads `Identifiers:`, matching the pinned Certbot version above. Consistent with the version contract, pre-5.6 `Domains:` output is deliberately *not* accepted — unrecognised output fails inside the certificate parser with a message naming the affected certificate, instead of resurfacing later as an unrelated error. Each certificate block is also parsed within its own bounds, so a block missing the field cannot pick up the next certificate's identifiers.

#### Default environment is now `production`

The image shipped `ENV ENVIRONMENT=development`, so a container started without an explicit `ENVIRONMENT` ran in **development** mode — contradicting the documented default, the Node fallback and the shell startup line, and failing on the missing `dev.conf` instead of serving the configured production sites. An `ENV` set in the image is never "unset", so the Node fallback could not correct it.

The image default is now `production`. Setting `development`/`dev` or `production`/`prod` explicitly is unaffected.

---

### Removed

#### Self-signed fallback for a failed Let's Encrypt certificate

An invalid Let's Encrypt certificate used to trigger a self-signed certificate plus a matching nginx fragment. Neither could ever be served: the fragment was written to `/etc/nginx/conf/<id>.conf`, which nginx loads only through the `conf.d/443` symlink such a site never receives. It also overwrote `/etc/ssl/certs/<id>_privkey.pem` — the path a successful export uses — with self-signed key material.

Nothing is generated now. The site gets no SSL configuration, is not linked, and is reported as `Certificate "<id>" is invalid — no SSL configuration written`. **Traffic behaviour is unchanged**: such a site was not served before either, and the container still starts and serves every other configured site. Self-signed certificates remain a development-mode feature.

The undocumented `FORCE_INVALID_ON_FAIL` variable is removed with it — it existed only to disable this fallback.

#### Undocumented `FORCE_VALID2STAGING` override

The undocumented `FORCE_VALID2STAGING` environment variable is removed. When set, it made startup reject a real (production) certificate held for a `letsencrypt-staging` site and reissue it against the staging CA. A production certificate is strictly better than a staging one, so it is now always kept regardless of the configured mode string. Normal staging/production reconciliation is unaffected: a staging certificate for a plain `letsencrypt` site is still reissued.

#### Unused image environment variables

`DOMAIN`, `ORGANIZATION` and `COUNTRY` were image defaults that no script, template, nginx config or JS source has ever read. Both `openssl` invocations hardcode their certificate subject, so nothing was left unparameterised.

#### Unused runtime image contents

The runtime image no longer carries content it never used:

- the bundled nginx files copied into `/etc/nginx/conf/` — `nginx.conf` globs only `conf.d/{80,443}/*.conf`, so none was ever loaded. **The directory itself is still created**, and generated per-site fragments (`include /etc/nginx/conf/<id>.conf;`) are unchanged;
- a second, never-executed copy of `entrypoint.sh`, `reload.sh`, `certbot_renew.sh` and `fail2ban.sh` under `/home/scripts/`, which also missed the explicit permissions applied to the installed copies.

The Dockerfile now copies the Node layer and the two default-vhost sources by name rather than sweeping in the whole repository, so documentation, CI metadata and untracked local files no longer reach the image.

#### Inert TLS directives on the port-80 default vhost

`ssl_certificate`, `ssl_certificate_key`, `ssl_ciphers` and the `map` feeding them were copied to the port-80 default vhost from the HTTPS one, where they are load-bearing. A plain `listen 80` server never reaches the TLS path, so they had no effect. The HTTPS default vhost is unchanged.

---

### Fixed

#### Documentation describing behaviour that no longer exists

- The README no longer advertises a renewal "port-80 restore" step; renewal uses webroot and nginx keeps port 80 throughout.
- Comments in the port-80 vhost, the HTTP-redirect template and the Dockerfile no longer say renewal uses standalone mode. Only *initial issuance* does.
- The backup-validation, restore and bootstrap modules no longer claim nothing calls them — all three are wired into Let's Encrypt startup.
- The troubleshooting guide's partial-renewal log excerpt now matches the message the renewal script actually emits.
- The security notes now state the rule that holds: self-signed certificates are generated in development mode only.

---

---

### Internal

- Added a second internal filesystem transaction, the counterpart to the one below: it installs a certificate from a backup into a name that has no local certificate at all, for a container starting with an empty Certbot directory. It refuses any name that is not completely empty, installs the certificate's material before the file that makes it visible, and has its own interrupted-transaction recovery in its own namespace, so the two transactions cannot be confused for one another. **Nothing calls it yet and no behaviour changes** — first-boot loading from a backup is still handled by the existing mechanism.
- Added an internal, standalone filesystem transaction that can replace one certificate's local state from an already-validated backup without risking a half-replaced certificate: it stages the backup inside `/etc/letsencrypt`, hides the old certificate before touching its material, and installs the replacement's renewal config last as the single commit step. A companion recovery routine resolves any transaction interrupted by a crash, deterministically and repeatably, with no journal or state file. **Nothing calls it yet and no behaviour changes** — automatic recovery from a backup is still not implemented.
- Added an internal, standalone validator that can check whether the backup for a single certificate is usable recovery material, without touching any live state: it copies just that certificate's backup into a throwaway directory, points the copy at itself, and asks Certbot to enumerate it there. It reports whether the certificate is enumerable under the expected name, covers the configured names, is unexpired, and belongs to the configured environment. **Nothing calls it yet and no behaviour changes** — automatic recovery from a backup is still not implemented, and restoring a backup remains a manual decision.
- Extracted the `certbot certificates` output parser into a pure function shared by startup discovery and the validator above, so there is still exactly one parser for the pinned Certbot 5.6 output format. No parsing behaviour changed.

- Simplified Let's Encrypt renewal implementation.
- Removed obsolete standalone-renewal migration staging infrastructure.
- Improved renewal logging and operational visibility.
- Normalized project-owned startup logs around consistent `[component]` prefixes (`[entrypoint]`, `[letsencrypt]`, `[fail2ban]`, `[http]`, `[dev]`, `[custom]`) with `WARNING:`/`ERROR:`/`Fatal:` severity labels; replaced the legacy `#####` "Certificates Status" banner with a concise certificate status summary. No runtime behavior changed.
- Centralized project-owned Node logging in a shared `js/logger.js` factory, and quietened empty-state handler logs (removed `[http] No HTTP certificates found in config.json` and the unreachable "No certificates found" lines). No runtime behavior changed.
- Unified the log timestamp format across the whole stack: every project-owned line — shell and Node — now uses `YYYY-MM-DD HH:mm:ss [component] message`. The Node logger's previous ISO-8601 timestamp was replaced with the same local-time format the shell `date '+%Y-%m-%d %H:%M:%S'` helper already emits, so `docker logs` is visually consistent. Presentation only.
- Expanded automated test coverage.
- Improved documentation cross-linking and validation.

## [2.0.0] — 2026-06-08

Major stability, security, reliability, and observability overhaul. No breaking changes to the public config format or supported modes.

### Startup stability

- Fixed nginx server block and SSL config generation for all four modes (`http`, `letsencrypt`, `letsencrypt-staging`, `custom`)
- Added fail-fast `nginx -t` validation before nginx starts — invalid config now aborts with a clear error instead of starting a broken container
- Added startup-time `config.json` validation with per-entry error messages before any mode handler runs
- Fixed configuration copy step so `config.json` is always present for Node scripts at startup

### Security hardening

- Migrated all shell-out calls in Node scripts from `exec` (shell string interpolation) to `execFile` (argument arrays), eliminating command injection risk via domain names, certificate paths, or environment variables
- Added input validation for all `config.json` fields (`names`, `mode`, `email`, `cert_file`, `privkey_file`) with clear rejection messages
- Replaced `echo "..."  > file` shell patterns with `fs.writeFileSync` / `fs.appendFileSync` in Node scripts, eliminating shell injection via file content
- Validated `CERTBOT_RENEW_CRONJOB` against a cron expression parser before use; falls back to the safe default on invalid input

### Nginx configuration validation

- `nginx -t` is run after config generation and before nginx starts
- Startup aborts with a clear, actionable error message if validation fails
- Healthcheck independently re-validates config on every check interval

### Container lifecycle & healthcheck

- Added a Docker `HEALTHCHECK` that checks both nginx process liveness (via pidfile) and config validity (`nginx -t`) — no HTTP dependency, works in all modes
- Graceful shutdown handling: `SIGTERM` is passed through cleanly; `SIGKILL` behavior during renewal is documented

### Certbot renewal reliability

- Implemented atomic renewal lock using `mkdir` (POSIX-guaranteed atomic) with a PID file so stale locks from hard kills are detected and cleared on the next run
- Port-80 nginx config is backed up before the ACME challenge and restored via a bash `EXIT` trap on every exit path (success, certbot failure, script error, `SIGTERM`, `SIGINT`)
- Renewal skips cleanly and logs "already in progress" if a concurrent run is detected
- Certbot's per-certificate renewal report is now surfaced in logs instead of being silently discarded

### Observability & logging

- Added timestamped `log()` helpers to `entrypoint.sh` and `reload.sh` (format: `YYYY-MM-DD HH:MM:SS [scriptname] message`), matching the existing `certbot_renew.sh` convention
- Fixed "Realoading"/"realoaded" typos in `reload.sh`
- `reload.sh` now logs success vs. failure after `nginx -s reload` rather than blindly reporting success
- Replaced cryptic `ERROR 1.1`–`1.5` codes in `utils.js` with messages naming the certificate ID and the specific missing field
- Fixed severity mismatch in `index.js`: certificate creation/deletion failures now use `console.error` (stderr) instead of `console.log` (stdout)
- `certbot_renew.js` now logs ISO-8601-timestamped boundaries (`[certbot_renew.js] Starting/finished certificate renewal`) since this path bypasses Docker's log pipeline
- Replaced ALL-CAPS messaging in `manage_certs.js` with calm, explanatory text
- Documented log-rotation rationale in Dockerfile: in-container rotation of `certbot_renew.log` is unsafe (race with cron's open file descriptor); host-level rotation via a mounted volume is recommended if long-term retention is needed

### Docker build & startup performance

- Added a dedicated `node-builder` stage (multi-stage build) so `npm` is absent from the runtime image
- `npm ci --omit=dev` runs in the builder stage; only production `node_modules` are copied to the runtime image
- Package files are copied before source files so the dependency layer is cached independently of application changes
- Removed unused runtime packages (`git`, `ip6tables`, `rsync`) — image size reduced by ~40MB

### Test coverage

- Added Jest test suite (209 tests across 17 suites) covering: config generation, environment validation, nginx validation, certbot renewal locking and restore paths, healthcheck, logging improvements, build-time assertions
- Tests run without Docker or internet access

---

## [1.2.0]

- Separated nginx configs; updated examples.

Breaking change: custom nginx configuration files are now split into three separate files: `http-common.conf`, `proxy.conf`, and `nginx.conf`.

## [1.1.7]

- Updated examples and npm package warning
- Updated docs and default values
- Updated README

## [1.1.5]

- Small corrections
- Prevent error without generated certificates
- Prevent not-cert-generated error

## [1.1.4]

- Updated default SSL/HTTPS server block; Dockerfile warnings

## [1.1.3]

- Created backup dir

## [1.1.2]

- Initial release
