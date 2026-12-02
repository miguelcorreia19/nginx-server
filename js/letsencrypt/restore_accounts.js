// Restore the ACME accounts the installed certificates were issued under.
//
// Certbot renews a certificate with the account its renewal config names:
//
//   [renewalparams]
//   account = 384619dec544b70532cdf52d7dd7bc81
//   server = https://acme-v02.api.letsencrypt.org/directory
//
// and loads it from <config-dir>/accounts/<server netloc><server path>/<id>/.
// Without that directory every renewal of the certificate fails — verified
// against the pinned Certbot 5.10: "Account at /etc/letsencrypt/accounts/…/<id>
// does not exist" (AccountNotFound) — even though the certificate itself is
// installed and served. The backup has always held accounts/ (backupCertbotState
// copies it with every other non-lineage entry), but the per-lineage recovery
// that replaced the bulk restore in 4.0.0 installs only renewal/<id>.conf,
// live/<id> and archive/<id>. A replacement container therefore served its
// restored certificates and could never renew them.
//
// What is restored, and what deliberately is not:
//
//   - every account that the renewal config of an installed, configured
//     certificate references, when it is missing locally and the backup holds
//     a usable copy of it — that is the state renewal needs;
//   - nothing else. An account no installed certificate uses is not restored,
//     because Certbot cannot choose between several accounts of one server
//     non-interactively: verified against 5.10, `certbot certonly` then fails
//     with "Please choose an account", which would stop new certificates from
//     being issued. A backup written after a replacement container of an
//     earlier release registered a second account holds exactly such extras.
//
// Nothing here registers an account, accepts terms of service, or edits a
// renewal config. An account that cannot be restored is reported, and the
// certificate stays installed and served.
//
// Restoring an account is all-or-nothing: its three files are staged in a
// private directory under /etc/letsencrypt and moved into place with a single
// rename, so Certbot never sees a partial account. Staging is kept outside
// accounts/ on purpose — Certbot loads every directory in a server's account
// directory, so a staged copy there would read as a second account.
//
// Runs during startup only, before cron is started, so no Certbot process can
// be using the accounts tree at the same time.

const fs = require("fs");
const path = require("path");

const { LETSENCRYPT_DIR, exists, removeIfPresent } = require("./lineage_files.js");
const { certbotBackupEnabled } = require("./utils.js");

// The three files Certbot's AccountFileStorage reads and writes, with the modes
// it gives them (private_key.json is opened with chmod 0400; the other two are
// written with a plain open under the default umask). Only these are copied, so
// nothing else that may sit in a backup's account directory comes along.
const ACCOUNT_FILES = [
  { name: "private_key.json", mode: 0o400 },
  { name: "regr.json", mode: 0o644 },
  { name: "meta.json", mode: 0o644 },
];

// Certbot creates every directory of the accounts tree with mode 0700.
const DIR_MODE = 0o700;

// Each file is a few KiB; anything far larger is not an account file.
const MAX_ACCOUNT_FILE_BYTES = 1024 * 1024;

const STAGING_DIR = ".nginx-server-account-restore";

// Certbot account IDs are the hex MD5 of the account public key. Accepted a
// little more broadly than that, but never anything that could act as a path:
// no separator, no leading dot, so "." and ".." are impossible.
const ACCOUNT_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;

// `account` and `server` from a renewal config's [renewalparams] section. Keys
// inside subsections such as [[webroot_map]] are not read. Values are taken
// as Certbot writes them; a pair of surrounding quotes is removed.
const readRenewalAccount = (content) => {
  const found = {};
  let inParams = false;
  for (const raw of String(content).split("\n")) {
    const line = raw.trim();
    if (line.startsWith("[")) {
      inParams = line === "[renewalparams]";
      continue;
    }
    if (!inParams) continue;
    const match = line.match(/^(account|server)\s*=\s*(.*)$/);
    if (!match) continue;
    let value = match[2].trim();
    if (value.length >= 2 && (value[0] === '"' || value[0] === "'") && value.endsWith(value[0])) {
      value = value.slice(1, -1);
    }
    found[match[1]] = value;
  }
  return { account: found.account || null, server: found.server || null };
};

// Where Certbot keeps the accounts of one ACME server, relative to accounts/:
// its `server_path`, the URL's netloc followed by its path, exactly as
// urlparse() returns them (verified in Certbot 5.10's configuration.py — no
// normalisation on Linux). https://acme-v02.api.letsencrypt.org/directory ->
// acme-v02.api.letsencrypt.org/directory.
//
// Returned as path segments. Anything that could leave the accounts tree, or
// that urlparse would split differently (credentials, query, fragment, ";"
// parameters), is refused rather than interpreted.
const accountServerSegments = (server) => {
  const match = /^https?:\/\/([^/?#;@\s\\]+)(\/[^?#;\s\\]*)?$/i.exec(String(server || ""));
  if (!match) throw new Error(`unsupported ACME server URL "${server}"`);
  const segments = `${match[1]}${match[2] || ""}`.split("/").filter((segment) => segment !== "");
  if (segments.some((segment) => segment === "." || segment === "..")) {
    throw new Error(`unsupported ACME server URL "${server}"`);
  }
  return segments;
};

const lstat = (p) => fs.lstatSync(p, { throwIfNoEntry: false });

// Is a local account complete enough for Certbot to load? Local state is
// Certbot's own, so it is read the way Certbot reads it (following links).
const inspectLocalAccount = (dir) => {
  if (!exists(dir)) return { state: "absent" };
  let stat;
  try {
    stat = fs.statSync(dir);
  } catch (err) {
    return { state: "unusable", detail: `${dir} cannot be read (${err.code || err.message})` };
  }
  if (!stat.isDirectory()) return { state: "unusable", detail: `${dir} is not a directory` };
  const missing = ACCOUNT_FILES
    .map(({ name }) => name)
    .filter((name) => {
      const file = fs.statSync(path.join(dir, name), { throwIfNoEntry: false });
      return !file || !file.isFile();
    });
  return missing.length > 0
    ? { state: "unusable", detail: `${dir} exists but lacks ${missing.join(", ")}` }
    : { state: "present" };
};

class InvalidBackupAccount extends Error {}

const plainObject = (value) => value !== null && typeof value === "object" && !Array.isArray(value);

// Shape checks only; Certbot remains the authority on whether an account works.
// Contents never appear in a message: private_key.json is the account key.
const ACCOUNT_SHAPE = {
  "private_key.json": (json) => plainObject(json) && typeof json.kty === "string" && typeof json.d === "string",
  "regr.json": (json) => plainObject(json) && typeof json.uri === "string",
  "meta.json": (json) => plainObject(json),
};

// Read one account out of the backup without following a single link: every
// directory from <backup>/accounts down to the account itself must be a real
// directory, and each file is opened with O_NOFOLLOW and must be a regular
// file. Returns null when the backup has no such account at all.
const readBackupAccount = (backupPath, segments, account) => {
  let dir = backupPath;
  for (const segment of ["accounts", ...segments, account]) {
    dir = path.join(dir, segment);
    const stat = lstat(dir);
    if (!stat) return null;
    if (stat.isSymbolicLink()) throw new InvalidBackupAccount(`${dir} is a symbolic link, which is not followed`);
    if (!stat.isDirectory()) throw new InvalidBackupAccount(`${dir} is not a directory`);
  }

  const files = new Map();
  for (const { name } of ACCOUNT_FILES) {
    const file = path.join(dir, name);
    let fd;
    try {
      fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
    } catch (err) {
      if (err.code === "ENOENT") throw new InvalidBackupAccount(`${dir} is incomplete: ${name} is missing`);
      if (err.code === "ELOOP") throw new InvalidBackupAccount(`${file} is a symbolic link, which is not followed`);
      throw new InvalidBackupAccount(`${file} cannot be read (${err.code || err.message})`);
    }
    let data;
    try {
      const stat = fs.fstatSync(fd);
      if (!stat.isFile()) throw new InvalidBackupAccount(`${file} is not a regular file`);
      if (stat.size > MAX_ACCOUNT_FILE_BYTES) throw new InvalidBackupAccount(`${file} is too large to be an account file`);
      data = fs.readFileSync(fd);
    } finally {
      fs.closeSync(fd);
    }
    let json;
    try {
      json = JSON.parse(data.toString("utf8"));
    } catch (_) {
      throw new InvalidBackupAccount(`${file} is not valid JSON`);
    }
    if (!ACCOUNT_SHAPE[name](json)) throw new InvalidBackupAccount(`${file} does not hold Certbot account data`);
    files.set(name, data);
  }
  return files;
};

// Create the destination's parent directories that do not exist yet, with
// Certbot's mode, and refuse any existing one that is not a real directory.
const ensureParentDirs = (root, segments) => {
  let dir = root;
  for (const segment of ["accounts", ...segments]) {
    dir = path.join(dir, segment);
    const stat = lstat(dir);
    if (!stat) {
      fs.mkdirSync(dir, { mode: DIR_MODE });
    } else if (stat.isSymbolicLink() || !stat.isDirectory()) {
      throw new Error(`${dir} is not a plain directory`);
    }
  }
  return dir;
};

const stagingRoot = (root) => path.join(root, STAGING_DIR);

// Install one account: stage its files with explicit modes, then a single
// rename makes it visible. A failure removes the staged copy again, so the
// account is either fully present or not present at all.
const installAccount = (root, segments, account, files) => {
  const parent = ensureParentDirs(root, segments);
  const dest = path.join(parent, account);

  const stagingParent = stagingRoot(root);
  const stat = lstat(stagingParent);
  if (!stat) fs.mkdirSync(stagingParent, { mode: DIR_MODE });
  else if (stat.isSymbolicLink() || !stat.isDirectory()) throw new Error(`${stagingParent} is not a plain directory`);

  const staged = fs.mkdtempSync(path.join(stagingParent, `${account}-`));
  try {
    fs.chmodSync(staged, DIR_MODE);
    for (const { name, mode } of ACCOUNT_FILES) {
      const file = path.join(staged, name);
      // `wx` fails rather than writing through anything already at the path.
      fs.writeFileSync(file, files.get(name), { mode, flag: "wx" });
      // Exact mode, whatever the process umask.
      fs.chmodSync(file, mode);
    }
    if (exists(dest)) throw new Error(`${dest} appeared while the account was being restored`);
    fs.renameSync(staged, dest);
  } catch (err) {
    removeIfPresent(staged);
    throw err;
  } finally {
    try { fs.rmdirSync(stagingParent); } catch (_) { /* not empty or already gone */ }
  }
  return dest;
};

// A staged copy left behind by a restore that was interrupted before its
// rename. It was never visible to Certbot, so removing it is always safe — and
// necessary, since it holds a copy of an account key.
const discardInterruptedAccountRestores = (overrides = {}) => {
  const dir = stagingRoot(overrides.letsencryptDir || LETSENCRYPT_DIR);
  if (!exists(dir)) return false;
  removeIfPresent(dir);
  return true;
};

const describeAccountDir = (root, segments, account) => path.join(root, "accounts", ...segments, account);

// Number of accounts Certbot would find for one server: every entry of its
// account directory is a candidate.
const countLocalAccounts = (root, segments) => {
  try {
    return fs.readdirSync(path.join(root, "accounts", ...segments)).length;
  } catch (_) {
    return 0;
  }
};

// Make sure every account the given certificates renew with is present.
//
// `ids` are cert-names whose renewal config is installed at
// <letsencryptDir>/renewal/<id>.conf. Never throws: every outcome is returned,
// grouped by account, for the caller to report.
//
//   present     already installed and complete — nothing done
//   restored    installed from the backup
//   missing     neither installed nor in the backup (or backup use is off)
//   unusable    a copy exists but cannot be used; nothing was changed
//   unknown     the renewal config does not say which account it uses
//
// Restoring from the backup follows CERTBOT_BACKUP like every other use of the
// backup; with it off, missing accounts are still detected and reported.
const restoreLineageAccounts = (ids, overrides = {}) => {
  const root = overrides.letsencryptDir || LETSENCRYPT_DIR;
  const backupPath = "backupPath" in overrides ? overrides.backupPath : process.env.CERTBOT_BACKUP_PATH;
  const backupEnabled = "backupEnabled" in overrides ? overrides.backupEnabled : certbotBackupEnabled();
  const useBackup = backupEnabled && !!backupPath;

  const result = { accounts: [], unknown: [], ambiguous: [], discardedStaging: false };

  try {
    result.discardedStaging = discardInterruptedAccountRestores({ letsencryptDir: root });
  } catch (err) {
    result.stagingError = `could not remove ${stagingRoot(root)} (${err.message})`;
  }

  const byAccount = new Map();
  for (const id of ids) {
    const renewalPath = path.join(root, "renewal", `${id}.conf`);
    let reference;
    try {
      reference = readRenewalAccount(fs.readFileSync(renewalPath, "utf8"));
    } catch (err) {
      result.unknown.push({ id, detail: `${renewalPath} cannot be read (${err.code || err.message})` });
      continue;
    }
    const { account, server } = reference;
    if (!account || !server) {
      result.unknown.push({ id, detail: `${renewalPath} names no ${!account ? "account" : "server"}` });
      continue;
    }
    if (!ACCOUNT_ID.test(account)) {
      result.unknown.push({ id, detail: `${renewalPath} names an unsupported account identifier` });
      continue;
    }
    let segments;
    try {
      segments = accountServerSegments(server);
    } catch (err) {
      result.unknown.push({ id, detail: `${renewalPath}: ${err.message}` });
      continue;
    }

    const key = [...segments, account].join("/");
    if (!byAccount.has(key)) byAccount.set(key, { account, server, segments, ids: [] });
    byAccount.get(key).ids.push(id);
  }

  const restoredServers = new Map();
  for (const entry of byAccount.values()) {
    const { account, server, segments, ids: lineageIds } = entry;
    const dir = describeAccountDir(root, segments, account);
    const outcome = { account, server, ids: lineageIds, path: dir };
    result.accounts.push(outcome);

    try {
      const local = inspectLocalAccount(dir);
      if (local.state === "present") {
        outcome.action = "present";
        continue;
      }
      if (local.state === "unusable") {
        outcome.action = "unusable";
        outcome.detail = `${local.detail}; it was left untouched`;
        continue;
      }

      if (!useBackup) {
        outcome.action = "missing";
        outcome.detail = backupEnabled
          ? `${dir} does not exist and no backup path is configured`
          : `${dir} does not exist and certificate backup (CERTBOT_BACKUP) is disabled`;
        continue;
      }

      const backupDir = describeAccountDir(backupPath, segments, account);
      const files = readBackupAccount(backupPath, segments, account);
      if (!files) {
        outcome.action = "missing";
        outcome.detail = `${dir} does not exist and the backup has no copy at ${backupDir}`;
        continue;
      }

      installAccount(root, segments, account, files);
      outcome.action = "restored";
      outcome.source = backupDir;
      restoredServers.set(segments.join("/"), { server, segments });
    } catch (err) {
      outcome.action = "unusable";
      outcome.detail = err instanceof InvalidBackupAccount
        ? `the backup copy is not usable: ${err.message}`
        : `restoring it failed: ${err.message}`;
    }
  }

  for (const { server, segments } of restoredServers.values()) {
    const count = countLocalAccounts(root, segments);
    if (count > 1) result.ambiguous.push({ server, count });
  }

  return result;
};

module.exports = {
  readRenewalAccount,
  accountServerSegments,
  restoreLineageAccounts,
  discardInterruptedAccountRestores,
  ACCOUNT_FILES,
  STAGING_DIR,
};
