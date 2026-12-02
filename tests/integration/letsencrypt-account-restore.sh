#!/bin/bash
#
# Docker integration test: a replacement container renews the certificates it
# restored from CERTBOT_BACKUP_PATH.
#
# From 4.0.0 to 5.1.4 a replacement container installed every certificate from
# the backup but not the ACME account it was issued under, although the backup
# held it. The certificate was served, and every renewal failed with Certbot's
# "Account at /etc/letsencrypt/accounts/<server>/<id> does not exist" until it
# expired. This test runs the whole lifecycle against a local ACME test server
# (Pebble) on an isolated Docker network — no Let's Encrypt, no internet:
#
#   Deployment A — two certificates under one account (the common case):
#     1. the original container issues both certificates and writes the backup;
#        the backup holds the account (three files, modes 0700/0400);
#     2. it is stopped and removed; a replacement container starts on the same
#        backup volume, installs both certificates from it (same serials, no new
#        issuance) and restores the account;
#     3. once the certificates are due, certbot_renew.sh — the script cron runs
#        — renews both into their existing lineages with the same account,
#        nginx reloads onto the new certificates, the healthcheck passes, and
#        the backup holds the renewed state;
#     4. Certbot loads the restored account and authenticates to the CA with it,
#        and the restored files have Certbot's modes;
#     5. a second replacement container installs the renewed certificates and
#        restores the account again;
#     6. a replacement whose backup genuinely lacks the account still serves the
#        certificates, reports the account as missing and the renewal as
#        failing, and registers no replacement account.
#
#   Deployment B — two certificates under two accounts: the state a replacement
#   container of 4.0.0–5.1.4 left behind when it issued a certificate (it had no
#   account, so it registered a second one). Both accounts are restored, the
#   ambiguity this creates for new issuance is reported, and each certificate
#   renews with its own account.
#
# Renewal must resolve each certificate's ACME server and account from its own
# renewal config, exactly as in production. Certbot treats `account` as set by
# the user whenever `server` is, and then ignores the renewal config's account
# and picks one by enumeration — which would hide the defect under test. So
# only containers that must *issue* get a cli.ini naming the Pebble server; the
# replacement containers' cli.ini only turns off Certbot's random renewal delay.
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
		in_c "$name" /bin/bash /usr/local/bin/certbot_renew.sh > "$WORK/renew-$name-$attempt.log" 2>&1 || status=$?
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

# $1 dir, then "id:host" pairs.
deployment() {
	local dir=$1 pair id host first=1
	shift
	mkdir -p "$dir/sites"
	{
		echo "{"
		for pair in "$@"; do
			id=${pair%%:*} host=${pair#*:}
			[ "$first" = 1 ] || echo ","
			first=0
			printf '  "%s": { "names": ["%s"], "mode": "letsencrypt", "email": "ops@example.test" }' "$id" "$host"
			printf 'server {\n\tinclude /etc/nginx/conf/%s.conf;\n\tserver_name %s;\n\tlocation / { return 200 "%s\\n"; }\n}\n' \
				"$id" "$host" "$id" > "$dir/sites/$id.conf"
		done
		echo "}"
	} > "$dir/config.json"
}
deployment "$WORK/a" main:main.example.test www:www.example.test
deployment "$WORK/b" api:api.example.test legacy:legacy.example.test
docker volume create "$VOL_A" >/dev/null
docker volume create "$VOL_B" >/dev/null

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
log "B: api under $ACC_B1, legacy under $ACC_B2; the backup holds both"

# ---- 2. replacement containers restore ---------------------------------------

log "Replacing both containers with $IMAGE on the same backup volumes"
replace_out "$A1"
replace_out "$B1"
A2="acctrestore-a2-${RUN_ID}" B2="acctrestore-b2-${RUN_ID}"
CURRENT=("$A2" "$B2")
start_site "$A2" "$IMAGE" "$VOL_A" "$WORK/a" renew
start_site "$B2" "$IMAGE" "$VOL_B" "$WORK/b" renew
wait_started "$A2"
wait_started "$B2"

for id in main www; do expect_log "$A2" "Certificate $id: installed from the Certbot backup" "$id was not installed from the backup"; done
for id in api legacy; do expect_log "$B2" "Certificate $id: installed from the Certbot backup" "$id was not installed from the backup"; done
[ "$(served_serial "$A2" main.example.test main)" = "$SERIAL_MAIN" ] || fail "$A2: main is not the restored certificate"
[ "$(served_serial "$A2" www.example.test www)" = "$SERIAL_WWW" ] || fail "$A2: www is not the restored certificate"
[ "$(served_serial "$B2" api.example.test api)" = "$SERIAL_API" ] || fail "$B2: api is not the restored certificate"
[ "$(served_serial "$B2" legacy.example.test legacy)" = "$SERIAL_LEGACY" ] || fail "$B2: legacy is not the restored certificate"
healthy "$A2"
healthy "$B2"

# ---- 3. renewal through the cron script -------------------------------------

log "Waiting until the certificates are due (≤ ${DUE_SECONDS}s left)"
wait_due "$A2" /etc/letsencrypt/live/main/cert.pem
renew_until "$A2" main www
grep -q "Certificates renewed; reloading nginx" "$RENEW_LOG" && grep -q "nginx reloaded after renewal" "$RENEW_LOG" \
	|| fail "$A2: certbot_renew.sh did not reload nginx after renewing"
wait_due "$B2" /etc/letsencrypt/live/api/cert.pem
renew_until "$B2" api legacy

for spec in "$A2 main main.example.test $SERIAL_MAIN" "$A2 www www.example.test $SERIAL_WWW" \
            "$B2 api api.example.test $SERIAL_API" "$B2 legacy legacy.example.test $SERIAL_LEGACY"; do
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
[ "$(renewal_account "$A2" main)" = "$ACC_A" ] && [ "$(renewal_account "$A2" www)" = "$ACC_A" ] \
	|| fail "$A2: renewal changed the account of main or www"
[ "$(renewal_account "$B2" api)" = "$ACC_B1" ] && [ "$(renewal_account "$B2" legacy)" = "$ACC_B2" ] \
	|| fail "$B2: renewal changed the account of api or legacy"
[ "$(account_ids "$A2")" = "$ACC_A " ] || fail "$A2: accounts changed to: $(account_ids "$A2")"
[ "$(account_ids "$B2")" = "$(printf '%s\n' "$ACC_B1" "$ACC_B2" | sort | tr '\n' ' ')" ] || fail "$B2: accounts changed to: $(account_ids "$B2")"
healthy "$A2"
healthy "$B2"
log "Renewed with the restored accounts; nginx serves the renewed certificates and the backup holds them"

# ---- 4. the restored accounts are Certbot's ----------------------------------
# Checked after the renewal so that an image without the fix fails on the
# renewal itself; so is what startup said about the accounts.

account_works "$A2" "$ACC_A"
account_works "$B2" "$ACC_B1"
account_works "$B2" "$ACC_B2"
expect_log "$A2" "ACME account $ACC_A \\(https://pebble:14000/dir\\) restored from the Certbot backup — used by: main, www" "no account-restore log line"
local_account_modes "$A2" "$ACC_A"
local_account_modes "$B2" "$ACC_B1"
local_account_modes "$B2" "$ACC_B2"
expect_log "$B2" "2 ACME accounts are now installed for https://pebble:14000/dir" "the two-account state was not reported"
reject_log "$A2" "ACME accounts are now installed" "a single restored account was reported as ambiguous"
reject_log "$A2" "ERROR" "startup logged an error"
in_c "$A2" test ! -e /etc/letsencrypt/.nginx-server-account-restore || fail "$A2: account staging left behind"

# ---- 5. a second replacement -------------------------------------------------

replace_out "$B2"
log "Replacing deployment A again"
RENEWED_MAIN=$(file_serial "$A2" /etc/letsencrypt/live/main/cert.pem)
replace_out "$A2"
A3="acctrestore-a3-${RUN_ID}"
CURRENT=("$A3")
start_site "$A3" "$IMAGE" "$VOL_A" "$WORK/a" renew
wait_started "$A3"
[ "$(served_serial "$A3" main.example.test main)" = "$RENEWED_MAIN" ] || fail "$A3: main is not the renewed certificate from the backup"
expect_log "$A3" "ACME account $ACC_A .* restored from the Certbot backup" "account not restored on the second replacement"
account_works "$A3" "$ACC_A"
healthy "$A3"

# ---- 6. a backup that genuinely lacks the account ----------------------------

log "Replacing deployment A with a backup that has no accounts"
replace_out "$A3"
docker run --rm ${PLATFORM:+--platform "$PLATFORM"} --entrypoint rm -v "$VOL_A:/home/letsencrypt" "$IMAGE" -rf /home/letsencrypt/accounts
A4="acctrestore-a4-${RUN_ID}"
CURRENT=("$A4")
start_site "$A4" "$IMAGE" "$VOL_A" "$WORK/a" renew
wait_started "$A4"
[ "$(served_serial "$A4" main.example.test main)" = "$RENEWED_MAIN" ] || fail "$A4: the certificate is not served without its account"
expect_log "$A4" "ACME account $ACC_A \\(https://pebble:14000/dir\\), used by main, www, is not available: .* the backup has no copy" "missing account not reported"
expect_log "$A4" "No replacement account is registered automatically" "missing-account guidance not logged"
expect_log "$A4" "Automatic renewal will fail for: main, www" "renewal reported as operational"
in_c "$A4" test ! -e /etc/letsencrypt/accounts || fail "$A4: an account was created although none could be restored"
healthy "$A4"

log "PASS"
