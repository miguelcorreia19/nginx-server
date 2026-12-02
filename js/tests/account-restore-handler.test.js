// Where startup restores ACME accounts, and how it reports the outcome.
//
// restore-accounts.test.js covers the restore itself on real files. This suite
// pins its place in the Let's Encrypt handler:
//
//   - after both lineage recovery paths, so a certificate installed from the
//     backup in this startup gets its account in the same startup;
//   - before any issuance, so a certificate requested in this startup reuses
//     the restored account instead of registering a second one (which would
//     leave Certbot unable to choose an account for later issuance);
//   - for installed, configured certificates only;
//   - never fatal, never a reason to reissue, and never reported as healthy
//     when the account is not available.

const mockConfig = {};
jest.mock('../config.json', () => mockConfig, { virtual: true });

const calls = [];

jest.mock('../letsencrypt/restore_lineage.js', () => ({
  recoverInterruptedRestores: jest.fn(() => []),
  restoreLineageFromBackup: jest.fn(),
}));

jest.mock('../letsencrypt/bootstrap_lineage.js', () => ({
  recoverInterruptedBootstraps: jest.fn(() => []),
  bootstrapLineageFromBackup: jest.fn(),
}));

jest.mock('../letsencrypt/restore_accounts.js', () => ({
  restoreLineageAccounts: jest.fn(),
}));

jest.mock('../letsencrypt/validate_backup.js', () => ({
  validateBackupLineage: jest.fn(),
}));

jest.mock('../letsencrypt/utils.js', () => ({
  parseCerts: jest.fn(),
  checkCertFiles: jest.fn(),
  hasManagedCertbotState: jest.fn(() => true),
  certbotBackupEnabled: jest.fn(() => true),
  listRenewalStems: jest.fn(() => []),
  renewalConfigPath: jest.fn((stem) => `/etc/letsencrypt/renewal/${stem}.conf`),
  backupCertbotState: jest.fn(() => Promise.resolve()),
  pruneBackupLineage: jest.fn(() => ({ pruned: [], reason: 'no-backup' })),
  listBackupLineages: jest.fn(() => ({ lineages: [], unsafe: [] })),
}));

jest.mock('../letsencrypt/migrate_renewal.js', () => jest.fn());

jest.mock('../utils.js', () => ({
  command: jest.fn(() => Promise.resolve('')),
  commandSafe: jest.fn(() => Promise.resolve()),
  configFiles: jest.fn(() => Promise.resolve()),
}));

// Account selection for issuance (issuance_account.js) is covered by its own
// suites; here every request goes out as on a first start: no account exists
// for the server yet, so none is passed and Certbot registers one.
jest.mock('../letsencrypt/issuance_account.js', () => ({
  selectIssuanceAccount: jest.fn(() => Promise.resolve({
    ok: true, account: null, source: 'register', server: 'https://acme-v02.api.letsencrypt.org/directory',
  })),
}));

jest.mock('../letsencrypt/manage_certs.js', () => ({
  createCert: jest.fn(),
  deleteCert: jest.fn(() => Promise.resolve(true)),
  createConf: jest.fn(() => Promise.resolve()),
}));

let mockPresent = new Set();
jest.mock('fs', () => ({
  appendFileSync: jest.fn(),
  existsSync: jest.fn((p) => mockPresent.has(String(p))),
  lstatSync: jest.fn(() => undefined),
}));

const { parseCerts, checkCertFiles, hasManagedCertbotState } = require('../letsencrypt/utils.js');
const { bootstrapLineageFromBackup } = require('../letsencrypt/bootstrap_lineage.js');
const { restoreLineageAccounts } = require('../letsencrypt/restore_accounts.js');
const { validateBackupLineage } = require('../letsencrypt/validate_backup.js');
const { commandSafe, configFiles } = require('../utils.js');
const { createCert, deleteCert } = require('../letsencrypt/manage_certs.js');
const letsencryptMode = require('../letsencrypt/index.js');

const ACC = '384619dec544b70532cdf52d7dd7bc81';
const SERVER = 'https://acme-v02.api.letsencrypt.org/directory';

const lineage = (id, domains) => ({
  cert_path: `/etc/letsencrypt/live/${id}/fullchain.pem`,
  cert_key_path: `/etc/letsencrypt/live/${id}/privkey.pem`,
  cert_domains: domains,
  status: 'valid',
});

const setConfig = (config) => {
  for (const key of Object.keys(mockConfig)) delete mockConfig[key];
  Object.assign(mockConfig, config);
};

const accounts = (entries = [], extra = {}) => ({ accounts: entries, unknown: [], ambiguous: [], discardedStaging: false, ...extra });
const account = (action, ids = ['main'], extra = {}) => ({ account: ACC, server: SERVER, ids, path: `/etc/letsencrypt/accounts/acme-v02.api.letsencrypt.org/directory/${ACC}`, action, ...extra });

const lines = (spy) => spy.mock.calls.map(([line]) => String(line));
const logged = (spy, re) => lines(spy).some((line) => re.test(line));

let logSpy, warnSpy, errorSpy;

beforeEach(() => {
  jest.clearAllMocks();
  calls.length = 0;
  mockPresent = new Set();
  hasManagedCertbotState.mockReturnValue(true);
  checkCertFiles.mockReturnValue(true);
  createCert.mockImplementation((id) => { calls.push(`createCert:${id}`); return Promise.resolve(true); });
  restoreLineageAccounts.mockImplementation((ids) => { calls.push(`restoreAccounts:${ids.join(',')}`); return accounts(); });
  validateBackupLineage.mockResolvedValue({ valid: false, reason: 'backup-renewal-missing' });
  process.env.CERTBOT_BACKUP_PATH = '/home/letsencrypt';
  logSpy = jest.spyOn(console, 'log').mockImplementation(() => {});
  warnSpy = jest.spyOn(console, 'warn').mockImplementation(() => {});
  errorSpy = jest.spyOn(console, 'error').mockImplementation(() => {});
});

afterEach(() => jest.restoreAllMocks());

// The container-replacement case: "main" is bootstrapped from the backup, "new"
// has no backup and is issued in the same startup.
const replacementWithNewSite = () => {
  setConfig({
    main: { mode: 'letsencrypt', names: ['main.example.com'] },
    new: { mode: 'letsencrypt', names: ['new.example.com'] },
  });
  let installed = false;
  parseCerts.mockImplementation(() => {
    calls.push('parseCerts');
    return Promise.resolve(installed ? { main: lineage('main', ['main.example.com']) } : {});
  });
  validateBackupLineage.mockImplementation((id) => Promise.resolve(
    id === 'main' ? { valid: true } : { valid: false, reason: 'backup-renewal-missing' }
  ));
  bootstrapLineageFromBackup.mockImplementation((id) => {
    calls.push(`bootstrap:${id}`);
    installed = true;
    return { committed: true, transactionDir: '/x', finalize: () => ({ finalized: true }), rollback: jest.fn() };
  });
};

describe('ordering', () => {
  it('restores accounts after the backup is installed and before any certificate is issued', async () => {
    replacementWithNewSite();

    await letsencryptMode();

    const restore = calls.indexOf('restoreAccounts:main');
    expect(restore).toBeGreaterThan(calls.indexOf('bootstrap:main'));
    expect(restore).toBeLessThan(calls.indexOf('createCert:new'));
  });

  it('checks only installed certificates that config.json still configures', async () => {
    setConfig({
      main: { mode: 'letsencrypt', names: ['main.example.com'] },
      absent: { mode: 'letsencrypt', names: ['absent.example.com'] },
      site: { mode: 'custom', names: ['site.example.com'] },
    });
    parseCerts.mockResolvedValue({
      main: lineage('main', ['main.example.com']),
      removed: lineage('removed', ['removed.example.com']),
    });

    await letsencryptMode();

    expect(restoreLineageAccounts).toHaveBeenCalledTimes(1);
    expect(restoreLineageAccounts.mock.calls[0][0]).toEqual(['main']);
  });

  it('runs on every startup, not only after a bootstrap — a lineage recovered by an earlier release is covered', async () => {
    setConfig({ main: { mode: 'letsencrypt', names: ['main.example.com'] } });
    parseCerts.mockResolvedValue({ main: lineage('main', ['main.example.com']) });

    await letsencryptMode();

    expect(restoreLineageAccounts).toHaveBeenCalledWith(['main']);
    expect(bootstrapLineageFromBackup).not.toHaveBeenCalled();
  });

  it('is not reached when no Let\'s Encrypt site is configured', async () => {
    setConfig({});
    hasManagedCertbotState.mockReturnValue(false);

    await letsencryptMode();

    expect(restoreLineageAccounts).not.toHaveBeenCalled();
  });
});

describe('reporting', () => {
  const servedMain = () => {
    setConfig({ main: { mode: 'letsencrypt', names: ['main.example.com'] } });
    parseCerts.mockResolvedValue({ main: lineage('main', ['main.example.com']) });
  };

  it('logs a restored account by identifier and server, without error', async () => {
    servedMain();
    restoreLineageAccounts.mockReturnValue(accounts([account('restored')]));

    await letsencryptMode();

    expect(logged(logSpy, new RegExp(`ACME account ${ACC} \\(${SERVER}\\) restored from the Certbot backup — used by: main`))).toBe(true);
    expect(errorSpy).not.toHaveBeenCalled();
    expect(logged(warnSpy, /renewal will fail/i)).toBe(false);
  });

  it.each(['missing', 'unusable'])('reports a %s account, keeps serving the certificate, and never calls it renewable', async (action) => {
    servedMain();
    restoreLineageAccounts.mockReturnValue(accounts([account(action, ['main'], { detail: 'the backup has no copy at /home/letsencrypt/accounts/x' })]));

    await expect(letsencryptMode()).resolves.toBeUndefined();

    expect(logged(errorSpy, new RegExp(`ACME account ${ACC} \\(${SERVER}\\), used by main, is not available: the backup has no copy`))).toBe(true);
    expect(logged(errorSpy, /main stays installed and served, but Certbot cannot renew it without this account/)).toBe(true);
    expect(logged(errorSpy, /No replacement account is registered automatically/)).toBe(true);
    expect(logged(warnSpy, /renewal: will fail — ACME account/)).toBe(true);
    expect(logged(warnSpy, /Automatic renewal will fail for: main/)).toBe(true);
    // Still exported and served, and not reissued to paper over it.
    expect(commandSafe).toHaveBeenCalledWith('cp', ['/etc/letsencrypt/live/main/fullchain.pem', '/etc/ssl/certs/main_fullchain.pem']);
    expect(configFiles).toHaveBeenCalledWith('main', 'valid', undefined, ['main.example.com']);
    expect(createCert).not.toHaveBeenCalled();
    expect(deleteCert).not.toHaveBeenCalled();
    expect(logged(logSpy, /Let's Encrypt startup completed/)).toBe(true);
  });

  it('no longer reports a certificate that was reissued in this startup', async () => {
    servedMain();
    checkCertFiles.mockReturnValue(false); // e.g. its domains changed in config.json
    restoreLineageAccounts.mockReturnValue(accounts([account('missing')]));

    await letsencryptMode();

    expect(createCert).toHaveBeenCalledWith('main', { account: null });
    expect(logged(warnSpy, /Automatic renewal will fail/)).toBe(false);
  });

  it('warns that new certificates from a server with several accounts need an explicit account', async () => {
    servedMain();
    restoreLineageAccounts.mockReturnValue(accounts([account('restored')], { ambiguous: [{ server: SERVER, count: 2 }] }));

    await letsencryptMode();

    expect(logged(warnSpy, new RegExp(`2 ACME accounts are now installed for ${SERVER}\\. Each certificate keeps renewing with its own account\\. ` +
      'A new certificate from this server is requested only for a config.json entry that names its account \\("account"\\)'))).toBe(true);
  });

  it('warns about a renewal config that does not name its account', async () => {
    servedMain();
    restoreLineageAccounts.mockReturnValue(accounts([], { unknown: [{ id: 'main', detail: 'names no account' }] }));

    await letsencryptMode();

    expect(logged(warnSpy, /Certificate main: could not determine which ACME account it renews with \(names no account\)/)).toBe(true);
  });

  it('reports a discarded interrupted restore', async () => {
    servedMain();
    restoreLineageAccounts.mockReturnValue(accounts([], { discardedStaging: true }));

    await letsencryptMode();

    expect(logged(logSpy, /Discarded an ACME account restore that was interrupted/)).toBe(true);
  });
});
