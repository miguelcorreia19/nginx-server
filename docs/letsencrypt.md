# Let's Encrypt

Operational guide for the `letsencrypt` and `letsencrypt-staging` SSL modes — issuance prerequisites, the staging workflow, automatic renewal, rate limits, and certificate backup.

For how these modes fit among the others, see the [SSL modes guide](ssl-modes.md). For the underlying fields, see the [configuration reference](configuration.md). For a complete runnable setup, see [`examples/letsencrypt/`](../examples/letsencrypt/).

## Overview

Set `"mode": "letsencrypt"` (production) or `"mode": "letsencrypt-staging"` on a domain in `config.json` to have the image obtain and automatically renew a certificate from Let's Encrypt:

```json
{
  "main": {
    "names": ["example.com", "www.example.com"],
    "mode": "letsencrypt",
    "email": "admin@example.com"
  }
}
```

## Prerequisites

- The domain(s) in `names` must resolve **publicly** to the host running the container.
- **Port 80 must be reachable from the internet** at issuance and at renewal time — Let's Encrypt's http-01 ACME challenge uses it.
- A valid contact email — from the entry's `email` field, falling back to the `CERTBOT_EMAIL` environment variable. This is validated at startup: neither source being available is a fatal configuration error, raised before any certificate work begins.

## Staging workflow

Before going live, use `letsencrypt-staging` to validate DNS, port-80 reachability, and your config without consuming production rate-limit quota:

1. Set `"mode": "letsencrypt-staging"` and start the container.
2. Confirm the certificate is issued and nginx starts cleanly (the browser will warn that the staging certificate is untrusted — that is expected).
3. Switch the entry to `"mode": "letsencrypt"` and restart to obtain a trusted production certificate.

## Renewal

Certificate renewal runs automatically via a cron job set up at container startup. The default schedule is `0 5 * * *` (05:00 daily) and can be changed with the `CERTBOT_RENEW_CRONJOB` environment variable.

Renewal uses the **webroot** authenticator: **nginx keeps port 80 the whole time**, and certbot writes the http-01 challenge into the shared webroot (`/var/www/certbot`) that nginx already serves at `/.well-known/acme-challenge/`. There is no longer any port-80 disable/restore step.

### What happens during a renewal run

1. If a renewal is already in progress, the new run logs "already in progress" and exits cleanly — only one renewal runs at a time (a `mkdir` lock with stale-lock recovery).
2. Each renewal config is ensured to be webroot (migrated in place if still legacy standalone; see below).
3. `certbot renew --webroot -w /var/www/certbot` runs non-interactively (it only re-issues certificates close to expiry). The explicit `--webroot` forces the webroot authenticator for the run, so port 80 is never released.
4. Every certificate Certbot can enumerate is exported to the `/etc/ssl/certs/<name>_*.pem` copies nginx actually serves, and the Let's Encrypt state is backed up when [`CERTBOT_BACKUP`](#certificate-backup) is enabled.
5. nginx is reloaded **only if at least one certificate was actually renewed *and* the export in step 4 completed successfully**. The renewal is detected via certbot's `--deploy-hook`, which runs only on a real renewal, so a "not yet due" run renews nothing and **skips the reload** (no needless work or log noise); a run whose export failed skips it too, because nothing new reached the paths nginx reads. A *backup* failure does **not** skip the reload — the certificates are already in place by then — but it does still fail the run. **Port 80 is never taken offline either way.**

### Renewal logs

Renewal output is written to `/var/log/certbot/certbot_renew.log` inside the container (this is a cron-driven file log and bypasses Docker's stdout/stderr pipeline):

```bash
docker exec <container> cat /var/log/certbot/certbot_renew.log
```

A successful renewal run looks like:

```
2026-06-08 05:00:01 [certbot_renew] certbot renew started
2026-06-08 05:00:01 [certbot_renew.js] Starting certificate renewal
... certbot renewal output per certificate (via webroot) ...
2026-06-08 05:00:03 [certbot_renew.js] certbot renew finished
2026-06-08 05:00:03 [certbot_renew] Certificates renewed; reloading nginx
2026-06-08 05:00:03 [certbot_renew] nginx reloaded after renewal
2026-06-08 05:00:03 [certbot_renew] certbot renew succeeded
```

Both layers use the same `YYYY-MM-DD HH:mm:ss` timestamp; the `[component]` tag tells them apart — the shell wrapper logs as `[certbot_renew]`, the Node step as `[certbot_renew.js]` (see [Troubleshooting → Logs](troubleshooting.md#logs)).

Most daily runs renew nothing (certificates are renewed only near expiry); those runs log `No certificates renewed; nginx reload skipped` instead and do not reload nginx.

### Partial renewals

`certbot renew` renews every certificate that is due and exits non-zero if **any** of them failed. One site that cannot renew — a DNS record no longer pointing at this host, a domain removed from the certificate, an unreadable renewal config — therefore fails the whole command, even when every other certificate renewed perfectly.

**The successful renewals are still applied.** The run exports the certificates Certbot can enumerate, reloads nginx so the renewed ones go into service, and *then* reports the run as failed — exit `1`, the same status a wholly failed run has always used. Monitoring still sees an unhealthy renewal, and the sites that did renew are not left serving expiring certificates until some later run happens to succeed outright.

A partial run is logged like this:

```
2026-06-08 05:00:03 [certbot_renew.js] WARNING: certbot renew failed, but its deploy hook recorded at least one successful renewal: ...
2026-06-08 05:00:03 [certbot_renew.js]   continuing with export and post-processing so the certificates that did renew are applied; this run will still be reported as failed
... export of the certificates Certbot could enumerate ...
2026-06-08 05:00:03 [certbot_renew.js] ERROR: Partial renewal: the certificates that did renew were exported successfully, but certbot renew failed for at least one other certificate — reporting this run as failed
2026-06-08 05:00:03 [certbot_renew] ERROR: certbot renewal script failed (exit 1)
2026-06-08 05:00:03 [certbot_renew] Certificates renewed; reloading nginx
2026-06-08 05:00:03 [certbot_renew] nginx reloaded after renewal
2026-06-08 05:00:03 [certbot_renew] WARNING: the renewed certificates have been applied, but the run failed after exporting them — this run is still reported as failed (see the error above)
```

Two cases are deliberately **not** treated as partial success:

- **Nothing renewed at all.** A failing `certbot renew` whose deploy hook never ran is a total failure: it stops immediately, exports nothing, and does not reload.
- **The export then failed.** nginx is not reloaded, because the renewed material never reached the paths it serves — a reload would apply nothing. The previous certificates keep being served, and the run reports the failure. The log says `certificates were renewed but post-renewal processing did not complete; nginx reload skipped`.

### A failed backup does not hold back a renewed certificate

Reload eligibility ends at the **export**. Once every `/etc/ssl/certs/<name>_*.pem` file is written, nginx has the renewed material it needs, and the [backup](#certificate-backup) that runs afterwards is recovery material for a later run rather than part of what makes the exported files correct.

So a renewal whose backup fails **still reloads nginx** and still **exits non-zero**. The renewed certificates go into service; the backup failure is reported as an error and fails the run, so it is not silently lost. This holds for a fully successful `certbot renew` and for a [partial renewal](#partial-renewals) alike.

An **export** failure is the opposite case and is unchanged: no reload, non-zero exit, previous certificates still served.

The lineage that failed to renew is left exactly as it was: it is never deleted, never automatically reissued, and its [backup copy is preserved](#certificate-backup) rather than overwritten.

### Hard kill during renewal

Because port 80 is never disabled, a `SIGKILL` (rather than a graceful `SIGTERM`) during an active renewal can at most leave a stale lock directory behind — the next scheduled run detects the dead PID and clears it. **The old failure mode, where a hard kill could leave port 80 disabled for up to 24 hours, no longer exists.**

## ACME challenge handling (webroot)

> **Renewals use webroot; nginx keeps port 80 throughout.** Issuance still uses standalone (see [Issuance](#issuance-still-uses-standalone) below).

The image ships a dedicated **ACME webroot** at `/var/www/certbot`, and every project-controlled port-80 server block serves the ACME http-01 challenge path from it:

```nginx
location ^~ /.well-known/acme-challenge/ {
  root /var/www/certbot;
}
```

This `location` is present in both project-controlled port-80 paths:

- the generated **HTTP→HTTPS redirect blocks** (so a `letsencrypt` domain with `http_redirect=true` serves the challenge instead of redirecting it), and
- the **default port-80 vhost** (so a `letsencrypt` domain with `http_redirect=false`, which has no dedicated port-80 block, is still served).

Because the challenge `location` is matched ahead of the catch-all redirect, **normal requests are unaffected** — they still receive the usual `301`/`444`, and challenge requests are served directly over HTTP and never redirected to HTTPS. The webroot keeps working during renewal because nginx never gives up port 80.

### Renewal-config migration (automatic)

Existing certificates issued before this change have a renewal config recording `authenticator = standalone`. They are migrated to webroot **automatically** — no reissue, no user action:

```ini
[renewalparams]
authenticator = webroot
webroot_path = /var/www/certbot
```

- The migration runs **in place** at container startup, and again defensively at the start of each renewal, so a cron renewal can never run before configs are webroot. It rewrites each standalone config atomically (temp file + rename — never a torn config) and preserves every other setting (account, server, key type, certificate/archive paths).
- A **backup** of each original is written to `/etc/letsencrypt/renewal-backup/<name>.conf` before rewriting (deterministic; restore with `cp`).
- A **schema marker** at `/etc/letsencrypt/.nginx-server-renewal-schema` records the schema version (`webroot-renewal-v1`) — it describes only the renewal-config schema, not the image version.
- It is **idempotent** (already-webroot configs are left untouched) and **non-fatal**: a migration problem logs a clear error, preserves the original config, and never blocks startup or renewal.

Migration is also belt-and-suspenders, not a hard prerequisite: the renewal command passes `--webroot -w /var/www/certbot` explicitly, which forces the webroot authenticator for the run regardless of the stored config. So even a config that failed to migrate renews via webroot — **port 80 is never disabled**.

### Issuance (still uses standalone)

**Issuance is intentionally unchanged.** New certificates are obtained with `certbot certonly --standalone`, which runs during container startup **before nginx is listening** — port 80 is free, so standalone is the simplest reliable option and webroot is not yet servable. Immediately after issuance (still at startup), the new certificate's standalone renewal config is migrated to webroot, so it will **renew via webroot** like every other certificate. No reissue is ever required to move an existing certificate onto webroot renewal.

## Certificate lifecycle (removing a site deletes its certificate)

`config.json` is the source of truth for the certificates this image manages. On every startup, any Certbot certificate whose name no longer matches a `letsencrypt` or `letsencrypt-staging` entry is **deleted** with `certbot delete`.

This applies whenever an entry stops being a managed Let's Encrypt site:

- the entry is removed from `config.json`;
- the entry's `mode` changes to `custom` or `http`;
- **including when it was the last Let's Encrypt site** — removing all of them deletes all of their certificates.

> ⚠️ **This is destructive and immediate.** Deleting a site from `config.json` and restarting discards its certificate — and its [backup copy](#certificate-backup) along with it, so re-adding the site later means requesting a brand-new certificate, which counts against [rate limits](#rate-limits). Enabling backup does **not** hold a certificate for a site you have removed. If you want to keep a certificate while taking a site offline, keep its `config.json` entry and stop routing traffic to it instead.

Only certificates Certbot issued under this image's management are affected. Certificates you supply yourself for `custom` sites live under `CUSTOM_CERTS_PATH` and are never touched.

### Lineages Certbot cannot list

Certbot enumerates certificates from its renewal configs in `/etc/letsencrypt/renewal/`. If one of those configs becomes unreadable — a damaged file, a partial restore, a hand-edit — Certbot skips it, and the certificate stops appearing in `certbot certificates` at all. Startup detects these by comparing the renewal filenames against what Certbot actually reported.

The same source-of-truth rule then applies, with one deliberate exception:

- **No longer a managed Let's Encrypt site** — deleted, exactly like any other stale lineage. This is the case the reconciliation above would otherwise miss forever, because the certificate is invisible to it.
- **Still configured as `letsencrypt` or `letsencrypt-staging`** — **kept**, and reported with a warning naming the site and its renewal config. It is not deleted, because the certificate files may still be perfectly usable and discarding them would force a new issuance against [rate limits](#rate-limits).

  Automatic issuance for that site is also **suppressed**. Certbot cannot reissue into a certificate name whose renewal config it cannot read: instead of repairing it, it would create a second lineage called `<id>-0001`, which matches no configured site and would be cleaned up as stale on the next startup — spending a certificate to produce something that is immediately discarded. Its existing backup copy is preserved throughout.

  With [`CERTBOT_BACKUP`](#certificate-backup) enabled, startup then tries to **recover that certificate from its backup**. The backup copy is checked in isolation first — in a temporary directory, with nothing live touched — and is only installed when Certbot can read it there *and* it matches the site's certificate name, its configured domains, its environment (production or staging), and is not expired. The installed result is checked again against the live Certbot state before the previous copy is discarded; if anything fails, the original is put back and the site is left exactly as it was.

  Recovery is per certificate: no other certificate is replaced, and the backup itself is only ever read. If it succeeds the site is served normally in that same startup. If no usable backup exists — or `CERTBOT_BACKUP` is disabled — the site simply stays unavailable, with issuance still suppressed, until its renewal config is repaired or replaced.

For an unreadable config, Certbot may report the deletion as failed while still removing the renewal config itself; any leftover files under `live/` and `archive/` are inert once that config is gone, and startup says so rather than reporting a clean deletion. See [troubleshooting](troubleshooting.md#a-certificate-is-not-listed-by-certbot).

## Rate limits

Let's Encrypt imposes certificate-issuance rate limits. To avoid hitting them while iterating on your configuration, use `letsencrypt-staging` mode first to verify your setup, then switch to `letsencrypt`.

## Certificate backup

Enable `CERTBOT_BACKUP=true` to persist Let's Encrypt state to `CERTBOT_BACKUP_PATH` (default `/home/letsencrypt`) — mount that path as a named volume. A replacement container with an empty `/etc/letsencrypt` then loads its certificates — and the ACME account they renew with — from that backup instead of requesting new ones, which keeps you within Let's Encrypt's rate limits across container replacements and lets those certificates keep renewing.

### What is backed up

The backup is a copy of Certbot's state under `/etc/letsencrypt`, written at startup and after every renewal run:

| Path in the backup | Contents | Sensitive |
|---|---|---|
| `renewal/<id>.conf` | how each certificate renews, including the ACME `server` and the `account` it renews with | no |
| `archive/<id>/`, `live/<id>/` | the certificates **and their private keys** | **yes** |
| `accounts/<server>/<account-id>/` | your ACME accounts: `private_key.json` (the **account key**), `regr.json`, `meta.json` | **yes** |
| `renewal-hooks/`, `renewal-backup/` | Certbot's hook directories, and the renewal configs saved before their [webroot migration](#acme-challenge-handling-webroot) | no |

Treat the backup volume like the private keys it holds: keep it off shared or world-readable storage, and encrypt any off-host copy of it. Inside the image, `accounts/`, `archive/` and `live/` are mode `0700` and account keys `0400`, owned by root, in `/etc/letsencrypt` and in the backup alike.

### What a replacement container restores

1. **Certificates**, one at a time and validated first, as described below.
2. **The ACME accounts those certificates renew with.** Certbot renews a certificate only with the account named in its renewal config (`account = …`); without it, renewal fails with *Account at /etc/letsencrypt/accounts/… does not exist*, however valid the certificate. On every start, each configured certificate that is installed gets that account back from the backup if it is missing. An account already present is never overwritten. The backup copy is only used if it is complete: all three files, valid content, no symbolic links. It is installed in one step with the modes above, so a failure leaves no partial account behind.

Accounts that no installed certificate uses are **not** restored, so an account you stopped using does not come back. A certificate that has to be requested anew — no usable backup, or a new site — is requested with an account chosen as described in [Several ACME accounts for one server](#several-acme-accounts-for-one-server). If the server has no account yet, Certbot registers one, exactly as on a first start.

Nothing registers a replacement account or accepts terms of service in place of a missing one. If a certificate's account cannot be restored, the certificate is still installed and served. Startup logs an error naming the account and adds `renewal: will fail` to that certificate's status line. See [troubleshooting](troubleshooting.md#renewal-fails-because-the-acme-account-is-missing).

### Checking that renewal will work

After replacing a container, check its startup log:

```bash
docker logs <container> 2>&1 | grep -E "ACME account|renewal: will fail|Automatic renewal will fail"
```

`ACME account <id> (<server>) restored from the Certbot backup — used by: <sites>` means the account was brought back. No matching line at all means every account was already in place. Any `ERROR` or `will fail` line names the account and what is wrong with it.

To confirm that Certbot can use a certificate's account and that the CA still knows it (a read-only request):

```bash
docker exec <container> sed -n 's/^account = //p' /etc/letsencrypt/renewal/<site>.conf
docker exec <container> certbot show_account --account <account-id>      # add --staging for letsencrypt-staging sites
```

`certbot renew --dry-run` does **not** check this. A dry run switches to Let's Encrypt's staging environment and registers a separate staging account if there is none, so it never uses the production account your certificates renew with. The definitive check is the next renewal that falls due: `docker exec <container> cat /var/log/certbot/certbot_renew.log`.

### Upgrading from 4.0.0–5.1.4

Containers replaced under 4.0.0 to 5.1.4 restored their certificates but not their ACME account, so every renewal there failed. The backup itself still holds the account, because the backup has always included `accounts/`. Upgrading means starting a new container on the same backup volume, which restores the account automatically. You no longer need to copy `accounts/` by hand.

If such a container had already issued a new certificate (a new site, or a domain change), it registered a second account for it. Both accounts are restored, because each renews its own certificates. Nothing needs to be consolidated or deleted: see [Several ACME accounts for one server](#several-acme-accounts-for-one-server).

A certificate that expired while renewals were failing is not installed from the backup; it is requested again as on a first start.

A backup that genuinely lacks the account — for example because someone removed `accounts/` from it — cannot be repaired from the certificate: the account key exists nowhere else. The certificate keeps being served until it expires. See [troubleshooting](troubleshooting.md#renewal-fails-because-the-acme-account-is-missing) for how to move it to a new account.

### Several ACME accounts for one server

An installation can hold more than one ACME account for the same server. The usual cause is a container replaced under 4.0.0–5.1.4: it had no account, so when it issued a certificate it registered a second one, and the backup has held both ever since. Since 5.1.5 a replacement restores every account an installed certificate renews with, so both come back, and startup says so (`2 ACME accounts are now installed for <server>`). This is valid state, and nothing needs to be consolidated, deleted or reissued.

**Renewal is not affected.** Each certificate renews with the account recorded in its own renewal config (`/etc/letsencrypt/renewal/<site>.conf`, `account = …`). No setting described here changes a renewal config, and none is passed to `certbot renew`.

**Requesting a certificate** — for a new site, or for a site whose certificate is restored from no backup — takes an account as follows. The server is the one the request actually goes to: Let's Encrypt production for `letsencrypt`, staging for `letsencrypt-staging`.

| Accounts for that server | `"account"` in the site's entry | The certificate is requested with |
|---|---|---|
| none | — | no account: Certbot registers one, as on a first start |
| exactly one | — | that account |
| two or more | — | nothing: **no request is made** (see below) |
| any | an account ID of that server | that account |
| any | anything else | nothing: **no request is made**, and no other account is used in its place |

An account of a different server is never used: a production account is never used for a staging site, nor the other way round. When several accounts exist, no choice is made by order, age or name.

When a site's certificate is **replaced** — its domains changed, or it expired — the replacement keeps the account the current certificate renews with, whatever `"account"` says, as long as that account still exists for the same server. The decision is taken before the current certificate is deleted. If no account may be used, the current certificate is kept and stays served, and the site is reported as not replaced.

A request that is not made is reported, and the rest of startup carries on. Other sites are served, and renewals stay scheduled:

```text
ERROR: Certificate new: 2 ACME accounts exist for https://acme-v02.api.letsencrypt.org/directory (<id-1>, <id-2>) and config.json does not say which one to use, so no certificate was requested. Set "account" on this entry to one of them.
- new: not requested — no ACME account could be chosen (see above)
```

#### Choosing the account for new certificates

Set `"account"` on the site's entry in `config.json` to the ID of the account its certificates should be requested with:

```json
"shop": {
  "names": ["shop.example.com"],
  "mode": "letsencrypt",
  "email": "admin@example.com",
  "account": "384619dec544b70532cdf52d7dd7bc81"
}
```

The ID is the name of the account's directory, 32 lowercase hexadecimal characters. Find it by listing the accounts of the server. Only directory names are read; no account file is opened:

```bash
docker exec <container> ls /etc/letsencrypt/accounts/acme-v02.api.letsencrypt.org/directory/           # production
docker exec <container> ls /etc/letsencrypt/accounts/acme-staging-v02.api.letsencrypt.org/directory/   # staging
docker exec <container> grep -H '^account' /etc/letsencrypt/renewal/*.conf                             # which certificate uses which
```

A good choice is the account most of your certificates already renew with. The setting:

- applies to that entry only, and only when a certificate is requested for it. It is ignored for renewal, and it never reissues an existing certificate: changing it later changes nothing until the site next needs a new certificate;
- is checked at startup. A value that is not a well-formed account ID stops the container, like any other invalid `config.json` entry. A well-formed ID that does not exist for the site's server stops only that request, with a message naming the server and the IDs it does have;
- persists across container replacement like the rest of `config.json`. The accounts themselves come back from the backup.

Leave `"account"` out when the server has at most one account: the account is then chosen without it.

The documented modes use Let's Encrypt's production and staging servers. Certbot also honours a `server` set in its own `cli.ini`. That is not a documented configuration of this image, but where it is used, requests follow it: the accounts of that server are the ones considered. Certbot then also ignores the `account` recorded in each renewal config when renewing, so several accounts for such a server cannot renew non-interactively. That is Certbot behaviour this image does not work around.

### How certificates are restored, and how the backup is kept current

Restoring is per certificate and validated first. For each site configured as `letsencrypt`/`letsencrypt-staging`, its backup copy is checked in a temporary directory — nothing live is touched — and installed only if Certbot can read it there *and* it matches that site's certificate name, its configured domains, its environment (production or staging), and is unexpired. The installed result is checked again before the operation completes. Specifically:

- only certificates for currently configured Let's Encrypt sites are considered — a leftover certificate in the backup is never installed, and neither is one whose site is now `http` or `custom`;
- a missing, unreadable or mismatched backup is never installed: the site simply requests a new certificate as it normally would;
- a site whose certificate exists locally but which Certbot cannot read is repaired from its backup where possible, and otherwise [preserved and reported](#lineages-certbot-cannot-list) rather than reissued;
- a certificate name holding leftover files with no renewal config is [preserved and reported](troubleshooting.md#a-site-has-leftover-certificate-files-but-no-renewal-config); nothing is installed over it and no certificate is requested for it.

Note that the backup is written from whatever certificates remain *after* [lifecycle reconciliation](#certificate-lifecycle-removing-a-site-deletes-its-certificate). A certificate whose site you removed is deleted first, so it will not be carried into the next backup — and the copy the backup already held for it is removed at the same time, including its private key. Removing a site is therefore complete: nothing of that certificate is kept anywhere this image manages, and re-adding the site later requests a new certificate rather than quietly reinstating the one you deleted. Only the removed certificate is affected; every other lineage, and shared state such as your ACME account, is left untouched.

Startup also reconciles the backup itself against `config.json`, so a backup written by an earlier version of this image — which kept removed certificates indefinitely — is brought in line on the first start after upgrading. Any managed certificate in the backup that `config.json` no longer configures as `letsencrypt`/`letsencrypt-staging` is removed, whether or not it still exists under `/etc/letsencrypt`. This reads the backup directory only; Certbot is not involved, so it costs nothing in deployments that use no Let's Encrypt sites. Two things it will not touch: a certificate that is still configured — whether its backup is currently usable is decided at restore time, not here — and any entry whose name is not a valid certificate name, which is reported and left in place rather than removed on a guess.

One lineage is deliberately excluded from every backup write: a certificate that is [still configured but which Certbot cannot list](#lineages-certbot-cannot-list). Its local state is suspect, so whatever the backup already holds for that certificate — its renewal config, `live/` and `archive/` together — is left exactly as it is rather than being overwritten, and if the backup has no copy, none is created from the suspect state. Every other certificate continues to back up normally.

This preserves the last known-good copy instead of replacing it on the first restart after the problem appears — which is also what makes automatic recovery possible: see [Lineages Certbot cannot list](#lineages-certbot-cannot-list). A certificate recovered during a startup keeps its previous backup copy for that startup; the next healthy startup updates it normally.

Leaving `CERTBOT_BACKUP` unset, empty, or set to `false` disables the feature completely — no backup is written, and an existing backup is never restored. Removing a site still clears that site's copy out of an existing backup, though: the flag governs keeping and using backups, not holding on to one for a certificate you have deleted. Nothing is ever created by that cleanup, so a deployment that has never taken a backup stays without one.

## Relevant environment variables

| Variable | Description | Default |
|---|---|---|
| `CERTBOT_EMAIL` | Fallback email for Let's Encrypt notifications | — |
| `CERTBOT_RENEW_CRONJOB` | Cron expression for the renewal schedule | `0 5 * * *` (05:00 daily) |
| `CERTBOT_BACKUP` | Enable certificate backup to `CERTBOT_BACKUP_PATH` (`true`/`false`) | `false` |
| `CERTBOT_BACKUP_PATH` | Path for Let's Encrypt backup | `/home/letsencrypt` |

See the [configuration reference](configuration.md#environment-variables) for the full environment-variable table.
