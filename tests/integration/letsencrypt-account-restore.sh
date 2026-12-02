#!/bin/bash
#
# Docker integration test: ACME accounts across container replacement — the
# accounts a replacement restores, the certificates it renews with them, and
# the account it requests new certificates with.
#
# From 4.0.0 to 5.1.4 a replacement container installed every certificate from
# the backup but not the ACME account it was issued under, although the backup
# held it: the certificate was served, and every renewal failed with Certbot's
# "Account at /etc/letsencrypt/accounts/<server>/<id> does not exist" until it
# expired (fixed in 5.1.5). Restoring every account a certificate renews with
# can legitimately leave two or more accounts for one ACME server, and then
# `certbot certonly` cannot pick one non-interactively ("Please choose an
# account"): up to 5.1.5 no new certificate could be requested there, and a
# certificate whose domains changed was deleted and then not reissued (fixed in
# 5.1.6).
#
# Everything runs against a local ACME test server (Pebble) on an internal
# Docker network — no Let's Encrypt, no internet:
#
#   Deployment A — certificates under one account (the common case):
#     1. the original container issues two certificates and writes the backup;
#        the backup holds the account (three files, modes 0700/0400);
#     2. a replacement on the same backup volume installs both from it (same
#        serials), restores the account, and requests a certificate for a new
#        site with that account — no configuration, no second account;
#     3. once due, certbot_renew.sh — the script cron runs — renews all three
#        into their lineages with that account; nginx reloads onto them, the
#        healthcheck passes, the backup holds them;
#     4. Certbot loads the restored account and authenticates to the CA with it,
#        and the restored files have Certbot's modes;
#     5. a second replacement installs the renewed certificates and restores
#        the account again;
#     6. a replacement whose backup genuinely lacks the account still serves the
#        certificates, reports the account as missing and the renewal as
#        failing, and registers no replacement account.
#
#   Deployment B — two accounts for one server: the state a replacement of
#   4.0.0–5.1.4 left behind when it issued a certificate (it had no account, so
#   it registered a second one):
#     1. the original container issues two certificates, one per account;
#     2. a replacement restores both accounts; a new site without a configured
#        account is refused — no request, no third account, the others served;
#     3. with "account" set in config.json the new certificate is requested
#        with that account, and its renewal config records it; the other
#        renewal configs are not touched;
#     4. changing "account" afterwards reissues nothing and changes no renewal
#        config;
#     5. once due, all three renew, each with the account its own renewal
#        config names, whatever config.json prefers;
#     6. a certificate whose domains change is replaced with its own account,
#        though the server has two and config.json names neither;
#     7. a second replacement restores all three certificates and both
#        accounts, and requests nothing.
#
#   Finally, account selection against the real Certbot in the image, offline:
#   which server a request goes to (production, staging, a custom server from
#   cli.ini) and which of its accounts may be used — never one of another
#   server's, never a guess between several, never another in place of a
#   configured one; unloadable accounts are skipped without their contents
#   being printed.
#
# Renewal must resolve each certificate's ACME server and account from its own
# renewal config, exactly as in production. Certbot treats `account` as set by
# the user whenever `server` is, and then ignores the renewal config's account
# and enumerates instead — which would hide the defects under test. So the
# containers' own cli.ini names the Pebble server (as an operator's custom
# server would), which is what requests at startup need, while every renewal
# runs certbot_renew.sh with a cli.ini that sets no server — what a production
# container's cron sees. No account is passed to any renewal.
#
# Pebble's certificates are valid for CERT_VALIDITY seconds, so renewal really
# falls due within the test. The containers it issues for must therefore start
# and be replaced within that window; raise CERT_VALIDITY for emulated
# platforms. Renewal is retried while Certbot reports "not yet due": Certbot
# follows Pebble's ARI window, which can lag the plain one-third rule by a few
# seconds.
#
# Requirements: docker, openssl in the image under test. Run from anywhere.
#
#   NGINX_SERVER_IMAGE  image under test (default: built from this repository)
#   ORIGINAL_IMAGE      image for the original containers that write the first
#                       backup (default: the image under test) — set it to an
#                       older release to prove its backups are restored
#   PLATFORM            docker --platform for the nginx-server containers
#   CERT_VALIDITY       Pebble certificate lifetime in seconds (default 180)

set -euo pipefail

ROOT=$(cd "$(dirname "$0")/../.." && pwd)
RUN_ID="$(date +%s)-$$"
IMAGE=${NGINX_SERVER_IMAGE:-nginx-server:account-restore-test}
ORIGINAL_IMAGE=${ORIGINAL_IMAGE:-$IMAGE}
PLATFORM=${PLATFORM:-}
CERT_VALIDITY=${CERT_VALIDITY:-180}
# Certbot renews once about a third of the lifetime remains.
DUE_SECONDS=$((CERT_VALIDITY / 3 - 5))
PEBBLE_IMAGE=ghcr.io/letsencrypt/pebble:2.10.3@sha256:0c81f05db371f436c97fb894bd6d2ab8fc9c8e2ce40f8bef8a8e15941bcd75ef
PEBBLE_ACCOUNTS=/etc/letsencrypt/accounts/pebble:14000/dir
NET="acctrestore-${RUN_ID}"
PEBBLE="acctrestore-pebble-${RUN_ID}"
VOL_A="acctrestore-a-${RUN_ID}"
VOL_B="acctrestore-b-${RUN_ID}"
STARTUP_DEADLINE=240
WORK=$(mktemp -d "${TMPDIR:-/tmp}/acctrestore.XXXXXX")
CONTAINERS=()
CURRENT=()

log()  { echo "$(date '+%Y-%m-%d %H:%M:%S') [account-restore] $*" >&2; }
fail() { log "FAIL: $*"; exit 1; }

cleanup() {
	local status=$?
	if [ "$status" -ne 0 ]; then
		for c in ${CURRENT[@]+"${CURRENT[@]}"}; do
			docker inspect "$c" >/dev/null 2>&1 || continue
			log "--- $c: container log ---"
			docker logs "$c" > "$WORK/dump.log" 2>&1 || true
			tail -n 80 "$WORK/dump.log" >&2 || true
		done
		for f in "$WORK"/renew-*.log; do
			[ -f "$f" ] || continue
			log "--- $(basename "$f") ---"
			tail -n 40 "$f" >&2 || true
		done
	fi
	docker rm -f ${CONTAINERS[@]+"${CONTAINERS[@]}"} "$PEBBLE" >/dev/null 2>&1 || true
	docker volume rm "$VOL_A" "$VOL_B" >/dev/null 2>&1 || true
	docker network rm "$NET" >/dev/null 2>&1 || true
	rm -rf "$WORK"
	exit "$status"
}
trap cleanup EXIT

# ---- helpers ---------------------------------------------------------------

# $1 name, $2 image, $3 backup volume, $4 deployment dir, $5 cli.ini variant.
start_site() {
	local name=$1 image=$2 volume=$3 dir=$4 variant=$5
	CONTAINERS+=("$name")
	docker run -d --name "$name" ${PLATFORM:+--platform "$PLATFORM"} --network "$NET" \
		-v "$dir/config.json:/home/config.json:ro" \
		-v "$dir/sites:/home/nginx/sites:ro" \
		-v "$WORK/acme:/home/acme-test:ro" \
		-v "$volume:/home/letsencrypt" \
		-e ENVIRONMENT=production \
		-e CERTBOT_BACKUP=true \
		-e "XDG_CONFIG_HOME=/home/acme-test/$variant" \
		-e REQUESTS_CA_BUNDLE=/home/acme-test/pebble.minica.pem \
		"$image" >/dev/null
}

# Container logs, captured whole before anything greps them (a pipe into
# `grep -q` can SIGPIPE `docker logs` under pipefail).
logs_of() { docker logs "$1" > "$WORK/$1.log" 2>&1 || true; cat "$WORK/$1.log"; }

# Wait for the $2-th (default: first) completed startup of container $1 — a
# restarted container's log still holds the earlier runs.
wait_started() {
	local name=$1 nth=${2:-1} start
	start=$(date +%s)
	while :; do
		logs_of "$name" > "$WORK/started.log"
		[ "$(grep -c "Let's Encrypt startup completed" "$WORK/started.log" || true)" -ge "$nth" ] && return 0
		[ "$(grep -c "Fatal" "$WORK/started.log" || true)" -eq 0 ] || fail "$name: startup failed"
		[ "$(docker inspect -f '{{.State.Running}}' "$name" 2>/dev/null)" = true ] || fail "$name exited during startup"
		[ $(($(date +%s) - start)) -lt "$STARTUP_DEADLINE" ] || fail "$name: startup did not complete within ${STARTUP_DEADLINE}s"
		sleep 2
	done
}

expect_log() {
	local name=$1 pattern=$2 what=$3
	logs_of "$name" > "$WORK/expect.log"
	grep -Eq -- "$pattern" "$WORK/expect.log" || fail "$name: $what (no log line matching: $pattern)"
}

reject_log() {
	local name=$1 pattern=$2 what=$3
	logs_of "$name" > "$WORK/expect.log"
	! grep -Eq -- "$pattern" "$WORK/expect.log" || fail "$name: $what"
}

in_c() { docker exec "$@"; }

# Serial of the certificate nginx serves for SNI $2, after an HTTPS request
# that must return the site's own body.
served_serial() {
	local name=$1 host=$2 site=$3 reply
	reply=$(in_c "$name" sh -c "printf 'GET / HTTP/1.1\r\nHost: $host\r\nConnection: close\r\n\r\n' \
		| openssl s_client -quiet -connect 127.0.0.1:443 -servername $host 2>/dev/null" || true)
	case "$reply" in
		*"200 OK"*"$site"*) ;;
		*) fail "$name: https://$host/ did not answer 200 with the $site site (got: $(echo "$reply" | head -n 1))" ;;
	esac
	in_c "$name" sh -c "echo | openssl s_client -connect 127.0.0.1:443 -servername $host 2>/dev/null | openssl x509 -noout -serial" \
		| sed 's/^serial=//'
}

file_serial() { in_c "$1" openssl x509 -noout -serial -in "$2" | sed 's/^serial=//'; }

# `nginx -s reload` returns before the new workers take over, so wait (briefly)
# for the expected certificate to be the one served.
wait_served() {
	local name=$1 host=$2 site=$3 want=$4 got start
	start=$(date +%s)
	while :; do
		got=$(served_serial "$name" "$host" "$site")
		[ "$got" = "$want" ] && return 0
		[ $(($(date +%s) - start)) -lt 20 ] || fail "$name: nginx serves $got for $host, expected $want"
		sleep 1
	done
}

renewal_account() { in_c "$1" sed -n 's/^account = //p' "/etc/letsencrypt/renewal/$2.conf"; }

account_ids() { in_c "$1" sh -c "ls $PEBBLE_ACCOUNTS 2>/dev/null | sort | tr '\n' ' '"; }

healthy() { in_c "$1" healthcheck.sh >/dev/null || fail "$1: healthcheck failed: $(in_c "$1" healthcheck.sh 2>&1 || true)"; }

# Certbot loads the account and authenticates to the CA with its key.
account_works() {
	local name=$1 account=$2 out
	out=$(in_c "$name" certbot show_account --server https://pebble:14000/dir --account "$account" 2>&1) \
		|| fail "$name: Certbot cannot use account $account: $out"
	case "$out" in *"Account URL: https://pebble:14000/"*) ;; *) fail "$name: unexpected show_account output: $out" ;; esac
}

# The backup must hold the account: all three files, the key not readable by
# anyone but its owner.
backup_holds_account() {
	local name=$1 account=$2 dir="/home/letsencrypt/accounts/pebble:14000/dir/$2"
	for f in private_key.json regr.json meta.json; do
		in_c "$name" test -f "$dir/$f" || fail "$name: backup lacks $dir/$f"
	done
	[ "$(in_c "$name" stat -c %a "$dir")" = 700 ] || fail "$name: $dir is not mode 0700"
	[ "$(in_c "$name" stat -c %a "$dir/private_key.json")" = 400 ] || fail "$name: backup account key is not mode 0400"
}

local_account_modes() {
	local name=$1 account=$2 dir="$PEBBLE_ACCOUNTS/$2"
	[ "$(in_c "$name" stat -c '%a %U' /etc/letsencrypt/accounts "$dir" "$dir/private_key.json" "$dir/regr.json" "$dir/meta.json" | tr '\n' ' ')" \
		= "700 root 700 root 400 root 644 root 644 root " ] \
		|| fail "$name: restored account has unexpected modes/owner: $(in_c "$name" stat -c '%a %U %n' /etc/letsencrypt/accounts "$dir" "$dir"/* | tr '\n' ';')"
}

# Wait until the certificate at $2 in container $1 is due for renewal.
wait_due() {
	local name=$1 cert=$2
	until ! in_c "$name" openssl x509 -checkend "$DUE_SECONDS" -noout -in "$cert" >/dev/null; do
		sleep 3
	done
	in_c "$name" openssl x509 -checkend 0 -noout -in "$cert" >/dev/null || fail "$name: $cert expired before it could be renewed"
}

# Which archived certificate live/<id>/cert.pem points at (certN.pem).
live_target() { in_c "$1" readlink "/etc/letsencrypt/live/$2/cert.pem"; }

# Run certbot_renew.sh until every lineage in $2.. points at a newer archived
# certificate than before the first run, failing if one of them is about to
# expire first. Each attempt's log is kept.
renew_until() {
	local name=$1; shift
	local attempt=0 status pending id
	for id in "$@"; do live_target "$name" "$id" > "$WORK/before-$name-$id"; done
	while :; do
		attempt=$((attempt + 1))
		status=0
		# The cli.ini without a server: Certbot takes server and account from
		# each certificate's own renewal config, as in production.
		in_c -e XDG_CONFIG_HOME=/home/acme-test/renew "$name" /bin/bash /usr/local/bin/certbot_renew.sh \
			> "$WORK/renew-$name-$attempt.log" 2>&1 || status=$?
		pending=""
		for id in "$@"; do
			[ "$(live_target "$name" "$id")" != "$(cat "$WORK/before-$name-$id")" ] || pending="$pending $id"
		done
		if [ -z "$pending" ]; then
			[ "$status" -eq 0 ] || fail "$name: certbot_renew.sh renewed but exited $status"
			RENEW_LOG="$WORK/renew-$name-$attempt.log"
			log "$name: renewed$(printf ' %s' "$@") on attempt $attempt"
			return 0
		fi
		if [ "$status" -ne 0 ] || ! grep -q "not yet due" "$WORK/renew-$name-$attempt.log"; then
			fail "$name: renewal of$pending failed (certbot_renew.sh exit $status): $(grep -m1 -E 'Failed to renew|ERROR' "$WORK/renew-$name-$attempt.log" || tail -n 3 "$WORK/renew-$name-$attempt.log")"
		fi
		for id in $pending; do
			in_c "$name" openssl x509 -checkend 10 -noout -in "/etc/letsencrypt/live/$id/cert.pem" >/dev/null \
				|| fail "$name: $id still not renewed after $attempt attempts"
		done
		sleep 8
	done
}

# Stop and remove a container — the container-replacement step.
replace_out() { docker stop -t 20 "$1" >/dev/null; docker rm "$1" >/dev/null; }

# ---- environment -----------------------------------------------------------

if [ -z "${NGINX_SERVER_IMAGE:-}" ]; then
	log "Building $IMAGE from $ROOT"
	docker build -q ${PLATFORM:+--platform "$PLATFORM"} -t "$IMAGE" "$ROOT" >/dev/null
fi

# --internal: no route off this network, so nothing here can reach a real CA.
docker network create --internal "$NET" >/dev/null

cat > "$WORK/pebble-config.json" <<JSON
{
	"pebble": {
		"listenAddress": "0.0.0.0:14000",
		"managementListenAddress": "0.0.0.0:15000",
		"certificate": "test/certs/localhost/cert.pem",
		"privateKey": "test/certs/localhost/key.pem",
		"httpPort": 5002,
		"tlsPort": 5001,
		"ocspResponderURL": "",
		"externalAccountBindingRequired": false,
		"retryAfter": { "authz": 3, "order": 5 },
		"keyAlgorithm": "ecdsa",
		"profiles": {
			"default":    { "description": "test", "validityPeriod": $CERT_VALIDITY },
			"shortlived": { "description": "test", "validityPeriod": $CERT_VALIDITY }
		}
	}
}
JSON
# Every profile gets the short lifetime: Pebble picks one at random when the
# client asks for none. Challenges are not validated (no DNS on this network),
# nonces are not rejected at random, and authorizations are never reused.
docker run -d --name "$PEBBLE" --network "$NET" --network-alias pebble \
	-e PEBBLE_VA_ALWAYS_VALID=1 -e PEBBLE_VA_NOSLEEP=1 -e PEBBLE_WFE_NONCEREJECT=0 -e PEBBLE_AUTHZREUSE=0 \
	-v "$WORK/pebble-config.json:/pebble-config.json:ro" \
	"$PEBBLE_IMAGE" -config /pebble-config.json >/dev/null

mkdir -p "$WORK/acme/issue/letsencrypt" "$WORK/acme/renew/letsencrypt"
docker cp "$PEBBLE:/test/certs/pebble.minica.pem" "$WORK/acme/pebble.minica.pem" >/dev/null
printf 'server = https://pebble:14000/dir\nno-random-sleep-on-renew = true\n' > "$WORK/acme/issue/letsencrypt/cli.ini"
printf 'no-random-sleep-on-renew = true\n' > "$WORK/acme/renew/letsencrypt/cli.ini"

# $1 dir, then site specs "id:name[,name...][:account]". Rewritten in place, so
# a running container sees the change at its next start (the entrypoint copies
# config.json then).
deployment() {
	local dir=$1 spec id names account rest first=1 server_names
	shift
	mkdir -p "$dir/sites"
	{
		echo "{"
		for spec in "$@"; do
			id=${spec%%:*} rest=${spec#*:}
			names=${rest%%:*} account=""
			[ "$rest" = "$names" ] || account=${rest#*:}
			[ "$first" = 1 ] || echo ","
			first=0
			printf '  "%s": { "names": ["%s"], "mode": "letsencrypt", "email": "ops@example.test"%s }' \
				"$id" "${names//,/\", \"}" "${account:+, \"account\": \"$account\"}"
			server_names=${names//,/ }
			printf 'server {\n\tinclude /etc/nginx/conf/%s.conf;\n\tserver_name %s;\n\tlocation / { return 200 "%s\\n"; }\n}\n' \
				"$id" "$server_names" "$id" > "$dir/sites/$id.conf"
		done
		echo "}"
	} > "$dir/config.json"
}
deployment "$WORK/a" main:main.example.test www:www.example.test
deployment "$WORK/b" api:api.example.test legacy:legacy.example.test
docker volume create "$VOL_A" >/dev/null
docker volume create "$VOL_B" >/dev/null

# sha256 of a renewal config: renewal configs a step must not touch.
renewal_sum() { in_c "$1" sha256sum "/etc/letsencrypt/renewal/$2.conf" | cut -d' ' -f1; }

# The SANs of the certificate at $2, sorted, comma-separated.
cert_names() {
	in_c "$1" sh -c "openssl x509 -noout -ext subjectAltName -in $2 | tr ',' '\n' | sed -n 's/.*DNS://p' | sort | tr '\n' ',' | sed 's/,\$//'"
}

# ---- 1. original containers issue and back up ------------------------------

log "Original containers ($ORIGINAL_IMAGE) issue certificates against Pebble"
A1="acctrestore-a1-${RUN_ID}" B1="acctrestore-b1-${RUN_ID}"
CURRENT=("$A1" "$B1")
start_site "$A1" "$ORIGINAL_IMAGE" "$VOL_A" "$WORK/a" issue
start_site "$B1" "$ORIGINAL_IMAGE" "$VOL_B" "$WORK/b" issue
wait_started "$A1"
wait_started "$B1"

ACC_A=$(account_ids "$A1")
[ "$(echo "$ACC_A" | wc -w | tr -d ' ')" = 1 ] || fail "$A1: expected exactly one ACME account, found '$ACC_A'"
ACC_A=${ACC_A% }
for id in main www; do
	[ "$(renewal_account "$A1" "$id")" = "$ACC_A" ] || fail "$A1: $id does not renew with account $ACC_A"
done
backup_holds_account "$A1" "$ACC_A"
SERIAL_MAIN=$(served_serial "$A1" main.example.test main)
SERIAL_WWW=$(served_serial "$A1" www.example.test www)
log "A: account $ACC_A, main $SERIAL_MAIN, www $SERIAL_WWW; the backup holds the account"

# Deployment B: reissue "legacy" under a newly registered second account, the
# way a replacement container without its account did, then restart so the
# startup backup records that state.
ACC_B1=$(account_ids "$B1")
[ "$(echo "$ACC_B1" | wc -w | tr -d ' ')" = 1 ] || fail "$B1: expected exactly one ACME account, found '$ACC_B1'"
ACC_B1=${ACC_B1% }
in_c "$B1" sh -c "mkdir /tmp/held && mv $PEBBLE_ACCOUNTS/$ACC_B1 /tmp/held/ \
	&& certbot certonly --cert-name legacy -d legacy.example.test --webroot -w /var/www/certbot \
		--noninteractive --agree-tos -m ops@example.test --force-renewal > /tmp/reissue.log 2>&1; \
	status=\$?; mv /tmp/held/$ACC_B1 $PEBBLE_ACCOUNTS/; exit \$status" \
	|| fail "$B1: could not reissue legacy under a second account: $(in_c "$B1" tail -n 5 /tmp/reissue.log)"
docker restart -t 20 "$B1" >/dev/null
wait_started "$B1" 2
ACC_B2=$(renewal_account "$B1" legacy)
[ "$(renewal_account "$B1" api)" = "$ACC_B1" ] && [ -n "$ACC_B2" ] && [ "$ACC_B2" != "$ACC_B1" ] \
	|| fail "$B1: expected api and legacy under two different accounts"
backup_holds_account "$B1" "$ACC_B1"
backup_holds_account "$B1" "$ACC_B2"
SERIAL_API=$(served_serial "$B1" api.example.test api)
SERIAL_LEGACY=$(served_serial "$B1" legacy.example.test legacy)
B_ACCOUNTS=$(printf '%s\n' "$ACC_B1" "$ACC_B2" | sort | tr '\n' ' ')
log "B: api under $ACC_B1, legacy under $ACC_B2; the backup holds both"

# ---- 2. replacement containers restore, and request new certificates --------

log "Replacing both containers with $IMAGE; each deployment gains a site with no certificate"
replace_out "$A1"
replace_out "$B1"
deployment "$WORK/a" main:main.example.test www:www.example.test extra:extra.example.test
deployment "$WORK/b" api:api.example.test legacy:legacy.example.test third:third.example.test
A2="acctrestore-a2-${RUN_ID}" B2="acctrestore-b2-${RUN_ID}"
CURRENT=("$A2" "$B2")
start_site "$A2" "$IMAGE" "$VOL_A" "$WORK/a" issue
start_site "$B2" "$IMAGE" "$VOL_B" "$WORK/b" issue
wait_started "$A2"
wait_started "$B2"

for id in main www; do expect_log "$A2" "Certificate $id: installed from the Certbot backup" "$id was not installed from the backup"; done
for id in api legacy; do expect_log "$B2" "Certificate $id: installed from the Certbot backup" "$id was not installed from the backup"; done
[ "$(served_serial "$A2" main.example.test main)" = "$SERIAL_MAIN" ] || fail "$A2: main is not the restored certificate"
[ "$(served_serial "$A2" www.example.test www)" = "$SERIAL_WWW" ] || fail "$A2: www is not the restored certificate"
[ "$(served_serial "$B2" api.example.test api)" = "$SERIAL_API" ] || fail "$B2: api is not the restored certificate"
[ "$(served_serial "$B2" legacy.example.test legacy)" = "$SERIAL_LEGACY" ] || fail "$B2: legacy is not the restored certificate"

# One account: the new site is requested with it, without configuration.
in_c "$A2" test -f /etc/letsencrypt/renewal/extra.conf || fail "$A2: extra was not issued with the only account"
[ "$(renewal_account "$A2" extra)" = "$ACC_A" ] || fail "$A2: extra renews with $(renewal_account "$A2" extra), not $ACC_A"
[ "$(account_ids "$A2")" = "$ACC_A " ] || fail "$A2: accounts are now: $(account_ids "$A2")"
SERIAL_EXTRA=$(served_serial "$A2" extra.example.test extra)

# Two accounts, nothing configured: refused, and nothing else changes.
! in_c "$B2" test -e /etc/letsencrypt/renewal/third.conf || fail "$B2: third was requested although two accounts exist and none is configured"
[ "$(account_ids "$B2")" = "$B_ACCOUNTS" ] || fail "$B2: accounts changed to: $(account_ids "$B2")"
healthy "$A2"
healthy "$B2"
SUM_API=$(renewal_sum "$B2" api) SUM_LEGACY=$(renewal_sum "$B2" legacy)

# ---- 3. "account" set: the new certificate is requested with it ------------

log "B: config.json sets \"account\" for third; restarting"
deployment "$WORK/b" api:api.example.test legacy:legacy.example.test "third:third.example.test:$ACC_B1"
docker restart -t 20 "$B2" >/dev/null
wait_started "$B2" 2
in_c "$B2" test -f /etc/letsencrypt/renewal/third.conf || fail "$B2: third was not issued with the account set in config.json"
[ "$(renewal_account "$B2" third)" = "$ACC_B1" ] || fail "$B2: third renews with $(renewal_account "$B2" third), not $ACC_B1"
[ "$(account_ids "$B2")" = "$B_ACCOUNTS" ] || fail "$B2: accounts changed to: $(account_ids "$B2")"
[ "$(renewal_sum "$B2" api)" = "$SUM_API" ] && [ "$(renewal_sum "$B2" legacy)" = "$SUM_LEGACY" ] \
	|| fail "$B2: issuing third changed another certificate's renewal config"
SERIAL_THIRD=$(served_serial "$B2" third.example.test third)
[ "$(served_serial "$B2" api.example.test api)" = "$SERIAL_API" ] && [ "$(served_serial "$B2" legacy.example.test legacy)" = "$SERIAL_LEGACY" ] \
	|| fail "$B2: api or legacy changed while third was issued"
healthy "$B2"
log "B: third issued with $ACC_B1"

# ---- 4. changing "account" reissues nothing --------------------------------

SUM_THIRD=$(renewal_sum "$B2" third) THIRD_TARGET=$(live_target "$B2" third)
deployment "$WORK/b" api:api.example.test legacy:legacy.example.test "third:third.example.test:$ACC_B2"
docker restart -t 20 "$B2" >/dev/null
wait_started "$B2" 3
[ "$(live_target "$B2" third)" = "$THIRD_TARGET" ] && [ "$(renewal_sum "$B2" third)" = "$SUM_THIRD" ] \
	|| fail "$B2: changing \"account\" reissued third or rewrote its renewal config"
[ "$(served_serial "$B2" third.example.test third)" = "$SERIAL_THIRD" ] || fail "$B2: third changed after \"account\" changed"

# ---- 5. renewal through the cron script -------------------------------------

log "Waiting until the certificates are due (≤ ${DUE_SECONDS}s left)"
wait_due "$A2" /etc/letsencrypt/live/main/cert.pem
renew_until "$A2" main www extra
grep -q "Certificates renewed; reloading nginx" "$RENEW_LOG" && grep -q "nginx reloaded after renewal" "$RENEW_LOG" \
	|| fail "$A2: certbot_renew.sh did not reload nginx after renewing"
wait_due "$B2" /etc/letsencrypt/live/api/cert.pem
renew_until "$B2" api legacy third

for spec in "$A2 main main.example.test $SERIAL_MAIN" "$A2 www www.example.test $SERIAL_WWW" "$A2 extra extra.example.test $SERIAL_EXTRA" \
            "$B2 api api.example.test $SERIAL_API" "$B2 legacy legacy.example.test $SERIAL_LEGACY" "$B2 third third.example.test $SERIAL_THIRD"; do
	read -r c id host old <<< "$spec"
	new=$(file_serial "$c" "/etc/letsencrypt/live/$id/cert.pem")
	before=$(cat "$WORK/before-$c-$id") after=$(live_target "$c" "$id")
	n=${before##*/cert} n=${n%.pem}
	# Same lineage, next certificate in it: ../../archive/<id>/certN.pem, N + 1.
	[ "$after" = "../../archive/$id/cert$((n + 1)).pem" ] \
		|| fail "$c: live/$id points at $after after renewal (was $before)"
	[ "$new" != "$old" ] || fail "$c: $id was not replaced"
	wait_served "$c" "$host" "$id" "$new"
	[ "$(file_serial "$c" "/home/letsencrypt/live/$id/cert.pem")" = "$new" ] || fail "$c: the backup does not hold the renewed $id"
	! in_c "$c" test -e "/etc/letsencrypt/renewal/$id-0001.conf" || fail "$c: a new lineage $id-0001 was created"
done
for id in main www extra; do
	[ "$(renewal_account "$A2" "$id")" = "$ACC_A" ] || fail "$A2: renewal changed the account of $id"
done
# third renews with the account it was issued under, although config.json now prefers the other.
[ "$(renewal_account "$B2" api)" = "$ACC_B1" ] && [ "$(renewal_account "$B2" legacy)" = "$ACC_B2" ] && [ "$(renewal_account "$B2" third)" = "$ACC_B1" ] \
	|| fail "$B2: renewal changed an account: api $(renewal_account "$B2" api), legacy $(renewal_account "$B2" legacy), third $(renewal_account "$B2" third)"
[ "$(account_ids "$A2")" = "$ACC_A " ] || fail "$A2: accounts changed to: $(account_ids "$A2")"
[ "$(account_ids "$B2")" = "$B_ACCOUNTS" ] || fail "$B2: accounts changed to: $(account_ids "$B2")"
healthy "$A2"
healthy "$B2"
log "Renewed with the restored accounts; nginx serves the renewed certificates and the backup holds them"

# ---- 6. replacing a lineage keeps its account -------------------------------

log "B: legacy gains a domain; its certificate is replaced"
deployment "$WORK/b" api:api.example.test legacy:legacy.example.test,legacy2.example.test "third:third.example.test:$ACC_B2"
docker restart -t 20 "$B2" >/dev/null
wait_started "$B2" 4
[ "$(cert_names "$B2" /etc/letsencrypt/live/legacy/cert.pem)" = "legacy.example.test,legacy2.example.test" ] \
	|| fail "$B2: legacy was not replaced with both domains (has: $(cert_names "$B2" /etc/letsencrypt/live/legacy/cert.pem))"
[ "$(renewal_account "$B2" legacy)" = "$ACC_B2" ] || fail "$B2: the replaced legacy renews with $(renewal_account "$B2" legacy), not its own $ACC_B2"
[ "$(account_ids "$B2")" = "$B_ACCOUNTS" ] || fail "$B2: accounts changed to: $(account_ids "$B2")"
SERIAL_LEGACY2=$(served_serial "$B2" legacy2.example.test legacy)
healthy "$B2"

# ---- 7. the restored accounts are Certbot's; what startup said --------------
# Checked after the behaviour above, so that an image without a fix fails on
# that behaviour itself.

account_works "$A2" "$ACC_A"
account_works "$B2" "$ACC_B1"
account_works "$B2" "$ACC_B2"
expect_log "$A2" "ACME account $ACC_A \\(https://pebble:14000/dir\\) restored from the Certbot backup — used by: main, www" "no account-restore log line"
expect_log "$A2" "Certificate extra: requesting with ACME account $ACC_A, the only account for https://pebble:14000/dir" "single-account request not reported"
local_account_modes "$A2" "$ACC_A"
local_account_modes "$B2" "$ACC_B1"
local_account_modes "$B2" "$ACC_B2"
expect_log "$B2" "2 ACME accounts are now installed for https://pebble:14000/dir" "the two-account state was not reported"
expect_log "$B2" "Certificate third: 2 ACME accounts exist for https://pebble:14000/dir \\(.*\\) and config.json does not say which one to use, so no certificate was requested\\. Set \"account\" on this entry to one of them\\." "the refused request was not explained"
expect_log "$B2" "- third: not requested — no ACME account could be chosen" "the refused request is missing from the status summary"
expect_log "$B2" "Certificate third: requesting with ACME account $ACC_B1 \\(https://pebble:14000/dir\\), as set in config.json" "the configured account was not reported"
expect_log "$B2" "Certificate legacy: requesting with its current ACME account $ACC_B2" "the replacement did not keep its account"
reject_log "$B2" "Please choose an account" "Certbot was left to choose an account"
reject_log "$A2" "ACME accounts are now installed" "a single restored account was reported as ambiguous"
reject_log "$A2" "ERROR" "startup logged an error"
in_c "$A2" test ! -e /etc/letsencrypt/.nginx-server-account-restore || fail "$A2: account staging left behind"

# ---- 8. a second replacement -------------------------------------------------

RENEWED_MAIN=$(file_serial "$A2" /etc/letsencrypt/live/main/cert.pem)
RENEWED_API=$(file_serial "$B2" /etc/letsencrypt/live/api/cert.pem)
RENEWED_THIRD=$(file_serial "$B2" /etc/letsencrypt/live/third/cert.pem)
log "Replacing both deployments again"
replace_out "$A2"
replace_out "$B2"
A3="acctrestore-a3-${RUN_ID}" B3="acctrestore-b3-${RUN_ID}"
CURRENT=("$A3" "$B3")
start_site "$A3" "$IMAGE" "$VOL_A" "$WORK/a" issue
start_site "$B3" "$IMAGE" "$VOL_B" "$WORK/b" issue
wait_started "$A3"
wait_started "$B3"
[ "$(served_serial "$A3" main.example.test main)" = "$RENEWED_MAIN" ] || fail "$A3: main is not the renewed certificate from the backup"
expect_log "$A3" "ACME account $ACC_A .* restored from the Certbot backup" "account not restored on the second replacement"
account_works "$A3" "$ACC_A"
[ "$(served_serial "$B3" api.example.test api)" = "$RENEWED_API" ] || fail "$B3: api is not the renewed certificate from the backup"
[ "$(served_serial "$B3" third.example.test third)" = "$RENEWED_THIRD" ] || fail "$B3: third is not the renewed certificate from the backup"
[ "$(served_serial "$B3" legacy2.example.test legacy)" = "$SERIAL_LEGACY2" ] || fail "$B3: legacy is not the replaced certificate from the backup"
[ "$(account_ids "$B3")" = "$B_ACCOUNTS" ] || fail "$B3: restored accounts are: $(account_ids "$B3")"
[ "$(renewal_account "$B3" api)" = "$ACC_B1" ] && [ "$(renewal_account "$B3" legacy)" = "$ACC_B2" ] && [ "$(renewal_account "$B3" third)" = "$ACC_B1" ] \
	|| fail "$B3: a restored certificate renews with a different account"
reject_log "$B3" "requesting with|creating" "the second replacement requested a certificate"
healthy "$A3"
healthy "$B3"
replace_out "$B3"

# ---- 9. a backup that genuinely lacks the account ----------------------------

log "Replacing deployment A with a backup that has no accounts"
replace_out "$A3"
docker run --rm ${PLATFORM:+--platform "$PLATFORM"} --entrypoint rm -v "$VOL_A:/home/letsencrypt" "$IMAGE" -rf /home/letsencrypt/accounts
A4="acctrestore-a4-${RUN_ID}"
CURRENT=("$A4")
start_site "$A4" "$IMAGE" "$VOL_A" "$WORK/a" issue
wait_started "$A4"
[ "$(served_serial "$A4" main.example.test main)" = "$RENEWED_MAIN" ] || fail "$A4: the certificate is not served without its account"
expect_log "$A4" "ACME account $ACC_A \\(https://pebble:14000/dir\\), used by main, www, extra, is not available: .* the backup has no copy" "missing account not reported"
expect_log "$A4" "No replacement account is registered automatically" "missing-account guidance not logged"
expect_log "$A4" "Automatic renewal will fail for: main, www, extra" "renewal reported as operational"
in_c "$A4" test ! -e /etc/letsencrypt/accounts || fail "$A4: an account was created although none could be restored"
healthy "$A4"

# ---- 10. account selection against the real Certbot, offline ----------------
# Last, so that an image without the selection fails on the behaviour above.
# No CA is contacted: accounts are created with Certbot's own classes, and the
# selection only asks Certbot which server a request would use and which of
# its accounts it can load.

mkdir -p "$WORK/contract"
cat > "$WORK/contract/mkaccount.py" <<'PY'
# mkaccount.py <accounts dir of one server> — a real Certbot account, offline.
import os, sys
import josepy as jose
from acme import messages
from cryptography.hazmat.primitives.asymmetric import rsa
from certbot._internal.account import Account
key = jose.JWKRSA(key=rsa.generate_private_key(public_exponent=65537, key_size=2048))
acc = Account(messages.RegistrationResource(body={}, uri="https://acme.invalid/acct/" + os.urandom(4).hex()), key)
path = os.path.join(sys.argv[1], acc.id)
os.makedirs(path, mode=0o700)
for name, data in (("private_key.json", key.json_dumps()), ("regr.json", acc.regr.json_dumps()), ("meta.json", acc.meta.json_dumps())):
    with open(os.path.join(path, name), "w") as handle:
        handle.write(data)
print(acc.id)
PY
cat > "$WORK/contract/select.js" <<'JS'
// select.js <expectations JSON> — run cases through the image's own selection.
const { selectIssuanceAccount } = require('/home/scripts/js/letsencrypt/issuance_account.js');
const cases = JSON.parse(process.argv[2]);
(async () => {
  let failed = 0;
  for (const c of cases) {
    const r = await selectIssuanceAccount(c.site, c.opts || {});
    const text = JSON.stringify(r);
    const ok = Object.entries(c.expect).every(([k, v]) => (k === 'message' ? new RegExp(v).test(r.message || '') : r[k] === v))
      && !text.includes('NOT-A-REAL-KEY');
    if (!ok) failed++;
    console.log(`${ok ? 'ok  ' : 'FAIL'} ${c.name}: ${text}`);
  }
  process.exit(failed ? 1 : 0);
})();
JS
cat > "$WORK/contract/run.sh" <<'SH'
set -e
PROD=https://acme-v02.api.letsencrypt.org/directory STAGING=https://acme-staging-v02.api.letsencrypt.org/directory
P=/etc/letsencrypt/accounts/acme-v02.api.letsencrypt.org/directory
S=/etc/letsencrypt/accounts/acme-staging-v02.api.letsencrypt.org/directory
X=/etc/letsencrypt/accounts/acme.custom.test/dir
cat > /home/scripts/js/config.json <<'C'
{ "prod": { "names": ["prod.example.test"], "mode": "letsencrypt", "email": "ops@example.test" },
  "stg":  { "names": ["stg.example.test"],  "mode": "letsencrypt-staging", "email": "ops@example.test" } }
C
cd /home/scripts/js
# Nothing for staging yet: a staging request registers, never borrowing a production account.
mkdir -p $P
P1=$(python3 /contract/mkaccount.py $P)
node /contract/select.js "[{\"name\":\"staging, accounts only on production\",\"site\":\"stg\",\"expect\":{\"ok\":true,\"account\":null,\"source\":\"register\",\"server\":\"$STAGING\"}},
  {\"name\":\"production, one account\",\"site\":\"prod\",\"expect\":{\"ok\":true,\"account\":\"$P1\",\"source\":\"single\",\"server\":\"$PROD\"}}]"
P2=$(python3 /contract/mkaccount.py $P); mkdir -p $S; S1=$(python3 /contract/mkaccount.py $S)
# An unloadable account next to them, carrying a marker that must never be printed.
mkdir $P/0123456789abcdef0123456789abcdef && echo '{"kty":"RSA","n":"NOT-A-REAL-KEY' > $P/0123456789abcdef0123456789abcdef/private_key.json
node /contract/select.js "[
  {\"name\":\"production, two accounts, nothing set\",\"site\":\"prod\",\"expect\":{\"ok\":false,\"reason\":\"ambiguous\",\"server\":\"$PROD\"}},
  {\"name\":\"production, account set\",\"site\":\"prod\",\"opts\":{\"preference\":\"$P2\"},\"expect\":{\"ok\":true,\"account\":\"$P2\",\"source\":\"preference\"}},
  {\"name\":\"production, staging account set\",\"site\":\"prod\",\"opts\":{\"preference\":\"$S1\"},\"expect\":{\"ok\":false,\"reason\":\"preferred-account-unavailable\",\"message\":\"belongs to a different ACME server \\\\(accounts/acme-staging-v02.api.letsencrypt.org/directory\\\\)\"}},
  {\"name\":\"production, unknown account set\",\"site\":\"prod\",\"opts\":{\"preference\":\"ffffffffffffffffffffffffffffffff\"},\"expect\":{\"ok\":false,\"message\":\"no such account exists\"}},
  {\"name\":\"production, unloadable account set\",\"site\":\"prod\",\"opts\":{\"preference\":\"0123456789abcdef0123456789abcdef\"},\"expect\":{\"ok\":false,\"message\":\"its files for .* cannot be loaded \\\\([A-Za-z]+\\\\)\"}},
  {\"name\":\"production, replacing a lineage of account 1\",\"site\":\"prod\",\"opts\":{\"preference\":\"$P2\",\"lineage\":{\"account\":\"$P1\",\"server\":\"$PROD\"}},\"expect\":{\"ok\":true,\"account\":\"$P1\",\"source\":\"lineage\"}},
  {\"name\":\"production, replacing a staging lineage\",\"site\":\"prod\",\"opts\":{\"lineage\":{\"account\":\"$S1\",\"server\":\"$STAGING\"}},\"expect\":{\"ok\":false,\"reason\":\"ambiguous\"}},
  {\"name\":\"staging, one staging account\",\"site\":\"stg\",\"expect\":{\"ok\":true,\"account\":\"$S1\",\"source\":\"single\",\"server\":\"$STAGING\"}},
  {\"name\":\"staging, production account set\",\"site\":\"stg\",\"opts\":{\"preference\":\"$P1\"},\"expect\":{\"ok\":false,\"reason\":\"preferred-account-unavailable\"}}]"
# A custom server from cli.ini: its own accounts, and Certbot's own refusal of --staging with it.
mkdir -p /tmp/custom/letsencrypt $X && printf 'server = https://acme.custom.test/dir\n' > /tmp/custom/letsencrypt/cli.ini
X1=$(python3 /contract/mkaccount.py $X)
XDG_CONFIG_HOME=/tmp/custom node /contract/select.js "[
  {\"name\":\"custom server from cli.ini\",\"site\":\"prod\",\"expect\":{\"ok\":true,\"account\":\"$X1\",\"source\":\"single\",\"server\":\"https://acme.custom.test/dir\"}},
  {\"name\":\"custom server with a staging site\",\"site\":\"stg\",\"expect\":{\"ok\":false,\"reason\":\"probe-failed\",\"message\":\"conflicts with --staging\"}}]"
# The probe itself never echoes account data, and changed nothing: no link
# created, no Certbot log written.
python3 /home/scripts/js/letsencrypt/certbot_account.py -- certonly -d prod.example.test > /tmp/probe.json
if grep -q NOT-A-REAL-KEY /tmp/probe.json; then echo "FAIL probe output contains account data"; exit 1; fi
if [ "$(find /etc/letsencrypt -type l | wc -l)" != 0 ] || [ -e /var/log/letsencrypt ]; then echo "FAIL probe had side effects"; exit 1; fi
echo "selection contract: ok"
SH
log "Account selection against the real Certbot in $IMAGE (offline)"
docker run --rm ${PLATFORM:+--platform "$PLATFORM"} -v "$WORK/contract:/contract:ro" --entrypoint sh "$IMAGE" /contract/run.sh \
	> "$WORK/contract.log" 2>&1 || { cat "$WORK/contract.log" >&2; fail "account selection does not follow the rules against the real Certbot"; }
log "  $(grep -c '^ok ' "$WORK/contract.log") selection cases pass"

log "PASS"
