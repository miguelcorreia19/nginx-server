// Choosing the ACME account a certificate is requested with
// (js/letsencrypt/issuance_account.js), and passing it to Certbot
// (createCert in js/letsencrypt/manage_certs.js).
//
// The defect: with two or more accounts for one ACME server — legitimate state
// since 5.1.5 restores every account an installed certificate renews with —
// `certbot certonly` cannot choose one non-interactively and stops with
// "Please choose an account", so no new certificate could be requested at all.
//
// Which server a request goes to, and which accounts Certbot can load there,
// come from certbot_account.py (Certbot's own parser and account storage);
// that half runs against the real Certbot in
// tests/integration/letsencrypt-account-restore.sh. Here its answer is given,
// and what is tested is the decision taken from it and what reaches Certbot.

const mockConfig = {};
jest.mock('../config.json', () => mockConfig, { virtual: true });

jest.mock('../utils.js', () => ({
  commandSafe: jest.fn(),
}));

const fs = require('fs');
const os = require('os');
const path = require('path');

const { commandSafe } = require('../utils.js');
const {
  decideAccount,
  probeAccounts,
  selectIssuanceAccount,
  serversHoldingAccount,
} = require('../letsencrypt/issuance_account.js');
const { createCert, certonlyArgs } = require('../letsencrypt/manage_certs.js');

const PROD = 'https://acme-v02.api.letsencrypt.org/directory';
const STAGING = 'https://acme-staging-v02.api.letsencrypt.org/directory';
const A = '384619dec544b70532cdf52d7dd7bc81';
const B = '09701cb653cbd20d436ead9fb56aa711';
const C = 'dcbf4736bab772e03e3e0603300d3d82';

const probe = (accounts, extra = {}) => ({ server: PROD, accounts, unusable: [], ...extra });

const setConfig = (config) => {
  for (const key of Object.keys(mockConfig)) delete mockConfig[key];
  Object.assign(mockConfig, config);
};

beforeEach(() => {
  jest.clearAllMocks();
  setConfig({ new: { names: ['new.example.com', 'www.new.example.com'], mode: 'letsencrypt', email: 'ops@example.com' } });
  jest.spyOn(console, 'error').mockImplementation(() => {});
});

afterEach(() => jest.restoreAllMocks());

// ──────────────────────────────────────────────
//  The selection rules
// ──────────────────────────────────────────────
describe('decideAccount — a new certificate', () => {
  it('passes no account when the server has none, so Certbot registers the first one', () => {
    expect(decideAccount({ probe: probe([]) })).toEqual({ ok: true, account: null, source: 'register' });
  });

  it('uses the only account without any configuration', () => {
    expect(decideAccount({ probe: probe([A]) })).toEqual({ ok: true, account: A, source: 'single' });
  });

  it('chooses none of several accounts, and says what to set', () => {
    const result = decideAccount({ probe: probe([A, B]) });

    expect(result).toEqual(expect.objectContaining({ ok: false, reason: 'ambiguous' }));
    expect(result.account).toBeUndefined();
    expect(result.message).toBe(
      `2 ACME accounts exist for ${PROD} (${A}, ${B}) and config.json does not say which one to use, ` +
      'so no certificate was requested. Set "account" on this entry to one of them.'
    );
  });

  it('is never resolved by order: every ordering of the same accounts is refused', () => {
    for (const accounts of [[A, B, C], [C, B, A], [B, A, C]]) {
      expect(decideAccount({ probe: probe(accounts) })).toEqual(expect.objectContaining({ ok: false, reason: 'ambiguous' }));
    }
  });

  it('uses the account config.json names when several exist', () => {
    expect(decideAccount({ probe: probe([A, B]), preference: B })).toEqual({ ok: true, account: B, source: 'preference' });
  });

  it('refuses a preferred account the server does not have, and does not substitute the only other one', () => {
    const result = decideAccount({ probe: probe([A]), preference: B });

    expect(result).toEqual(expect.objectContaining({ ok: false, reason: 'preferred-account-unavailable' }));
    expect(result.message).toBe(
      `config.json selects ACME account ${B}, but no such account exists for ${PROD}. No other account is used in its place. ` +
      `Usable accounts for ${PROD}: ${A}.`
    );
  });

  it('refuses a preferred account when the server has no account at all, instead of registering one', () => {
    const result = decideAccount({ probe: probe([]), preference: B });

    expect(result.ok).toBe(false);
    expect(result.message).toMatch(/No usable account exists for .*: remove "account" to let Certbot register one\./);
  });

  it('refuses a preferred account that belongs to a different ACME server, and names it', () => {
    const result = decideAccount({
      probe: probe([A], { server: STAGING }),
      preference: B,
      elsewhere: ['acme-v02.api.letsencrypt.org/directory'],
    });

    expect(result.ok).toBe(false);
    expect(result.message).toContain(
      `it belongs to a different ACME server (accounts/acme-v02.api.letsencrypt.org/directory), not ${STAGING}`
    );
  });

  it('refuses a preferred account whose data Certbot cannot load, giving only the error type', () => {
    const result = decideAccount({ probe: probe([A], { unusable: [{ id: B, error: 'DeserializationError' }] }), preference: B });

    expect(result.ok).toBe(false);
    expect(result.message).toContain(`config.json selects ACME account ${B}, but its files for ${PROD} cannot be loaded (DeserializationError).`);
  });

  it('ignores unusable account data when counting: one loadable account is still the only one', () => {
    expect(decideAccount({ probe: probe([A], { unusable: [{ id: B, error: 'AccountStorageError' }] }) }))
      .toEqual({ ok: true, account: A, source: 'single' });
  });

  it('never takes an account from a different server: accounts elsewhere do not count', () => {
    // The probe lists only the accounts of the server the request goes to.
    expect(decideAccount({ probe: probe([], { server: STAGING }), elsewhere: ['acme-v02.api.letsencrypt.org/directory'] }))
      .toEqual({ ok: true, account: null, source: 'register' });
  });
});

describe('decideAccount — replacing an existing lineage', () => {
  it('keeps the lineage\'s own account, whatever config.json prefers', () => {
    expect(decideAccount({ probe: probe([A, B]), preference: B, lineage: { account: A, server: PROD } }))
      .toEqual({ ok: true, account: A, source: 'lineage' });
  });

  it('keeps the lineage\'s account even when it is one of several and nothing is configured', () => {
    expect(decideAccount({ probe: probe([A, B]), lineage: { account: B, server: PROD } }))
      .toEqual({ ok: true, account: B, source: 'lineage' });
  });

  it('treats the request as new when the lineage was issued by another server', () => {
    const result = decideAccount({ probe: probe([A, B]), preference: A, lineage: { account: C, server: STAGING } });

    expect(result).toEqual(expect.objectContaining({ ok: true, account: A, source: 'preference' }));
    expect(result.note).toContain(`its current certificate was issued by ${STAGING}, not ${PROD}`);
  });

  it('treats the request as new when the lineage\'s account is gone, and still refuses to guess', () => {
    const result = decideAccount({ probe: probe([A, B]), lineage: { account: C, server: PROD } });

    expect(result).toEqual(expect.objectContaining({ ok: false, reason: 'ambiguous' }));
    expect(result.note).toBe(`its current account ${C} is not available on ${PROD}`);
  });
});

// ──────────────────────────────────────────────
//  Asking Certbot
// ──────────────────────────────────────────────
describe('probeAccounts', () => {
  it('asks Certbot with exactly the arguments certonly will get — and never with an account', async () => {
    commandSafe.mockResolvedValue(JSON.stringify(probe([A])));

    await probeAccounts('new');

    expect(commandSafe).toHaveBeenCalledTimes(1);
    const [bin, args] = commandSafe.mock.calls[0];
    expect(bin).toBe('python3');
    expect(args[0]).toMatch(/letsencrypt\/certbot_account\.py$/);
    expect(args.slice(1)).toEqual(['--', ...certonlyArgs('new')]);
    expect(args).not.toContain('--account');
  });

  it('asks about the staging server for a letsencrypt-staging entry', async () => {
    setConfig({ new: { names: ['new.example.com'], mode: 'letsencrypt-staging', email: 'ops@example.com' } });
    commandSafe.mockResolvedValue(JSON.stringify(probe([], { server: STAGING })));

    const result = await probeAccounts('new');

    expect(commandSafe.mock.calls[0][1]).toContain('--staging');
    expect(result.server).toBe(STAGING);
  });

  it('reports a configuration Certbot itself refuses', async () => {
    commandSafe.mockResolvedValue(JSON.stringify({ error: 'certbot-config', detail: '--server value conflicts with --staging' }));

    await expect(probeAccounts('new')).rejects.toThrow('Certbot refused the issuance settings: --server value conflicts with --staging');
  });

  it.each([
    ['no output', undefined],
    ['unreadable output', 'Traceback (most recent call last):'],
    ['an unexpected shape', JSON.stringify({ server: PROD })],
  ])('refuses %s', async (_label, output) => {
    commandSafe.mockResolvedValue(output);

    await expect(probeAccounts('new')).rejects.toThrow(/could not ask Certbot which ACME account to use/);
  });
});

describe('selectIssuanceAccount', () => {
  it('does not request when Certbot cannot be asked', async () => {
    commandSafe.mockRejectedValue({ error: 'spawn python3 ENOENT' });

    const result = await selectIssuanceAccount('new');

    expect(result).toEqual(expect.objectContaining({ ok: false, reason: 'probe-failed' }));
    expect(result.message).toMatch(/spawn python3 ENOENT\), so no certificate was requested\./);
  });

  it('reports the server it decided for', async () => {
    commandSafe.mockResolvedValue(JSON.stringify(probe([A])));

    expect(await selectIssuanceAccount('new')).toEqual({ ok: true, account: A, source: 'single', server: PROD });
  });

  it('is the same decision on every run with the same configuration and accounts', async () => {
    commandSafe.mockResolvedValue(JSON.stringify(probe([A, B])));

    const first = await selectIssuanceAccount('new', { preference: B });
    const second = await selectIssuanceAccount('new', { preference: B });

    expect(first).toEqual(second);
    expect(first.account).toBe(B);
  });
});

describe('serversHoldingAccount', () => {
  let root;
  beforeEach(() => { root = fs.mkdtempSync(path.join(os.tmpdir(), 'issuance-account-')); });
  afterEach(() => fs.rmSync(root, { recursive: true, force: true }));

  it('finds the server directories an account lives under, without following links', () => {
    fs.mkdirSync(path.join(root, 'accounts', 'acme-v02.api.letsencrypt.org', 'directory', A), { recursive: true });
    fs.mkdirSync(path.join(root, 'accounts', 'pebble:14000', 'dir', B), { recursive: true });
    fs.mkdirSync(path.join(root, 'elsewhere', A), { recursive: true });
    fs.symlinkSync(path.join(root, 'elsewhere'), path.join(root, 'accounts', 'linked'));

    expect(serversHoldingAccount(A, root)).toEqual(['acme-v02.api.letsencrypt.org/directory']);
    expect(serversHoldingAccount(C, root)).toEqual([]);
  });

  it('finds nothing when there is no accounts tree', () => {
    expect(serversHoldingAccount(A, root)).toEqual([]);
  });
});

// ──────────────────────────────────────────────
//  What reaches Certbot
// ──────────────────────────────────────────────
describe('createCert', () => {
  it('passes the chosen account as its own argument', async () => {
    commandSafe.mockResolvedValue('');

    expect(await createCert('new', { account: A })).toBe(true);

    expect(commandSafe).toHaveBeenCalledWith('certbot', [...certonlyArgs('new'), '--account', A]);
  });

  it('passes no account when none was chosen, as before', async () => {
    commandSafe.mockResolvedValue('');

    await createCert('new', { account: null });
    await createCert('new');

    expect(commandSafe.mock.calls[0][1]).toEqual(certonlyArgs('new'));
    expect(commandSafe.mock.calls[1][1]).toEqual(certonlyArgs('new'));
    expect(certonlyArgs('new')).not.toContain('--account');
  });

  it.each([
    ['an option', '--server=https://evil.example/dir'],
    ['a path', '../../../../etc/shadow'],
    ['shell syntax', `${A}; rm -rf /`],
    ['uppercase hex', A.toUpperCase()],
    ['a short value', A.slice(1)],
    ['a number', 42],
  ])('refuses %s as an account and never runs Certbot', async (_label, account) => {
    expect(await createCert('new', { account })).toBe(false);

    expect(commandSafe).not.toHaveBeenCalled();
  });
});
