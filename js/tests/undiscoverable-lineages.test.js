// Undiscoverable-lineage reconciliation in the Let's Encrypt handler.
//
// Certbot enumerates lineages from /etc/letsencrypt/renewal/*.conf. A renewal
// config it declines to enumerate is absent from parseCerts(), and every
// existing reconciliation loop iterates that parse result — so such a lineage
// used to be invisible: never deleted when the site was removed, and never
// mentioned when the site was kept.
//
// Detection is the set difference
//   stems(renewal/*.conf) - keys(parseCerts())
// which proves only that Certbot did not enumerate the lineage, not why. The
// policy is therefore deliberately asymmetric: an undiscoverable lineage that
// is no longer configured is an orphan and is deleted through the existing
// deleteCert() path, while one that is still configured is kept and warned
// about, because it may still hold usable certificate material.
//
// Mocking mirrors letsencrypt-lineage-cleanup.test.js.

const mockConfig = {};
jest.mock('../config.json', () => mockConfig, { virtual: true });

jest.mock('../letsencrypt/utils.js', () => ({
  parseCerts: jest.fn(),
  checkCertFiles: jest.fn(),
  hasManagedCertbotState: jest.fn(),
  certbotBackupEnabled: jest.fn(() => false),
  listRenewalStems: jest.fn(() => []),
  renewalConfigPath: jest.fn((stem) => `/etc/letsencrypt/renewal/${stem}.conf`),
  pruneBackupLineage: jest.fn(() => ({ pruned: [], reason: 'no-backup' })),
  listBackupLineages: jest.fn(() => ({ lineages: [], unsafe: [] })),
}));

jest.mock('../letsencrypt/bootstrap_lineage.js', () => ({
  recoverInterruptedBootstraps: jest.fn(() => []),
  bootstrapLineageFromBackup: jest.fn(),
}));

jest.mock('../letsencrypt/restore_lineage.js', () => ({
  recoverInterruptedRestores: jest.fn(() => []),
  restoreLineageFromBackup: jest.fn(),
}));

jest.mock('../letsencrypt/validate_backup.js', () => ({
  validateBackupLineage: jest.fn(),
}));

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
  createCert: jest.fn(() => Promise.resolve(true)),
  deleteCert: jest.fn(() => Promise.resolve(true)),
  createConf: jest.fn(() => Promise.resolve()),
}));

// lstatSync is not optional: lineage_files.js's exists() falls back to it
// whenever existsSync says no, so a slot modelled as empty reaches it.
jest.mock('fs', () => ({
  appendFileSync: jest.fn(),
  existsSync: jest.fn(() => true),
  lstatSync: jest.fn(() => undefined),
}));

const fs = require('fs');
const { parseCerts, checkCertFiles, hasManagedCertbotState, listRenewalStems } = require('../letsencrypt/utils.js');
const { command, configFiles } = require('../utils.js');
const { createCert, deleteCert, createConf } = require('../letsencrypt/manage_certs.js');
const letsencryptMode = require('../letsencrypt/index.js');

const lineage = (domains) => ({
  cert_path: '/etc/letsencrypt/live/x/fullchain.pem',
  cert_key_path: '/etc/letsencrypt/live/x/privkey.pem',
  cert_domains: domains,
  status: 'valid',
});

const setConfig = (config) => {
  for (const key of Object.keys(mockConfig)) delete mockConfig[key];
  Object.assign(mockConfig, config);
};

const deletedNames = () => deleteCert.mock.calls.map(([id]) => id);
const logged = (spy, re) => spy.mock.calls.some(([line]) => re.test(String(line)));

let warnSpy, errorSpy, logSpy;

beforeEach(() => {
  jest.clearAllMocks();
  checkCertFiles.mockReturnValue(true);
  hasManagedCertbotState.mockReturnValue(true);
  listRenewalStems.mockReturnValue([]);
  fs.existsSync.mockReturnValue(true);
  // jest.clearAllMocks() clears recorded calls but keeps whatever
  // implementation a previous test installed, so a describe that makes
  // deletion fail would otherwise leak that failure into every test after it.
  // Re-establish the success defaults explicitly.
  createCert.mockResolvedValue(true);
  deleteCert.mockResolvedValue(true);
  delete process.env.CERTBOT_BACKUP;
  process.env.CERTBOT_BACKUP_PATH = '/home/letsencrypt';
  logSpy = jest.spyOn(console, 'log').mockImplementation(() => {});
  warnSpy = jest.spyOn(console, 'warn').mockImplementation(() => {});
  errorSpy = jest.spyOn(console, 'error').mockImplementation(() => {});
});

afterEach(() => {
  jest.restoreAllMocks();
});

// ──────────────────────────────────────────────
//  The primary case
// ──────────────────────────────────────────────
describe('mixed healthy + undiscoverable orphan', () => {
  beforeEach(() => {
    setConfig({ good: { mode: 'letsencrypt', names: ['good.example.com'] } });
    parseCerts.mockResolvedValue({ good: lineage(['good.example.com']) });
    listRenewalStems.mockReturnValue(['good', 'broken']);
  });

  it('deletes only the undiscoverable lineage', async () => {
    await letsencryptMode();

    expect(deletedNames()).toEqual(['broken']);
  });

  it('leaves the healthy configured lineage alone', async () => {
    await letsencryptMode();

    expect(deletedNames()).not.toContain('good');
    expect(createCert).not.toHaveBeenCalled();
  });

  it('still completes the normal workflow', async () => {
    await letsencryptMode();

    expect(logged(logSpy, /Let's Encrypt startup completed/)).toBe(true);
  });
});

// ──────────────────────────────────────────────
//  Detection mechanics
// ──────────────────────────────────────────────
describe('detection', () => {
  it('enumerates renewal stems only after parseCerts has resolved', async () => {
    // The two results have to describe the same moment: the set difference
    // is only meaningful if the stem list is read after discovery has said
    // what it enumerated, not from a snapshot taken beforehand.
    const order = [];
    parseCerts.mockImplementation(async () => { order.push('parseCerts'); return {}; });
    listRenewalStems.mockImplementation(() => { order.push('listRenewalStems'); return []; });
    setConfig({});

    await letsencryptMode();

    expect(order).toEqual(['parseCerts', 'listRenewalStems']);
  });

  it('treats a lineage present in the parse result as discoverable', async () => {
    setConfig({ good: { mode: 'letsencrypt', names: ['good.example.com'] } });
    parseCerts.mockResolvedValue({ good: lineage(['good.example.com']) });
    listRenewalStems.mockReturnValue(['good']);

    await letsencryptMode();

    expect(deleteCert).not.toHaveBeenCalled();
    expect(logged(warnSpy, /did not enumerate/)).toBe(false);
  });

  it('does not delete anything when the renewal directory cannot be enumerated', async () => {
    // Absence was not proven, so no deletion may rest on this evidence.
    setConfig({});
    parseCerts.mockResolvedValue({});
    listRenewalStems.mockImplementation(() => { throw new Error('EACCES: permission denied'); });

    await letsencryptMode();

    expect(deleteCert).not.toHaveBeenCalled();
    expect(logged(warnSpy, /Could not enumerate renewal configs/)).toBe(true);
  });

  it('does not turn an enumeration failure into a fatal startup', async () => {
    setConfig({});
    parseCerts.mockResolvedValue({});
    listRenewalStems.mockImplementation(() => { throw new Error('EIO'); });

    await expect(letsencryptMode()).resolves.not.toThrow();
  });
});

// ──────────────────────────────────────────────
//  Orphans — no longer desired
// ──────────────────────────────────────────────
describe('undiscoverable orphans are cleaned up', () => {
  beforeEach(() => {
    parseCerts.mockResolvedValue({});
    listRenewalStems.mockReturnValue(['broken']);
  });

  it('deletes a lineage absent from config.json', async () => {
    setConfig({});

    await letsencryptMode();

    expect(deletedNames()).toEqual(['broken']);
  });

  it('deletes a lineage whose site switched to mode http', async () => {
    setConfig({ broken: { mode: 'http', names: ['b.example.com'] } });

    await letsencryptMode();

    expect(deletedNames()).toEqual(['broken']);
  });

  it('deletes a lineage whose site switched to mode custom', async () => {
    setConfig({
      broken: { mode: 'custom', names: ['b.example.com'], cert: 'c.pem', cert_key: 'k.pem' },
    });

    await letsencryptMode();

    expect(deletedNames()).toEqual(['broken']);
  });

  it('uses the existing deleteCert path rather than touching the filesystem', async () => {
    setConfig({});

    await letsencryptMode();

    expect(deleteCert).toHaveBeenCalledWith('broken');
    expect(command).not.toHaveBeenCalledWith(expect.stringMatching(/\brm\b/));
  });
});

// ──────────────────────────────────────────────
//  Desired — must never be deleted
// ──────────────────────────────────────────────
describe('undiscoverable lineages that are still desired are preserved', () => {
  beforeEach(() => {
    parseCerts.mockResolvedValue({});
    listRenewalStems.mockReturnValue(['broken']);
  });

  it.each([
    ['letsencrypt', { mode: 'letsencrypt', names: ['b.example.com'] }],
    ['letsencrypt-staging', { mode: 'letsencrypt-staging', names: ['b.example.com'] }],
    // An omitted mode defaults to letsencrypt, so it is just as desired — this
    // is what makes comparing against raw config.json keys wrong.
    ['omitted mode', { names: ['b.example.com'] }],
  ])('never deletes a lineage configured as %s', async (_label, entry) => {
    setConfig({ broken: entry });

    await letsencryptMode();

    expect(deleteCert).not.toHaveBeenCalledWith('broken');
  });

  it('warns, naming the certificate and its renewal config path', async () => {
    setConfig({ broken: { mode: 'letsencrypt', names: ['b.example.com'] } });

    await letsencryptMode();

    expect(logged(warnSpy, /"broken"/)).toBe(true);
    expect(logged(warnSpy, /\/etc\/letsencrypt\/renewal\/broken\.conf/)).toBe(true);
    expect(logged(warnSpy, /did not enumerate/)).toBe(true);
  });

  it('says it was left in place because the site is still configured', async () => {
    setConfig({ broken: { mode: 'letsencrypt', names: ['b.example.com'] } });

    await letsencryptMode();

    expect(logged(warnSpy, /Left in place/)).toBe(true);
  });

  it('does not issue for it — reissuing cannot repair an unreadable lineage', async () => {
    // Certbot cannot reissue into a cert-name whose renewal config it cannot
    // read: it takes the new-certificate path and persists the result as
    // "broken-0001", which matches no configured site and is deleted as an
    // orphan on the next startup. Issuing would spend a real certificate to
    // produce something this image immediately throws away.
    setConfig({ broken: { mode: 'letsencrypt', names: ['b.example.com'] } });

    await letsencryptMode();

    expect(createCert).not.toHaveBeenCalledWith('broken');
  });
});

// ──────────────────────────────────────────────
//  Class A: Certbot fails but removes the config anyway
// ──────────────────────────────────────────────
describe('partial cleanup is reported honestly', () => {
  beforeEach(() => {
    setConfig({});
    parseCerts.mockResolvedValue({});
    listRenewalStems.mockReturnValue(['broken']);
    deleteCert.mockResolvedValue(false);
  });

  it('reports partial cleanup when the renewal config was removed despite the failure', async () => {
    fs.existsSync.mockReturnValue(false);

    await letsencryptMode();

    expect(logged(warnSpy, /renewal config was removed/)).toBe(true);
    expect(logged(warnSpy, /inert files may remain/)).toBe(true);
  });

  it('does not claim the certificate was deleted', async () => {
    fs.existsSync.mockReturnValue(false);

    await letsencryptMode();

    expect(logged(logSpy, /Certificate broken deleted/)).toBe(false);
  });

  it('reports a retryable failure when the renewal config survived', async () => {
    fs.existsSync.mockReturnValue(true);

    await letsencryptMode();

    expect(logged(errorSpy, /deletion failed and its renewal config remains/)).toBe(true);
    expect(logged(errorSpy, /retried on the next startup/)).toBe(true);
  });

  it('never removes live/archive residue by hand', async () => {
    fs.existsSync.mockReturnValue(false);

    await letsencryptMode();

    expect(command).not.toHaveBeenCalledWith(expect.stringMatching(/\brm\b/));
    expect(command).not.toHaveBeenCalledWith(expect.stringContaining('/etc/letsencrypt/archive'));
  });

  it('stays non-fatal either way', async () => {
    fs.existsSync.mockReturnValue(false);
    await expect(letsencryptMode()).resolves.not.toThrow();

    fs.existsSync.mockReturnValue(true);
    await expect(letsencryptMode()).resolves.not.toThrow();
  });
});

// ──────────────────────────────────────────────
//  Zero configured Let's Encrypt sites
// ──────────────────────────────────────────────
describe('zero desired sites with an undiscoverable orphan', () => {
  beforeEach(() => {
    setConfig({});
    parseCerts.mockResolvedValue({});
    listRenewalStems.mockReturnValue(['broken']);
  });

  it('takes the slow path, because managed state exists', async () => {
    await letsencryptMode();

    expect(parseCerts).toHaveBeenCalled();
  });

  it('cleans up the orphan and then returns', async () => {
    await letsencryptMode();

    expect(deletedNames()).toEqual(['broken']);
    expect(createCert).not.toHaveBeenCalled();
    expect(command).not.toHaveBeenCalledWith(expect.stringContaining('crond'));
  });

  it('reports cleanup as complete when the orphan was removed', async () => {
    await letsencryptMode();

    expect(logged(logSpy, /certificate cleanup completed$/)).toBe(true);
  });

  it('qualifies the summary after a partial cleanup rather than reading as a clean success', async () => {
    // Nothing managed is left to reconcile, so this is not "incomplete" — but
    // the line should not contradict the partial-cleanup warning above it.
    deleteCert.mockResolvedValue(false);
    fs.existsSync.mockReturnValue(false);

    await letsencryptMode();

    expect(logged(logSpy, /certificate cleanup completed with warnings/)).toBe(true);
  });

  it('does not claim cleanup completed when the orphan survived', async () => {
    // The old message asserted completion unconditionally, even with a
    // renewal config left untouched.
    deleteCert.mockResolvedValue(false);
    fs.existsSync.mockReturnValue(true);

    await letsencryptMode();

    expect(logged(logSpy, /certificate cleanup completed/)).toBe(false);
    expect(logged(warnSpy, /certificate cleanup incomplete/)).toBe(true);
  });

  it('still skips Certbot entirely when there is no managed state at all', async () => {
    hasManagedCertbotState.mockReturnValue(false);

    await letsencryptMode();

    expect(parseCerts).not.toHaveBeenCalled();
    expect(listRenewalStems).not.toHaveBeenCalled();
    expect(deleteCert).not.toHaveBeenCalled();
  });
});

// ──────────────────────────────────────────────
//  The pre-existing discovered-lineage cleanup
// ──────────────────────────────────────────────
describe('discovered-lineage orphan cleanup is unchanged', () => {
  it('still deletes a healthy lineage that is no longer configured', async () => {
    setConfig({});
    parseCerts.mockResolvedValue({ old: lineage(['old.example.com']) });
    listRenewalStems.mockReturnValue(['old']);

    await letsencryptMode();

    expect(deletedNames()).toEqual(['old']);
  });

  it('does not delete it twice — a name belongs to exactly one category', async () => {
    setConfig({});
    parseCerts.mockResolvedValue({ old: lineage(['old.example.com']) });
    listRenewalStems.mockReturnValue(['old']);

    await letsencryptMode();

    expect(deleteCert).toHaveBeenCalledTimes(1);
  });

  it('separates the two categories when both are present', async () => {
    setConfig({});
    parseCerts.mockResolvedValue({ old: lineage(['old.example.com']) });
    listRenewalStems.mockReturnValue(['old', 'broken']);

    await letsencryptMode();

    expect(deletedNames().sort()).toEqual(['broken', 'old']);
    expect(deleteCert).toHaveBeenCalledTimes(2);
  });
});

// ──────────────────────────────────────────────
//  Issuance suppression
// ──────────────────────────────────────────────
//
// Verified against the pinned Certbot 5.6: `certonly --cert-name <id>` cannot
// repair a lineage whose renewal config it cannot read. Certbot fails to
// construct the existing lineage, takes the new-certificate path, finds
// <id>.conf already holding the name, and persists the result as <id>-0001 —
// which matches no configured site and is deleted as an orphan on the next
// startup. Issuing therefore spends a real certificate on something this image
// immediately discards, so these sites are skipped entirely.

const suppressionWarned = () => logged(warnSpy, /Issuance suppressed/);
const invalidConfAttempted = (id) =>
  createConf.mock.calls.some(([certId, arg]) => certId === id && arg && arg.status === 'invalid');

describe('a desired undiscoverable lineage does not trigger issuance', () => {
  beforeEach(() => {
    parseCerts.mockResolvedValue({});
    listRenewalStems.mockReturnValue(['A']);
  });

  it.each([
    ['letsencrypt', { mode: 'letsencrypt', names: ['a.example.com'] }],
    ['letsencrypt-staging', { mode: 'letsencrypt-staging', names: ['a.example.com'] }],
    // An omitted mode defaults to letsencrypt, so it is suppressed too.
    ['omitted mode', { names: ['a.example.com'] }],
  ])('never calls createCert for a %s site', async (_label, entry) => {
    setConfig({ A: entry });

    await letsencryptMode();

    expect(createCert).not.toHaveBeenCalled();
  });

  it('does not delete the lineage either', async () => {
    setConfig({ A: { mode: 'letsencrypt', names: ['a.example.com'] } });

    await letsencryptMode();

    expect(deleteCert).not.toHaveBeenCalled();
  });

  it('explains why issuance was suppressed', async () => {
    setConfig({ A: { mode: 'letsencrypt', names: ['a.example.com'] } });

    await letsencryptMode();

    expect(suppressionWarned()).toBe(true);
    expect(logged(warnSpy, /A-0001/)).toBe(true);
  });

  it('no longer claims the certificate is being created', async () => {
    // "does not exist — creating" is now known to be misleading here: the
    // lineage does exist, Certbot just cannot read it.
    setConfig({ A: { mode: 'letsencrypt', names: ['a.example.com'] } });

    await letsencryptMode();

    expect(logged(logSpy, /Certificate A does not exist — creating/)).toBe(false);
  });

  it('does not write any SSL configuration as a side effect', async () => {
    // A suppressed site keeps real certificate material on disk that Certbot
    // cannot read, so writing a fragment here would misrepresent what is
    // actually there — and it would not be served either, since nothing links
    // this site while it has no parsed certificate.
    setConfig({ A: { mode: 'letsencrypt', names: ['a.example.com'] } });

    await letsencryptMode();

    expect(invalidConfAttempted('A')).toBe(false);
    expect(createConf).not.toHaveBeenCalled();
  });

  it('reports the site honestly in the summary', async () => {
    setConfig({ A: { mode: 'letsencrypt', names: ['a.example.com'] } });

    await letsencryptMode();

    expect(logged(logSpy, /- A: undiscoverable — issuance suppressed/)).toBe(true);
  });

  it('completes startup rather than failing', async () => {
    setConfig({ A: { mode: 'letsencrypt', names: ['a.example.com'] } });

    await expect(letsencryptMode()).resolves.not.toThrow();
  });
});

describe('suppression does not reach sites it should not', () => {
  // The critical regression: "certificate does not exist" must not become
  // "never issue certificates". Only local renewal state proving the cert-name
  // is already occupied suppresses issuance.
  it('still issues for a genuinely new site with no renewal state', async () => {
    setConfig({ A: { mode: 'letsencrypt', names: ['a.example.com'] } });
    parseCerts.mockResolvedValue({});
    listRenewalStems.mockReturnValue([]);
    // A brand-new site occupies nothing: no renewal config, no live/, no
    // archive/. The suite's default (everything exists) would instead make the
    // slot read as local residue, which is a different state entirely.
    fs.existsSync.mockReturnValue(false);

    await letsencryptMode();

    expect(createCert).toHaveBeenCalledWith('A', { account: null });
    expect(suppressionWarned()).toBe(false);
  });

  it('leaves a healthy discoverable site untouched', async () => {
    setConfig({ A: { mode: 'letsencrypt', names: ['a.example.com'] } });
    parseCerts.mockResolvedValue({ A: lineage(['a.example.com']) });
    listRenewalStems.mockReturnValue(['A']);

    await letsencryptMode();

    expect(createCert).not.toHaveBeenCalled();
    expect(deleteCert).not.toHaveBeenCalled();
    expect(suppressionWarned()).toBe(false);
    expect(createConf).toHaveBeenCalledWith('A', expect.objectContaining({ status: 'valid' }));
  });

  it('still deletes an undiscoverable lineage that is no longer desired', async () => {
    // Option D is unchanged: suppression only covers sites still configured.
    setConfig({});
    parseCerts.mockResolvedValue({});
    listRenewalStems.mockReturnValue(['broken']);

    await letsencryptMode();

    expect(deletedNames()).toEqual(['broken']);
    expect(suppressionWarned()).toBe(false);
  });
});

describe('suppression is per site', () => {
  it('suppresses the damaged site while the healthy one proceeds', async () => {
    setConfig({
      good: { mode: 'letsencrypt', names: ['good.example.com'] },
      broken: { mode: 'letsencrypt', names: ['b.example.com'] },
    });
    parseCerts.mockResolvedValue({ good: lineage(['good.example.com']) });
    listRenewalStems.mockReturnValue(['good', 'broken']);

    await letsencryptMode();

    expect(createCert).not.toHaveBeenCalled();
    expect(deleteCert).not.toHaveBeenCalled();
    expect(suppressionWarned()).toBe(true);
    // good still completes its normal path.
    expect(createConf).toHaveBeenCalledWith('good', expect.objectContaining({ status: 'valid' }));
    expect(configFiles).toHaveBeenCalledWith('good', 'valid', undefined, ['good.example.com']);
    // broken gets neither SSL configuration nor a link.
    expect(invalidConfAttempted('broken')).toBe(false);
    expect(configFiles).not.toHaveBeenCalledWith('broken', expect.anything(), expect.anything(), expect.anything());
  });
});

describe('a lineage left over from the historical issue-then-delete cycle', () => {
  // A deployment that already ran the old code may hold a healthy A-0001
  // alongside the corrupt A. Cleanup of the sibling is unchanged, and no
  // replacement is issued to take its place.
  it('cleans up the suffixed orphan without issuing a replacement', async () => {
    setConfig({ A: { mode: 'letsencrypt', names: ['a.example.com'] } });
    parseCerts.mockResolvedValue({ 'A-0001': lineage(['a.example.com']) });
    listRenewalStems.mockReturnValue(['A', 'A-0001']);

    await letsencryptMode();

    expect(deletedNames()).toEqual(['A-0001']);
    expect(createCert).not.toHaveBeenCalled();
    expect(suppressionWarned()).toBe(true);
  });
});
