// restoreLineageAccounts() — putting back the ACME accounts that installed
// certificates renew with.
//
// The defect this guards against: from 4.0.0 to 5.1.4 a replacement container
// installed each certificate from CERTBOT_BACKUP_PATH (renewal/<id>.conf, live/
// and archive/) but never the account its renewal config names, although the
// backup held it. Certbot then failed every renewal with "Account at
// /etc/letsencrypt/accounts/<server>/<id> does not exist" while the certificate
// was still being served — until it expired.
//
// Pure filesystem tests on real temp trees: real renames, real symlinks, real
// modes. The Certbot side (that a restored account really renews) is covered
// end to end against a Pebble test CA by
// tests/integration/letsencrypt-account-restore.sh.

const fs = require('fs');
const os = require('os');
const path = require('path');

const {
  readRenewalAccount,
  accountServerSegments,
  restoreLineageAccounts,
  discardInterruptedAccountRestores,
  STAGING_DIR,
} = require('../letsencrypt/restore_accounts.js');
const { backupCertbotState } = require('../letsencrypt/utils.js');

const PROD = 'https://acme-v02.api.letsencrypt.org/directory';
const PROD_DIR = ['acme-v02.api.letsencrypt.org', 'directory'];
const STAGING = 'https://acme-staging-v02.api.letsencrypt.org/directory';
const STAGING_DIR_SEGMENTS = ['acme-staging-v02.api.letsencrypt.org', 'directory'];
const PEBBLE = 'https://pebble:14000/dir';
const PEBBLE_DIR = ['pebble:14000', 'dir'];

const ACC1 = '384619dec544b70532cdf52d7dd7bc81';
const ACC2 = '09701cb653cbd20d436ead9fb56aa711';

let tmp, root, backup;

beforeEach(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'restore-accounts-'));
  root = path.join(tmp, 'letsencrypt');
  backup = path.join(tmp, 'backup');
  fs.mkdirSync(path.join(root, 'renewal'), { recursive: true });
  fs.mkdirSync(backup, { recursive: true });
  jest.spyOn(console, 'log').mockImplementation(() => {});
  jest.spyOn(console, 'warn').mockImplementation(() => {});
});

afterEach(() => {
  // A restored private_key.json is 0400 and its directory 0700; make sure the
  // tree can be removed whatever a test left behind.
  for (const p of walk(tmp)) {
    try { fs.chmodSync(p, 0o700); } catch (_) {}
  }
  fs.rmSync(tmp, { recursive: true, force: true });
  jest.restoreAllMocks();
});

function walk(dir) {
  const out = [dir];
  let entries = [];
  try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch (_) { return out; }
  for (const entry of entries) {
    const p = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...walk(p));
  }
  return out;
}

const opts = (extra = {}) => ({ letsencryptDir: root, backupPath: backup, backupEnabled: true, ...extra });
const run = (ids, extra = {}) => restoreLineageAccounts(ids, opts(extra));

// The renewal config Certbot 5.10 writes, transcribed from a lineage issued by
// the image against Pebble and then migrated to webroot by this project.
const renewalConf = (id, { account = ACC1, server = PEBBLE } = {}) => [
  '# renew_before_expiry = 30 days',
  'version = 5.10.0',
  `archive_dir = /etc/letsencrypt/archive/${id}`,
  `cert = /etc/letsencrypt/live/${id}/cert.pem`,
  `privkey = /etc/letsencrypt/live/${id}/privkey.pem`,
  `chain = /etc/letsencrypt/live/${id}/chain.pem`,
  `fullchain = /etc/letsencrypt/live/${id}/fullchain.pem`,
  '',
  '# Options used in the renewal process',
  '[renewalparams]',
  ...(account === null ? [] : [`account = ${account}`]),
  ...(server === null ? [] : [`server = ${server}`]),
  'authenticator = webroot',
  'webroot_path = /var/www/certbot,',
  'key_type = ecdsa',
  '[[webroot_map]]',
  `${id}.example.test = /var/www/certbot`,
  '',
].join('\n');

const installRenewal = (id, ref) => fs.writeFileSync(path.join(root, 'renewal', `${id}.conf`), renewalConf(id, ref));

// An account directory shaped like Certbot's AccountFileStorage output. The key
// is a JWK with a private component; `marker` makes copies distinguishable.
const accountFiles = (marker) => ({
  'private_key.json': JSON.stringify({ kty: 'EC', crv: 'P-256', x: 'x', y: 'y', d: `secret-${marker}` }),
  'regr.json': JSON.stringify({ body: {}, uri: `https://pebble:14000/my-account/${marker}` }),
  'meta.json': JSON.stringify({ creation_dt: '2026-12-02T18:05:21Z', creation_host: marker, register_to_eff: null }),
});

const writeAccount = (base, segments, id, marker = id, { modes = true } = {}) => {
  const dir = path.join(base, 'accounts', ...segments, id);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  for (const [name, content] of Object.entries(accountFiles(marker))) {
    fs.writeFileSync(path.join(dir, name), content);
    if (modes) fs.chmodSync(path.join(dir, name), name === 'private_key.json' ? 0o400 : 0o644);
  }
  return dir;
};

const localAccount = (segments, id) => path.join(root, 'accounts', ...segments, id);
const mode = (p) => fs.lstatSync(p).mode & 0o777;
const read = (p) => fs.readFileSync(p, 'utf8');
const staging = () => path.join(root, STAGING_DIR);

// ──────────────────────────────────────────────
//  Reading the account a lineage renews with
// ──────────────────────────────────────────────
describe('readRenewalAccount', () => {
  it('reads account and server from [renewalparams]', () => {
    expect(readRenewalAccount(renewalConf('main'))).toEqual({ account: ACC1, server: PEBBLE });
  });

  it('ignores keys outside [renewalparams], including [[webroot_map]] entries', () => {
    const content = [
      'account = top-level-is-not-renewalparams',
      '[renewalparams]',
      `server = ${PROD}`,
      '[[webroot_map]]',
      'account = /var/www/certbot',
    ].join('\n');
    expect(readRenewalAccount(content)).toEqual({ account: null, server: PROD });
  });

  it('accepts a quoted value', () => {
    expect(readRenewalAccount(`[renewalparams]\naccount = "${ACC1}"\nserver = '${PROD}'\n`))
      .toEqual({ account: ACC1, server: PROD });
  });

  it('reports absent keys as null', () => {
    expect(readRenewalAccount('version = 5.10.0\n')).toEqual({ account: null, server: null });
  });
});

describe('accountServerSegments — Certbot\'s server_path', () => {
  it.each([
    [PROD, PROD_DIR],
    [STAGING, STAGING_DIR_SEGMENTS],
    [PEBBLE, PEBBLE_DIR],
    ['https://acme.example.test:443/acme/directory/', ['acme.example.test:443', 'acme', 'directory']],
    ['https://acme.example.test', ['acme.example.test']],
  ])('%s', (url, segments) => {
    expect(accountServerSegments(url)).toEqual(segments);
  });

  it.each([
    'https://acme.example.test/../../../etc',
    'https://acme.example.test/./dir',
    'https://user:pass@acme.example.test/dir',
    'https://acme.example.test/dir?x=1',
    'https://acme.example.test/dir#frag',
    'https://acme.example.test/dir;params',
    'ftp://acme.example.test/dir',
    '',
    undefined,
  ])('refuses %s', (url) => {
    expect(() => accountServerSegments(url)).toThrow(/unsupported ACME server URL/);
  });
});

// ──────────────────────────────────────────────
//  Restoring
// ──────────────────────────────────────────────
describe('restoring the account a certificate renews with', () => {
  it('restores a referenced account that is missing locally', () => {
    installRenewal('main');
    const source = writeAccount(backup, PEBBLE_DIR, ACC1, 'original');

    const result = run(['main']);

    expect(result.accounts).toEqual([
      expect.objectContaining({ account: ACC1, server: PEBBLE, ids: ['main'], action: 'restored', source }),
    ]);
    const dest = localAccount(PEBBLE_DIR, ACC1);
    for (const name of ['private_key.json', 'regr.json', 'meta.json']) {
      expect(read(path.join(dest, name))).toBe(read(path.join(source, name)));
    }
    expect(result.unknown).toEqual([]);
    expect(result.ambiguous).toEqual([]);
  });

  it('gives the restored files Certbot\'s own modes, owned by the restoring user', () => {
    installRenewal('main');
    writeAccount(backup, PEBBLE_DIR, ACC1);

    run(['main']);

    const dest = localAccount(PEBBLE_DIR, ACC1);
    expect(mode(path.join(root, 'accounts'))).toBe(0o700);
    expect(mode(path.join(root, 'accounts', 'pebble:14000'))).toBe(0o700);
    expect(mode(path.join(root, 'accounts', 'pebble:14000', 'dir'))).toBe(0o700);
    expect(mode(dest)).toBe(0o700);
    expect(mode(path.join(dest, 'private_key.json'))).toBe(0o400);
    expect(mode(path.join(dest, 'regr.json'))).toBe(0o644);
    expect(mode(path.join(dest, 'meta.json'))).toBe(0o644);
    for (const name of ['private_key.json', 'regr.json', 'meta.json']) {
      expect(fs.statSync(path.join(dest, name)).uid).toBe(process.getuid());
    }
  });

  it('does not carry over loose modes from the backup', () => {
    installRenewal('main');
    const source = writeAccount(backup, PEBBLE_DIR, ACC1, ACC1, { modes: false });
    fs.chmodSync(source, 0o777);
    fs.chmodSync(path.join(source, 'private_key.json'), 0o666);

    run(['main']);

    const dest = localAccount(PEBBLE_DIR, ACC1);
    expect(mode(dest)).toBe(0o700);
    expect(mode(path.join(dest, 'private_key.json'))).toBe(0o400);
  });

  it('copies only the three account files', () => {
    installRenewal('main');
    const source = writeAccount(backup, PEBBLE_DIR, ACC1);
    fs.writeFileSync(path.join(source, 'unexpected.sh'), 'echo hi\n');

    run(['main']);

    expect(fs.readdirSync(localAccount(PEBBLE_DIR, ACC1)).sort()).toEqual(['meta.json', 'private_key.json', 'regr.json']);
  });

  it('fills a server directory that exists but is empty — what a failed renewal leaves behind', () => {
    // Certbot's AccountFileStorage creates accounts/<server>/ before it fails
    // with AccountNotFound, so this is the state after one broken renewal run.
    installRenewal('main');
    fs.mkdirSync(path.join(root, 'accounts', ...PEBBLE_DIR), { recursive: true, mode: 0o700 });
    writeAccount(backup, PEBBLE_DIR, ACC1);

    expect(run(['main']).accounts[0].action).toBe('restored');
    expect(fs.existsSync(path.join(localAccount(PEBBLE_DIR, ACC1), 'private_key.json'))).toBe(true);
  });

  it('leaves no staging directory behind', () => {
    installRenewal('main');
    writeAccount(backup, PEBBLE_DIR, ACC1);

    run(['main']);

    expect(fs.existsSync(staging())).toBe(false);
    expect(fs.readdirSync(root).sort()).toEqual(['accounts', 'renewal']);
  });

  it('is idempotent: a second run finds the account present and changes nothing', () => {
    installRenewal('main');
    writeAccount(backup, PEBBLE_DIR, ACC1);
    run(['main']);
    const dest = localAccount(PEBBLE_DIR, ACC1);
    const before = fs.statSync(path.join(dest, 'private_key.json')).mtimeMs;

    const second = run(['main']);

    expect(second.accounts[0].action).toBe('present');
    expect(fs.statSync(path.join(dest, 'private_key.json')).mtimeMs).toBe(before);
  });
});

describe('an account that is already installed', () => {
  it('is never overwritten, even when the backup holds different content', () => {
    installRenewal('main');
    writeAccount(root, PEBBLE_DIR, ACC1, 'local');
    writeAccount(backup, PEBBLE_DIR, ACC1, 'backup');

    const result = run(['main']);

    expect(result.accounts[0].action).toBe('present');
    expect(read(path.join(localAccount(PEBBLE_DIR, ACC1), 'meta.json'))).toContain('"local"');
  });

  it('is reported, and left untouched, when it is incomplete', () => {
    installRenewal('main');
    const local = writeAccount(root, PEBBLE_DIR, ACC1, 'local');
    fs.unlinkSync(path.join(local, 'regr.json'));
    writeAccount(backup, PEBBLE_DIR, ACC1, 'backup');

    const result = run(['main']);

    expect(result.accounts[0]).toEqual(expect.objectContaining({ action: 'unusable' }));
    expect(result.accounts[0].detail).toMatch(/lacks regr\.json; it was left untouched/);
    expect(fs.readdirSync(local).sort()).toEqual(['meta.json', 'private_key.json']);
    expect(read(path.join(local, 'meta.json'))).toContain('"local"');
  });
});

describe('several certificates and accounts', () => {
  it('restores the account once when several certificates share it', () => {
    installRenewal('main');
    installRenewal('www');
    writeAccount(backup, PEBBLE_DIR, ACC1);

    const result = run(['main', 'www']);

    expect(result.accounts).toEqual([expect.objectContaining({ account: ACC1, ids: ['main', 'www'], action: 'restored' })]);
    expect(result.ambiguous).toEqual([]);
  });

  it('restores every referenced account, and reports a server that now has more than one', () => {
    // The backup a replacement container of 4.0.0–5.1.4 leaves behind when it
    // issues a new certificate: the original account for the old lineage, a
    // newly registered one for the new lineage.
    installRenewal('main', { account: ACC1 });
    installRenewal('api', { account: ACC2 });
    writeAccount(backup, PEBBLE_DIR, ACC1);
    writeAccount(backup, PEBBLE_DIR, ACC2);

    const result = run(['main', 'api']);

    expect(result.accounts.map(({ account, action }) => [account, action])).toEqual([[ACC1, 'restored'], [ACC2, 'restored']]);
    expect(fs.readdirSync(path.join(root, 'accounts', ...PEBBLE_DIR)).sort()).toEqual([ACC2, ACC1].sort());
    expect(result.ambiguous).toEqual([{ server: PEBBLE, count: 2 }]);
  });

  it('keeps production and staging accounts apart, each under its own server', () => {
    installRenewal('main', { account: ACC1, server: PROD });
    installRenewal('test', { account: ACC2, server: STAGING });
    writeAccount(backup, PROD_DIR, ACC1);
    writeAccount(backup, STAGING_DIR_SEGMENTS, ACC2);

    const result = run(['main', 'test']);

    expect(result.accounts.map(({ action }) => action)).toEqual(['restored', 'restored']);
    expect(fs.existsSync(localAccount(PROD_DIR, ACC1))).toBe(true);
    expect(fs.existsSync(localAccount(STAGING_DIR_SEGMENTS, ACC2))).toBe(true);
    expect(fs.existsSync(localAccount(PROD_DIR, ACC2))).toBe(false);
    expect(result.ambiguous).toEqual([]);
  });

  it('does not restore an account no installed certificate references', () => {
    installRenewal('main', { account: ACC1 });
    writeAccount(backup, PEBBLE_DIR, ACC1);
    writeAccount(backup, PEBBLE_DIR, ACC2);

    run(['main']);

    expect(fs.readdirSync(path.join(root, 'accounts', ...PEBBLE_DIR))).toEqual([ACC1]);
  });

  it('only looks at the certificates it is given', () => {
    installRenewal('main', { account: ACC1 });
    installRenewal('removed', { account: ACC2 });
    writeAccount(backup, PEBBLE_DIR, ACC1);
    writeAccount(backup, PEBBLE_DIR, ACC2);

    run(['main']);

    expect(fs.existsSync(localAccount(PEBBLE_DIR, ACC2))).toBe(false);
  });
});

// ──────────────────────────────────────────────
//  Backups written by the image itself
// ──────────────────────────────────────────────
describe('backups written by backupCertbotState', () => {
  // The writer has copied accounts/ with every other non-lineage entry since
  // the first release with backups, so a backup from any supported version —
  // including 4.0.0–5.1.4, whose restore ignored it — has this layout.
  it('round-trips: back up a Certbot tree, restore its account into an empty one', async () => {
    const original = path.join(tmp, 'original');
    fs.mkdirSync(path.join(original, 'renewal'), { recursive: true });
    fs.writeFileSync(path.join(original, 'renewal', 'main.conf'), renewalConf('main'));
    const account = writeAccount(original, PEBBLE_DIR, ACC1, 'original');

    await backupCertbotState({ sourceDir: original, backupPath: backup });
    expect(mode(path.join(backup, 'accounts'))).toBe(0o700);
    expect(mode(path.join(backup, 'accounts', ...PEBBLE_DIR, ACC1, 'private_key.json'))).toBe(0o400);

    installRenewal('main');
    const result = run(['main']);

    expect(result.accounts[0].action).toBe('restored');
    for (const name of ['private_key.json', 'regr.json', 'meta.json']) {
      expect(read(path.join(localAccount(PEBBLE_DIR, ACC1), name))).toBe(read(path.join(account, name)));
    }
  });

  it('keeps the accounts in the backup when protected lineages are skipped', async () => {
    const original = path.join(tmp, 'original');
    fs.mkdirSync(path.join(original, 'renewal'), { recursive: true });
    fs.writeFileSync(path.join(original, 'renewal', 'main.conf'), renewalConf('main'));
    writeAccount(original, PEBBLE_DIR, ACC1);

    await backupCertbotState({ sourceDir: original, backupPath: backup, protectedLineages: ['main'] });

    expect(fs.existsSync(path.join(backup, 'accounts', ...PEBBLE_DIR, ACC1, 'private_key.json'))).toBe(true);
    expect(fs.existsSync(path.join(backup, 'renewal', 'main.conf'))).toBe(false);
  });
});

// ──────────────────────────────────────────────
//  When the account cannot be restored
// ──────────────────────────────────────────────
describe('an account that cannot be restored', () => {
  const expectNothingInstalled = () => {
    expect(fs.existsSync(localAccount(PEBBLE_DIR, ACC1))).toBe(false);
    expect(fs.existsSync(staging())).toBe(false);
  };

  it('is reported as missing when the backup does not hold it, and nothing is registered or created', () => {
    installRenewal('main');
    fs.mkdirSync(path.join(backup, 'accounts'), { recursive: true });

    const result = run(['main']);

    expect(result.accounts[0]).toEqual(expect.objectContaining({ account: ACC1, ids: ['main'], action: 'missing' }));
    expect(result.accounts[0].detail).toMatch(/the backup has no copy at .*pebble:14000\/dir\/384619dec544b70532cdf52d7dd7bc81/);
    expect(fs.existsSync(path.join(root, 'accounts'))).toBe(false);
  });

  it('is reported as missing for a backup with no accounts directory at all', () => {
    installRenewal('main');

    expect(run(['main']).accounts[0].action).toBe('missing');
    expectNothingInstalled();
  });

  it('is reported as missing — without reading the backup — when backup use is disabled', () => {
    installRenewal('main');
    writeAccount(backup, PEBBLE_DIR, ACC1);

    const result = run(['main'], { backupEnabled: false });

    expect(result.accounts[0].action).toBe('missing');
    expect(result.accounts[0].detail).toMatch(/CERTBOT_BACKUP\) is disabled/);
    expectNothingInstalled();
  });

  it('is reported as missing when no backup path is configured', () => {
    installRenewal('main');

    const result = run(['main'], { backupPath: undefined });

    expect(result.accounts[0].action).toBe('missing');
    expect(result.accounts[0].detail).toMatch(/no backup path is configured/);
  });

  it.each(['private_key.json', 'regr.json', 'meta.json'])('refuses a backup account missing %s, installing nothing', (name) => {
    installRenewal('main');
    const source = writeAccount(backup, PEBBLE_DIR, ACC1);
    fs.unlinkSync(path.join(source, name));

    const result = run(['main']);

    expect(result.accounts[0].action).toBe('unusable');
    expect(result.accounts[0].detail).toMatch(new RegExp(`incomplete: ${name.replace('.', '\\.')} is missing`));
    expectNothingInstalled();
  });

  it('refuses corrupt JSON without echoing the file contents', () => {
    installRenewal('main');
    const source = writeAccount(backup, PEBBLE_DIR, ACC1);
    fs.chmodSync(path.join(source, 'private_key.json'), 0o600);
    fs.writeFileSync(path.join(source, 'private_key.json'), '{"kty":"EC","d":"TOP-SECRET-KEY-MATERIAL"');

    const result = run(['main']);

    expect(result.accounts[0].action).toBe('unusable');
    expect(result.accounts[0].detail).toMatch(/private_key\.json is not valid JSON/);
    expect(JSON.stringify(result)).not.toContain('TOP-SECRET');
    expectNothingInstalled();
  });

  it('refuses a private_key.json that holds no private key', () => {
    installRenewal('main');
    const source = writeAccount(backup, PEBBLE_DIR, ACC1);
    fs.chmodSync(path.join(source, 'private_key.json'), 0o600);
    fs.writeFileSync(path.join(source, 'private_key.json'), JSON.stringify({ kty: 'EC', x: 'x', y: 'y' }));

    expect(run(['main']).accounts[0].detail).toMatch(/does not hold Certbot account data/);
    expectNothingInstalled();
  });

  it('refuses a truncated (empty) file — what an interrupted backup copy can leave', () => {
    installRenewal('main');
    const source = writeAccount(backup, PEBBLE_DIR, ACC1);
    fs.writeFileSync(path.join(source, 'regr.json'), '');

    expect(run(['main']).accounts[0].action).toBe('unusable');
    expectNothingInstalled();
  });

  it('removes its staged copy when installing fails, leaving no partial account', () => {
    installRenewal('main');
    writeAccount(backup, PEBBLE_DIR, ACC1);
    jest.spyOn(fs, 'renameSync').mockImplementationOnce(() => { throw new Error('injected EXDEV'); });

    const result = run(['main']);

    expect(result.accounts[0].action).toBe('unusable');
    expect(result.accounts[0].detail).toMatch(/restoring it failed: injected EXDEV/);
    expectNothingInstalled();
  });

  it('keeps going for the other accounts when one cannot be restored', () => {
    installRenewal('main', { account: ACC1 });
    installRenewal('api', { account: ACC2 });
    writeAccount(backup, PEBBLE_DIR, ACC2);

    const result = run(['main', 'api']);

    expect(result.accounts.map(({ account, action }) => [account, action])).toEqual([[ACC1, 'missing'], [ACC2, 'restored']]);
  });
});

describe('links are never followed', () => {
  const outside = () => {
    const dir = path.join(tmp, 'outside');
    fs.mkdirSync(dir, { recursive: true });
    return dir;
  };

  it('refuses a backup account directory that is a symlink', () => {
    installRenewal('main');
    const target = writeAccount(outside(), PEBBLE_DIR, ACC1);
    fs.mkdirSync(path.join(backup, 'accounts', ...PEBBLE_DIR), { recursive: true });
    fs.symlinkSync(target, path.join(backup, 'accounts', ...PEBBLE_DIR, ACC1));

    const result = run(['main']);

    expect(result.accounts[0].action).toBe('unusable');
    expect(result.accounts[0].detail).toMatch(/is a symbolic link, which is not followed/);
    expect(fs.existsSync(localAccount(PEBBLE_DIR, ACC1))).toBe(false);
  });

  it('refuses a backup server directory that is a symlink', () => {
    installRenewal('main');
    writeAccount(outside(), PEBBLE_DIR, ACC1);
    fs.mkdirSync(path.join(backup, 'accounts', 'pebble:14000'), { recursive: true });
    fs.symlinkSync(path.join(tmp, 'outside', 'accounts', ...PEBBLE_DIR), path.join(backup, 'accounts', ...PEBBLE_DIR));

    expect(run(['main']).accounts[0].detail).toMatch(/symbolic link, which is not followed/);
    expect(fs.existsSync(localAccount(PEBBLE_DIR, ACC1))).toBe(false);
  });

  it('refuses an account file that is a symlink, without reading its target', () => {
    installRenewal('main');
    const source = writeAccount(backup, PEBBLE_DIR, ACC1);
    const secret = path.join(outside(), 'shadow');
    fs.writeFileSync(secret, JSON.stringify({ kty: 'EC', d: 'NOT-AN-ACCOUNT-KEY' }));
    fs.chmodSync(path.join(source, 'private_key.json'), 0o600);
    fs.unlinkSync(path.join(source, 'private_key.json'));
    fs.symlinkSync(secret, path.join(source, 'private_key.json'));

    const result = run(['main']);

    expect(result.accounts[0].detail).toMatch(/private_key\.json is a symbolic link, which is not followed/);
    expect(fs.existsSync(localAccount(PEBBLE_DIR, ACC1))).toBe(false);
  });

  it('refuses to restore through a symlinked directory in the local accounts tree', () => {
    installRenewal('main');
    writeAccount(backup, PEBBLE_DIR, ACC1);
    const elsewhere = outside();
    fs.mkdirSync(path.join(root, 'accounts'), { recursive: true });
    fs.symlinkSync(elsewhere, path.join(root, 'accounts', 'pebble:14000'));

    const result = run(['main']);

    expect(result.accounts[0].action).toBe('unusable');
    expect(result.accounts[0].detail).toMatch(/is not a plain directory/);
    expect(fs.readdirSync(elsewhere)).toEqual([]);
  });
});

describe('renewal configs that do not name a usable account', () => {
  it.each([
    ['no account line', { account: null }, /names no account/],
    ['no server line', { server: null }, /names no server/],
    ['an unsupported server URL', { server: 'https://acme.example.test/../../x' }, /unsupported ACME server URL/],
    ['an account identifier that is a path', { account: '../../../tmp/x' }, /unsupported account identifier/],
  ])('reports %s as unknown and touches nothing', (_label, ref, detail) => {
    installRenewal('main', ref);
    writeAccount(backup, PEBBLE_DIR, ACC1);

    const result = run(['main']);

    expect(result.accounts).toEqual([]);
    expect(result.unknown).toEqual([{ id: 'main', detail: expect.stringMatching(detail) }]);
    expect(fs.existsSync(path.join(root, 'accounts'))).toBe(false);
  });

  it('reports an unreadable renewal config as unknown', () => {
    const result = run(['missing']);

    expect(result.unknown).toEqual([{ id: 'missing', detail: expect.stringMatching(/cannot be read \(ENOENT\)/) }]);
  });
});

// ──────────────────────────────────────────────
//  Interrupted restores
// ──────────────────────────────────────────────
describe('a restore interrupted before its rename', () => {
  const leaveStagedCopy = () => {
    const dir = path.join(staging(), `${ACC1}-abc123`);
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    fs.writeFileSync(path.join(dir, 'private_key.json'), JSON.stringify({ kty: 'EC', d: 'staged' }), { mode: 0o400 });
    return dir;
  };

  it('is discarded — it was never visible to Certbot and holds a key copy', () => {
    leaveStagedCopy();

    expect(discardInterruptedAccountRestores({ letsencryptDir: root })).toBe(true);
    expect(fs.existsSync(staging())).toBe(false);
    expect(discardInterruptedAccountRestores({ letsencryptDir: root })).toBe(false);
  });

  it('is cleaned up by the next run, which then restores the account', () => {
    leaveStagedCopy();
    installRenewal('main');
    writeAccount(backup, PEBBLE_DIR, ACC1);

    const result = run(['main']);

    expect(result.discardedStaging).toBe(true);
    expect(result.accounts[0].action).toBe('restored');
    expect(fs.existsSync(staging())).toBe(false);
  });

  it('never appears as an account: staging lives outside accounts/', () => {
    // Certbot loads every entry of accounts/<server>/ as a candidate account,
    // so a copy staged there would make one account look like two.
    expect(STAGING_DIR.startsWith('.')).toBe(true);
    expect(path.relative(path.join(root, 'accounts'), staging()).startsWith('..')).toBe(true);
  });
});
