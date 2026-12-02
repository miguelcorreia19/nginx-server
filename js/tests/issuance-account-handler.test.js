// Where startup chooses the ACME account for a certificate request, and what
// it does when none may be chosen.
//
// issuance-account.test.js covers the selection rules. This suite pins how the
// Let's Encrypt handler uses them:
//
//   - only when a certificate is actually requested — a site whose lineage is
//     installed and correct is never reissued, whatever "account" says;
//   - after the 5.1.5 account restore, so restored accounts are the ones chosen
//     from;
//   - a lineage that is replaced (its domains changed, it expired, …) keeps its
//     own account, and the decision is taken *before* it is deleted: when no
//     account may be used, the existing certificate is kept and still served;
//   - a refused request is reported per site, and startup carries on.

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
  readRenewalAccount: jest.requireActual('../letsencrypt/restore_accounts.js').readRenewalAccount,
}));

jest.mock('../letsencrypt/issuance_account.js', () => ({
  selectIssuanceAccount: jest.fn(),
}));

jest.mock('../letsencrypt/validate_backup.js', () => ({
  validateBackupLineage: jest.fn(() => Promise.resolve({ valid: false, reason: 'backup-renewal-missing' })),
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

jest.mock('../letsencrypt/manage_certs.js', () => ({
  createCert: jest.fn(),
  deleteCert: jest.fn(),
  createConf: jest.fn(() => Promise.resolve()),
}));

// Renewal configs the test says exist; everything else is absent.
let mockFiles = {};
jest.mock('fs', () => ({
  appendFileSync: jest.fn(),
  existsSync: jest.fn(() => false),
  lstatSync: jest.fn(() => undefined),
  readFileSync: jest.fn((p) => {
    if (Object.prototype.hasOwnProperty.call(mockFiles, String(p))) return mockFiles[String(p)];
    throw Object.assign(new Error(`ENOENT: ${p}`), { code: 'ENOENT' });
  }),
}));

const { parseCerts, checkCertFiles, backupCertbotState } = require('../letsencrypt/utils.js');
const { restoreLineageAccounts } = require('../letsencrypt/restore_accounts.js');
const { selectIssuanceAccount } = require('../letsencrypt/issuance_account.js');
const { command, commandSafe, configFiles } = require('../utils.js');
const { createCert, deleteCert, createConf } = require('../letsencrypt/manage_certs.js');
const letsencryptMode = require('../letsencrypt/index.js');

const PROD = 'https://acme-v02.api.letsencrypt.org/directory';
const A = '384619dec544b70532cdf52d7dd7bc81';
const B = '09701cb653cbd20d436ead9fb56aa711';

const lineage = (id, domains) => ({
  cert_path: `/etc/letsencrypt/live/${id}/fullchain.pem`,
  cert_key_path: `/etc/letsencrypt/live/${id}/privkey.pem`,
  cert_domains: domains,
  status: 'valid',
});

const renewalConf = (id, account, server = PROD) =>
  `version = 5.10.0\narchive_dir = /etc/letsencrypt/archive/${id}\n\n[renewalparams]\naccount = ${account}\nserver = ${server}\nauthenticator = webroot\n`;

const setConfig = (config) => {
  for (const key of Object.keys(mockConfig)) delete mockConfig[key];
  Object.assign(mockConfig, config);
};

const site = (id, extra = {}) => ({ [id]: { mode: 'letsencrypt', names: [`${id}.example.com`], email: 'ops@example.com', ...extra } });
const refused = { ok: false, reason: 'ambiguous', server: PROD, message: `2 ACME accounts exist for ${PROD} (${A}, ${B}) and config.json does not say which one to use, so no certificate was requested. Set "account" on this entry to one of them.` };

const lines = (spy) => spy.mock.calls.map(([line]) => String(line));
const logged = (spy, re) => lines(spy).some((line) => re.test(line));

let logSpy, warnSpy, errorSpy;

beforeEach(() => {
  jest.clearAllMocks();
  calls.length = 0;
  mockFiles = {};
  checkCertFiles.mockReturnValue(true);
  restoreLineageAccounts.mockImplementation(() => { calls.push('restoreAccounts'); return { accounts: [], unknown: [], ambiguous: [] }; });
  selectIssuanceAccount.mockImplementation((id) => { calls.push(`select:${id}`); return Promise.resolve({ ok: true, account: A, source: 'single', server: PROD }); });
  createCert.mockImplementation((id) => { calls.push(`create:${id}`); return Promise.resolve(true); });
  deleteCert.mockImplementation((id) => { calls.push(`delete:${id}`); return Promise.resolve(true); });
  logSpy = jest.spyOn(console, 'log').mockImplementation(() => {});
  warnSpy = jest.spyOn(console, 'warn').mockImplementation(() => {});
  errorSpy = jest.spyOn(console, 'error').mockImplementation(() => {});
});

afterEach(() => jest.restoreAllMocks());

// "main" is installed and correct; "new" has no certificate at all.
const mainInstalledNewMissing = (newExtra = {}) => {
  setConfig({ ...site('main'), ...site('new', newExtra) });
  let issued = false;
  createCert.mockImplementation((id) => { calls.push(`create:${id}`); issued = true; return Promise.resolve(true); });
  parseCerts.mockImplementation(() => Promise.resolve({
    main: lineage('main', ['main.example.com']),
    ...(issued ? { new: lineage('new', ['new.example.com']) } : {}),
  }));
};

describe('a new certificate', () => {
  it('is requested with the chosen account, after the restored accounts are in place', async () => {
    mainInstalledNewMissing({ account: B });
    selectIssuanceAccount.mockImplementation((id) => { calls.push(`select:${id}`); return Promise.resolve({ ok: true, account: B, source: 'preference', server: PROD }); });

    await letsencryptMode();

    expect(selectIssuanceAccount).toHaveBeenCalledTimes(1);
    expect(selectIssuanceAccount).toHaveBeenCalledWith('new', { preference: B, lineage: null });
    expect(createCert).toHaveBeenCalledWith('new', { account: B });
    expect(calls.indexOf('restoreAccounts')).toBeLessThan(calls.indexOf('select:new'));
    expect(calls.indexOf('select:new')).toBeLessThan(calls.indexOf('create:new'));
    expect(logged(logSpy, new RegExp(`Certificate new: requesting with ACME account ${B} \\(${PROD}\\), as set in config.json`))).toBe(true);
  });

  it('is requested with no account when none exists yet, so Certbot registers one', async () => {
    mainInstalledNewMissing();
    selectIssuanceAccount.mockResolvedValue({ ok: true, account: null, source: 'register', server: PROD });

    await letsencryptMode();

    expect(createCert).toHaveBeenCalledWith('new', { account: null });
    expect(logged(logSpy, new RegExp(`Certificate new: no ACME account exists for ${PROD} yet — Certbot registers one`))).toBe(true);
  });

  it('is not requested when no account may be chosen; startup carries on and every other site is served', async () => {
    mainInstalledNewMissing();
    selectIssuanceAccount.mockResolvedValue(refused);

    await expect(letsencryptMode()).resolves.toBeUndefined();

    expect(createCert).not.toHaveBeenCalled();
    expect(deleteCert).not.toHaveBeenCalled();
    expect(logged(errorSpy, /Certificate new: 2 ACME accounts exist for .* Set "account" on this entry to one of them\./)).toBe(true);
    expect(logged(errorSpy, /Existing certificates and their renewals are not affected/)).toBe(true);
    expect(logged(logSpy, /- new: not requested — no ACME account could be chosen \(see above\)/)).toBe(true);
    expect(configFiles).toHaveBeenCalledWith('main', 'valid', undefined, ['main.example.com']);
    expect(configFiles).not.toHaveBeenCalledWith('new', expect.anything(), expect.anything(), expect.anything());
    expect(backupCertbotState).toHaveBeenCalled();
    expect(command).toHaveBeenCalledWith(expect.stringContaining('crond'));
    expect(logged(logSpy, /Let's Encrypt startup completed/)).toBe(true);
  });

  it('is retried on the next startup — a refused request leaves nothing behind', async () => {
    mainInstalledNewMissing();
    selectIssuanceAccount.mockResolvedValueOnce(refused);
    await letsencryptMode();
    expect(createCert).not.toHaveBeenCalled();

    selectIssuanceAccount.mockResolvedValueOnce({ ok: true, account: A, source: 'preference', server: PROD });
    await letsencryptMode();

    expect(createCert).toHaveBeenCalledWith('new', { account: A });
  });
});

describe('installed certificates', () => {
  it('are not reissued, and no account is chosen, whatever "account" says', async () => {
    setConfig({ ...site('main', { account: B }) });
    parseCerts.mockResolvedValue({ main: lineage('main', ['main.example.com']) });

    await letsencryptMode();

    expect(selectIssuanceAccount).not.toHaveBeenCalled();
    expect(createCert).not.toHaveBeenCalled();
    expect(deleteCert).not.toHaveBeenCalled();
  });
});

describe('replacing a lineage (its certificate no longer matches the site)', () => {
  const mainNeedsReplacing = (extra = {}) => {
    setConfig({ ...site('main', extra) });
    parseCerts.mockResolvedValue({ main: lineage('main', ['old.example.com']) });
    checkCertFiles.mockReturnValue(false);
    mockFiles['/etc/letsencrypt/renewal/main.conf'] = renewalConf('main', A);
  };

  it('keeps the lineage\'s own account: it is read from the renewal config and handed to the selection', async () => {
    mainNeedsReplacing({ account: B });
    selectIssuanceAccount.mockImplementation((id) => { calls.push(`select:${id}`); return Promise.resolve({ ok: true, account: A, source: 'lineage', server: PROD }); });

    await letsencryptMode();

    expect(selectIssuanceAccount).toHaveBeenCalledWith('main', { preference: B, lineage: { account: A, server: PROD } });
    expect(createCert).toHaveBeenCalledWith('main', { account: A });
    expect(logged(logSpy, new RegExp(`Certificate main: requesting with its current ACME account ${A}`))).toBe(true);
  });

  it('decides before deleting anything', async () => {
    mainNeedsReplacing();
    selectIssuanceAccount.mockImplementation((id) => { calls.push(`select:${id}`); return Promise.resolve({ ok: true, account: A, source: 'lineage', server: PROD }); });

    await letsencryptMode();

    expect(calls).toEqual(['restoreAccounts', 'select:main', 'delete:main', 'create:main']);
  });

  it('keeps the existing certificate, and keeps serving it, when no account may be used for the replacement', async () => {
    mainNeedsReplacing();
    selectIssuanceAccount.mockResolvedValue(refused);

    await letsencryptMode();

    expect(deleteCert).not.toHaveBeenCalled();
    expect(createCert).not.toHaveBeenCalled();
    expect(commandSafe).toHaveBeenCalledWith('cp', ['/etc/letsencrypt/live/main/fullchain.pem', '/etc/ssl/certs/main_fullchain.pem']);
    expect(createConf).toHaveBeenCalledWith('main', expect.objectContaining({ status: 'valid' }));
    expect(configFiles).toHaveBeenCalledWith('main', 'valid', undefined, ['old.example.com']);
    expect(logged(warnSpy, /not replaced — no ACME account could be chosen for its replacement \(see above\); the existing certificate is kept/)).toBe(true);
  });

  it('passes no lineage when its renewal config cannot be read', async () => {
    mainNeedsReplacing();
    delete mockFiles['/etc/letsencrypt/renewal/main.conf'];

    await letsencryptMode();

    expect(selectIssuanceAccount).toHaveBeenCalledWith('main', { preference: undefined, lineage: null });
  });
});
