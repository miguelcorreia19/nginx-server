// Which ACME account a certificate is *requested* with.
//
// Renewal never comes through here: `certbot renew` uses the account recorded
// in each certificate's own renewal config, and nothing in this module touches
// renewal configs, the renew command, or any existing account.
//
// Why this exists. `certbot certonly` picks the account itself when it is not
// given one, and with two or more accounts for the same ACME server it cannot:
// verified against the pinned Certbot 5.10.0, a non-interactive run stops with
// "Please choose an account" before contacting the CA. Several accounts for one
// server are legitimate state — 5.1.5 restores every account an installed
// certificate renews with, and a container replaced under 4.0.0–5.1.4 that then
// issued a certificate registered a second one — so a new certificate could no
// longer be requested there at all.
//
// The rules, for the ACME server `certonly` would actually use:
//
//   replacing an existing lineage   its own account, when it belongs to that
//                                   server and can be loaded
//   "account" set in config.json    that account, or nothing at all: a
//                                   preference that is not usable on that
//                                   server stops the request; another account
//                                   is never substituted
//   no account on that server       none — Certbot registers one, exactly as
//                                   on a first start
//   exactly one account             that one
//   two or more accounts            none is chosen; the request is not made
//
// Ambiguity is never resolved by order, age or name. The chosen account is
// always passed explicitly (`--account`), so what Certbot uses is what was
// decided here.
//
// The server and the accounts come from certbot_account.py, which asks the
// pinned Certbot itself with the exact `certonly` arguments, so `--staging`
// and any `server` set in a cli.ini are applied by Certbot's own rules.

const fs = require("fs");
const path = require("path");

const { commandSafe } = require("../utils.js");
const { certonlyArgs } = require("./manage_certs.js");
const { LETSENCRYPT_DIR } = require("./lineage_files.js");

const PROBE = path.join(__dirname, "certbot_account.py");

// Ask Certbot which server `certonly` would use for this site, and which
// accounts it can load there. Throws when the answer cannot be obtained.
const probeAccounts = async (id) => {
  let output;
  try {
    output = await commandSafe("python3", [PROBE, "--", ...certonlyArgs(id)]);
  } catch (err) {
    throw new Error(`could not ask Certbot which ACME account to use (${err.error || err.message || err})`);
  }
  let result;
  try {
    result = JSON.parse(String(output || "").trim());
  } catch (_) {
    throw new Error("could not ask Certbot which ACME account to use (unreadable answer)");
  }
  if (result.error) {
    throw new Error(`Certbot refused the issuance settings: ${result.detail || result.error}`);
  }
  if (typeof result.server !== "string" || !Array.isArray(result.accounts) || !Array.isArray(result.unusable)) {
    throw new Error("could not ask Certbot which ACME account to use (unexpected answer)");
  }
  return result;
};

exports.probeAccounts = probeAccounts;

// Server directories, under the accounts tree, that hold an account named
// `account` — used only to say *where* a preferred account lives when it is
// not on the server a request goes to. Directory names only; nothing is read.
const serversHoldingAccount = (account, root = LETSENCRYPT_DIR) => {
  const base = path.join(root, "accounts");
  const found = [];
  const walk = (dir, depth) => {
    let entries;
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch (_) {
      return;
    }
    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      const full = path.join(dir, entry.name);
      if (entry.name === account && depth > 0) {
        found.push(path.relative(base, dir));
        continue;
      }
      if (depth < 4) walk(full, depth + 1);
    }
  };
  walk(base, 0);
  return found.sort();
};

exports.serversHoldingAccount = serversHoldingAccount;

// The decision itself: pure, so every rule above is tested directly.
//
//   probe       { server, accounts: [ids Certbot can load], unusable: [{ id, error }] }
//   preference  the entry's "account", if set (already validated in shape)
//   lineage     { account, server } of the lineage being replaced, if any
//   elsewhere   where else the preferred account exists (diagnostics only)
//
// Returns { ok: true, account: <id> | null, source, note? } or
// { ok: false, reason, message }. account null means "let Certbot register".
const decideAccount = ({ probe, preference, lineage, elsewhere = [] }) => {
  const { server, accounts, unusable } = probe;
  let note;

  if (lineage && lineage.account) {
    if (lineage.server === server && accounts.includes(lineage.account)) {
      return { ok: true, account: lineage.account, source: "lineage" };
    }
    note = lineage.server !== server
      ? `its current certificate was issued by ${lineage.server || "an unknown server"}, not ${server}, so its account ${lineage.account} does not apply`
      : `its current account ${lineage.account} is not available on ${server}`;
  }

  if (preference) {
    if (accounts.includes(preference)) return { ok: true, account: preference, source: "preference", note };
    const broken = unusable.find((entry) => entry.id === preference);
    const where = broken
      ? `its files for ${server} cannot be loaded (${broken.error})`
      : elsewhere.length > 0
        ? `it belongs to a different ACME server (accounts/${elsewhere.join(", accounts/")}), not ${server}`
        : `no such account exists for ${server}`;
    return {
      ok: false,
      reason: "preferred-account-unavailable",
      message: `config.json selects ACME account ${preference}, but ${where}. No other account is used in its place.` +
        ` ${available(server, accounts)}`,
      note,
    };
  }

  if (accounts.length === 0) return { ok: true, account: null, source: "register", note };
  if (accounts.length === 1) return { ok: true, account: accounts[0], source: "single", note };

  return {
    ok: false,
    reason: "ambiguous",
    message: `${accounts.length} ACME accounts exist for ${server} (${accounts.join(", ")}) and config.json does not say which one to use,` +
      ` so no certificate was requested. Set "account" on this entry to one of them.`,
    note,
  };
};

const available = (server, accounts) =>
  accounts.length === 0
    ? `No usable account exists for ${server}: remove "account" to let Certbot register one.`
    : `Usable accounts for ${server}: ${accounts.join(", ")}.`;

exports.decideAccount = decideAccount;

// Choose the account for requesting certificate `id`. Never throws: an answer
// that cannot be obtained is a decision not to request.
exports.selectIssuanceAccount = async (id, { preference, lineage, root } = {}) => {
  let probe;
  try {
    probe = await probeAccounts(id);
  } catch (err) {
    return { ok: false, reason: "probe-failed", message: `${err.message}, so no certificate was requested.` };
  }
  const elsewhere = preference && !probe.accounts.includes(preference) ? serversHoldingAccount(preference, root) : [];
  return { ...decideAccount({ probe, preference, lineage, elsewhere }), server: probe.server };
};
