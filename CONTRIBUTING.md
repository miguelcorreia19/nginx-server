# Contributing

Thanks for contributing to `nginx-server`. This guide covers local development, building the image, and running the test suite. For user-facing documentation, see the [README](README.md) and the guides under [`docs/`](docs/).

## Repository setup

Clone the repository and work from its root. The Node.js startup layer (which generates nginx config at container start) and its Jest test suite live in [`js/`](js/); the shell entrypoint and helper scripts (`entrypoint.sh`, `reload.sh`, `certbot_renew.sh`, `fail2ban.sh`) live at the repository root.

## Architecture

Before making non-trivial changes, read the **[architecture guide](docs/architecture.md)** — it covers the process model, startup flow, configuration generation, the runtime versioning policy, the security model, and the certbot, healthcheck, and Fail2ban internals.

## Running locally (dev mode)

```yaml
# docker-compose.yml
services:
  nginx-server:
    image: miguelcorreia19/nginx-server:latest
    ports:
      - "80:80"
      - "443:443"
    volumes:
      - ./nginx/sites/:/home/nginx/sites
    environment:
      - ENVIRONMENT=development
```

Create `nginx/sites/dev.conf`:

```nginx
server {
  include /etc/nginx/conf/dev.conf;
  server_name localhost;

  location / {
    return 200 "hello from dev\n";
  }
}
```

```bash
docker compose up
# Access at https://localhost (self-signed cert warning is expected)
```

## Building from source

```bash
docker build -t nginx-server .
```

## Testing

The test suite runs inside the `js/` directory using Jest. It does not require Docker or an internet connection.

```bash
cd js
npm install
npm test
```

Shell script syntax checks:

```bash
bash -n entrypoint.sh
bash -n reload.sh
bash -n certbot_renew.sh
bash -n fail2ban.sh
bash -n generate-release-notes.sh
bash -n tests/integration/dynamic-upstream-dns.sh
bash -n tests/integration/letsencrypt-account-restore.sh
```

Docker integration test — needs Docker and `curl`. It builds the image, then proves on a real Docker network that a proxied backend recreated under a new IP is reached again through DNS re-resolution alone, with no nginx reload or restart:

```bash
tests/integration/dynamic-upstream-dns.sh
# against an image you already built:
NGINX_SERVER_IMAGE=nginx-server tests/integration/dynamic-upstream-dns.sh
```

Let's Encrypt integration test — needs Docker only. It runs a local ACME test server (Pebble) on an internal Docker network, so it never contacts Let's Encrypt. It issues certificates, replaces the container on the same backup volume, and proves that the replacement restores both the certificates and their ACME accounts and renews them through `certbot_renew.sh`, with one account and with two. With two accounts it also proves that a new certificate is requested only with the account `config.json` names, and that a replaced certificate keeps its own. It also covers a backup that lacks its account, and checks account selection offline against the image's own Certbot. It takes about five minutes, because Certbot only renews a certificate that is actually due:

```bash
tests/integration/letsencrypt-account-restore.sh
# against an image you already built; ORIGINAL_IMAGE writes the first backup (e.g. an older release):
NGINX_SERVER_IMAGE=nginx-server ORIGINAL_IMAGE=miguelcorreia19/nginx-server:5.1.4 tests/integration/letsencrypt-account-restore.sh
# emulated platforms are slower; give the certificates a longer lifetime:
PLATFORM=linux/amd64 CERT_VALIDITY=300 tests/integration/letsencrypt-account-restore.sh
```

The Jest suite, these syntax checks and both Docker integration tests all run automatically in CI (`.github/workflows/test.yml`) on every push and pull request to `main`; running them locally first catches failures before CI does. The Docker tests are separate CI jobs, so the fast checks stay fast.

The test suite covers:
- Config generation for all four SSL modes
- Environment variable validation
- Nginx config validation behavior
- Certbot renewal locking, restore, and failure paths
- ACME account backup and restoration: referenced accounts only, Certbot's modes, no symbolic links followed, incomplete or corrupt backups refused, interrupted restores discarded
- ACME account selection for new certificates: the server Certbot will use, one account used automatically, several never guessed between, a configured `account` used or the request refused, replaced certificates keeping their account
- Healthcheck behavior
- Fail2ban config generation, gating, and tuning validation
- Logging format and severity correctness
- The reload watcher's event mask, `.conf` filtering, and duplicate-event coalescing
- Build-time and startup-time assertions
- Every proxying example using a dynamically resolved upstream with a site-scoped name and a one-second validity, and no global `resolver` in the base nginx files

Please run both the Jest suite and the shell syntax checks before opening a pull request.

## Security scanning

`.github/workflows/security.yml` scans the published image daily and rebuilds the Dockerfile weekly without publishing it; it does not run on pushes or pull requests. Its failure policy, how to run it by hand and how to act on a failure are in [docs/security-scanning.md](docs/security-scanning.md). When touching the workflow, keep third-party actions pinned to full commit SHAs and follow that guide's procedure for changing the Trivy version — `js/tests/security-workflow.test.js` checks both.

## Docker Hub description

`.github/workflows/dockerhub-description.yml` publishes `README.md` as the description of the [`miguelcorreia19/nginx-server`](https://hub.docker.com/r/miguelcorreia19/nginx-server) Docker Hub repository. It runs when a release tag (`X.Y.Z`) is pushed, when `README.md` changes on `main`, and by hand (Actions → **Docker Hub description** → **Run workflow**). Whatever starts it, it publishes `main`'s README: [`.github/scripts/dockerhub-readme.js`](.github/scripts/dockerhub-readme.js) first rewrites every relative link to `https://github.com/miguelcorreia19/nginx-server/tree/main/…` (images to `…/raw/main/…`) and fails if the result is over Docker Hub's 25,000-byte limit. The short description on Docker Hub is not changed. `js/tests/dockerhub-description.test.js` covers the conversion and the workflow's triggers and permissions.

It needs one repository secret, `DOCKERHUB_TOKEN`: a Docker Hub Personal Access Token of `miguelcorreia19` with **Read, Write & Delete** scope, which Docker Hub requires for editing a repository description (Docker Hub → Account settings → Personal access tokens; then GitHub → Settings → Secrets and variables → Actions → New repository secret). The job uses no other secret, has a read-only `GITHUB_TOKEN`, and runs only in this repository, not in forks. Until the secret exists, its runs fail at the update step without changing anything.
