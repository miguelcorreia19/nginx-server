// Mocks must be declared before any require of the module under test.
jest.mock('fs', () => ({
  existsSync: jest.fn(),
  readdirSync: jest.fn(),
}));
jest.mock('../utils.js', () => ({
  command: jest.fn(),
  // The backup copy lives on commandSafe now, so "discovery copies nothing"
  // has to be asserted against this helper too, not just the shell one.
  commandSafe: jest.fn(),
}));
jest.mock('luxon', () => ({ DateTime: { fromJSDate: jest.fn(() => 'mock-validity') } }));

const fs = require('fs');
const { command, commandSafe } = require('../utils.js');
const { parseCerts } = require('../letsencrypt/utils.js');

const NO_CERTS_OUTPUT = 'No certificates found.';

const ENV_KEYS = ['CERTBOT_BACKUP', 'CERTBOT_BACKUP_PATH'];
const savedEnv = {};

beforeEach(() => {
  jest.clearAllMocks();
  for (const key of ENV_KEYS) {
    savedEnv[key] = process.env[key];
    delete process.env[key];
  }
});

afterEach(() => {
  for (const key of ENV_KEYS) {
    if (savedEnv[key] === undefined) delete process.env[key];
    else process.env[key] = savedEnv[key];
  }
});

describe('parseCerts — certbot query failure propagation', () => {
  it('throws (does not return a {error, msg} sentinel) when "certbot certificates" fails', async () => {
    command.mockRejectedValueOnce({ error: 'certbot: command not found' });

    await expect(parseCerts()).rejects.toThrow(/Failed to query certbot certificates/);
  });

  it('includes the underlying command error in the thrown message', async () => {
    command.mockRejectedValueOnce({ error: 'connection refused' });

    await expect(parseCerts()).rejects.toThrow(/connection refused/);
  });
});

// The nine tests that used to live here exercised parseCerts(true): a bulk
// copy of the whole backup over /etc/letsencrypt whenever Certbot reported no
// certificates at all. That path is gone — recovery is now per-lineage, from a
// backup validated in isolation (validate_backup.js) and installed by a
// crash-safe transaction. What remains worth pinning is the invariant that
// replaced it: discovery reads, and only reads.
describe('parseCerts — discovery is pure', () => {
  it('never touches the backup, even when one is configured and populated', async () => {
    process.env.CERTBOT_BACKUP = 'true';
    process.env.CERTBOT_BACKUP_PATH = '/backup';
    fs.existsSync.mockReturnValue(true);
    fs.readdirSync.mockReturnValue(['README', 'example.com']);
    command.mockResolvedValueOnce(NO_CERTS_OUTPUT);

    const result = await parseCerts();

    expect(fs.existsSync).not.toHaveBeenCalled();
    expect(fs.readdirSync).not.toHaveBeenCalled();
    expect(result).toEqual({});
  });

  it('runs exactly one command and copies nothing', async () => {
    process.env.CERTBOT_BACKUP = 'true';
    process.env.CERTBOT_BACKUP_PATH = '/backup';
    fs.existsSync.mockReturnValue(true);
    fs.readdirSync.mockReturnValue(['example.com']);
    command.mockResolvedValueOnce(NO_CERTS_OUTPUT);

    await parseCerts();

    expect(command).toHaveBeenCalledTimes(1);
    expect(command).toHaveBeenCalledWith('certbot certificates');
    expect(command).not.toHaveBeenCalledWith(expect.stringContaining('cp -rf'));
    // No copy on either helper: the bulk backup write moved from a shell glob
    // to per-entry execFile calls, and discovery must issue neither.
    expect(commandSafe).not.toHaveBeenCalled();
  });

  it('takes no arguments — there is no restore mode left to ask for', () => {
    expect(parseCerts.length).toBe(0);
  });
});

// ──────────────────────────────────────────────
//  Certificate block parsing — Certbot 5.6 output
// ──────────────────────────────────────────────
//
// The image pins one Certbot package (see Dockerfile), so there is exactly one
// supported `certbot certificates` output format and these exercise the real
// parseCerts() against it. The fields it reads are the same from 5.6.0 to the
// pinned 5.12.1.
//
// They exist because the parser previously went untested against reality:
// every handler test mocks parseCerts() and hands the handler a ready-made
// object, so when Certbot renamed the domain field to "Identifiers:" nothing
// noticed that the parser still looked for the older "Domains:" — cert_domains
// silently became undefined until something downstream called .filter() on it.
//
// The fixture is transcribed from `certbot certificates` run against Certbot
// 5.6.0 in this project's own image (two lineages, one of them with two
// identifiers), not from what the parser expects to receive.

const certbotOutput = (blocks) => `
- - - - - - - - - - - - - - - - - - - - - - - - - - - - - - - - - - - - - - - -
Found the following certs:
${blocks.map(({ name, identifiers, serial }) => `  Certificate Name: ${name}
    Serial Number: ${serial}
    Key Type: RSA
    Identifiers: ${identifiers}
    Expiry Date: 2026-09-26 23:25:50+00:00 (VALID: 29 days)
    Certificate Path: /etc/letsencrypt/live/${name}/fullchain.pem
    Private Key Path: /etc/letsencrypt/live/${name}/privkey.pem`).join('\n')}
- - - - - - - - - - - - - - - - - - - - - - - - - - - - - - - - - - - - - - - -
`;

const EXAMPLE = { name: 'example', identifiers: 'example.com www.example.com', serial: '3d8b2f29c9fa34921b3037ebdb6d5a1cad080173' };
const OTHER = { name: 'other', identifiers: 'other.example.org', serial: '1f90126eda799af7ad67455af687c7116666a53f' };

// Strips the identifier field from the first block only.
const withoutIdentifiers = (blocks) =>
  certbotOutput(blocks).replace(/^ *Identifiers:.*$/m, '    Key Usage: Digital Signature');

describe('parseCerts — Certbot 5.6 "Identifiers:" output', () => {
  it('parses the identifier list into cert_domains', async () => {
    command.mockResolvedValueOnce(certbotOutput([EXAMPLE]));

    const result = await parseCerts();

    expect(result.example.cert_domains).toEqual(['example.com', 'www.example.com']);
  });

  it('parses every other field alongside it', async () => {
    command.mockResolvedValueOnce(certbotOutput([EXAMPLE]));

    const result = await parseCerts();

    expect(result.example).toEqual({
      cert_path: '/etc/letsencrypt/live/example/fullchain.pem',
      cert_key_path: '/etc/letsencrypt/live/example/privkey.pem',
      cert_domains: ['example.com', 'www.example.com'],
      status: 'valid',
      validity: 'mock-validity',
    });
  });
});

// Verbatim stdout of `certbot certificates` under the pinned Certbot 5.12.1 in
// this image (Pebble-issued ECDSA lineages). Since 5.12 the "Key Type:" line
// also shows the key's strength, in parentheses; nothing else changed from
// 5.10.0. The parser reads the expiry up to the next "(", so a parenthesis
// earlier in the block must not end up in any field.
const CERTBOT_5_12_OUTPUT = `
- - - - - - - - - - - - - - - - - - - - - - - - - - - - - - - - - - - - - - - -
Found the following certs:
  Certificate Name: api
    Serial Number: 87282fd55b5a05b
    Key Type: ECDSA (P-384)
    Identifiers: api.example.test
    Expiry Date: 2026-12-28 18:10:34+00:00 (VALID: 0 hour(s))
    Certificate Path: /etc/letsencrypt/live/api/fullchain.pem
    Private Key Path: /etc/letsencrypt/live/api/privkey.pem
  Certificate Name: legacy
    Serial Number: 6fe43b792c2535a8
    Key Type: ECDSA (P-384)
    Identifiers: legacy.example.test
    Expiry Date: 2026-12-28 18:10:41+00:00 (VALID: 0 hour(s))
    Certificate Path: /etc/letsencrypt/live/legacy/fullchain.pem
    Private Key Path: /etc/letsencrypt/live/legacy/privkey.pem
- - - - - - - - - - - - - - - - - - - - - - - - - - - - - - - - - - - - - - - -
`;

describe('parseCerts — Certbot 5.12.1 output', () => {
  it('parses a listing transcribed from the pinned Certbot 5.12.1', async () => {
    command.mockResolvedValueOnce(CERTBOT_5_12_OUTPUT);

    const result = await parseCerts();

    const lineage = (id) => ({
      cert_path: `/etc/letsencrypt/live/${id}/fullchain.pem`,
      cert_key_path: `/etc/letsencrypt/live/${id}/privkey.pem`,
      cert_domains: [`${id}.example.test`],
      status: 'valid',
      validity: 'mock-validity',
    });
    expect(result).toEqual({ api: lineage('api'), legacy: lineage('legacy') });
  });
});

describe('parseCerts — multiple certificate blocks', () => {
  it('keeps each block\'s identifiers to itself', async () => {
    command.mockResolvedValueOnce(certbotOutput([EXAMPLE, OTHER]));

    const result = await parseCerts();

    expect(Object.keys(result)).toEqual(['example', 'other']);
    expect(result.example.cert_domains).toEqual(['example.com', 'www.example.com']);
    expect(result.other.cert_domains).toEqual(['other.example.org']);
    expect(result.other.cert_path).toBe('/etc/letsencrypt/live/other/fullchain.pem');
  });
});

describe('parseCerts — indentation and separator tolerance', () => {
  it('does not depend on an exact number of spaces before the field', async () => {
    command.mockResolvedValueOnce(
      certbotOutput([EXAMPLE]).replace('    Identifiers:', '        Identifiers:')
    );

    const result = await parseCerts();

    expect(result.example.cert_domains).toEqual(['example.com', 'www.example.com']);
  });

  it('splits identifiers on any run of whitespace', async () => {
    command.mockResolvedValueOnce(
      certbotOutput([EXAMPLE]).replace('example.com www.example.com', 'example.com   www.example.com')
    );

    const result = await parseCerts();

    expect(result.example.cert_domains).toEqual(['example.com', 'www.example.com']);
  });
});

describe('parseCerts — a block without "Identifiers:" fails at the parser', () => {
  // Unsupported output must surface as a clear parser error, never as an
  // undefined field that becomes a TypeError in checkCertFiles() several steps
  // later.
  it('rejects, naming the affected certificate', async () => {
    command.mockResolvedValueOnce(withoutIdentifiers([{ ...EXAMPLE, name: 'broken' }]));

    await expect(parseCerts()).rejects.toThrow(/broken/);
  });

  it('says which field it looked for', async () => {
    command.mockResolvedValueOnce(withoutIdentifiers([{ ...EXAMPLE, name: 'broken' }]));

    await expect(parseCerts()).rejects.toThrow(/no "Identifiers:" field/);
  });

  it('is a parser error, not a downstream TypeError', async () => {
    command.mockResolvedValueOnce(withoutIdentifiers([{ ...EXAMPLE, name: 'broken' }]));
    await expect(parseCerts()).rejects.toThrow(/Failed to parse "certbot certificates" output/);

    command.mockResolvedValueOnce(withoutIdentifiers([{ ...EXAMPLE, name: 'broken' }]));
    await expect(parseCerts()).rejects.not.toBeInstanceOf(TypeError);
  });

  // Field lookups scan forward from the start of the block, so an unbounded
  // search would let a block missing the field adopt the *next* certificate's
  // identifiers — a wrong domain list is worse than a detected failure, because
  // checkCertFiles() would act on it and needlessly recreate the certificate.
  it('does not inherit the following block\'s identifiers', async () => {
    command.mockResolvedValueOnce(withoutIdentifiers([{ ...EXAMPLE, name: 'broken' }, OTHER]));

    await expect(parseCerts()).rejects.toThrow(/broken/);
  });
});

describe('parseCerts — the supported Certbot version is a contract, not a guess', () => {
  // Pre-5.6 Certbot labelled this field "Domains:". The image pins
  // certbot=5.6.0-r0, so that output is out of contract: it must fail visibly
  // at the parser rather than be quietly accommodated. This is the deliberate
  // reversal of the temporary dual-label compatibility.
  it('rejects pre-5.6 "Domains:" output instead of accepting it', async () => {
    const legacy = certbotOutput([EXAMPLE]).replace('Identifiers:', 'Domains:');

    command.mockResolvedValueOnce(legacy);

    await expect(parseCerts()).rejects.toThrow(/no "Identifiers:" field/);
  });
});

describe('parseCerts — cert_domains is always usable on a successful parse', () => {
  it('returns a populated array for every entry', async () => {
    command.mockResolvedValueOnce(certbotOutput([EXAMPLE, OTHER]));

    const result = await parseCerts();

    for (const [id, cert] of Object.entries(result)) {
      expect(Array.isArray(cert.cert_domains)).toBe(true);
      expect(cert.cert_domains.length).toBeGreaterThan(0);
      // The exact operation that used to throw once cert_domains was undefined.
      expect(() => cert.cert_domains.filter((c) => c === id)).not.toThrow();
    }
  });
});

// ──────────────────────────────────────────────
//  The parser as a standalone function
// ──────────────────────────────────────────────
//
// parseCerts() delegates its block scraping to this pure function so the
// sandbox backup validator can reuse the one parser instead of growing a second
// reading of the same Certbot output. The tests above already pin the behaviour
// through parseCerts(); these pin the extracted function directly, since it is
// now a shared surface.
describe('parseCertbotCertificatesOutput — the shared parser', () => {
  const { parseCertbotCertificatesOutput, certbotReportedNoCertificates } =
    require('../letsencrypt/utils.js');

  it('parses without executing anything', () => {
    const result = parseCertbotCertificatesOutput(certbotOutput([EXAMPLE, OTHER]));

    expect(Object.keys(result)).toEqual(['example', 'other']);
    expect(result.example.cert_domains).toEqual(['example.com', 'www.example.com']);
    expect(result.other.cert_domains).toEqual(['other.example.org']);
    expect(command).not.toHaveBeenCalled();
  });

  it('keeps the strict Identifiers: contract', () => {
    const legacy = certbotOutput([EXAMPLE]).replace('Identifiers:', 'Domains:');

    expect(() => parseCertbotCertificatesOutput(legacy)).toThrow(/no "Identifiers:" field/);
  });

  it('keeps the block-bounded lookup', () => {
    const broken = certbotOutput([{ ...EXAMPLE, name: 'broken' }, OTHER])
      .replace(/^ *Identifiers:.*$/m, '    Key Usage: Digital Signature');

    expect(() => parseCertbotCertificatesOutput(broken)).toThrow(/broken/);
  });

  it('recognises the no-certificates report separately', () => {
    expect(certbotReportedNoCertificates('No certificates found.')).toBe(true);
    expect(certbotReportedNoCertificates(certbotOutput([EXAMPLE]))).toBe(false);
  });
});

// ──────────────────────────────────────────────
//  An empty successful response is outside the contract
// ──────────────────────────────────────────────
//
// command()/commandSafe() resolve with *no value* when a command exits 0 having
// written nothing to stdout, so an empty Certbot response reaches the parser as
// `undefined` rather than as a string. Every scan in the parser then failed on
// it with a raw `TypeError: Cannot read properties of undefined (reading
// 'indexOf')`, which told an operator nothing about what had actually gone
// wrong.
//
// Reproduced during runtime validation only by substituting a stub binary: real
// Certbot 5.6.0 either exits 0 with output — a listing, "No certificates
// found.", or an invalid-renewal-config diagnostic — or exits non-zero with
// none, which the command layer already rejects. The guard exists because the
// parser should not depend on that external invariant holding, not because a
// reachable Certbot state produces it.
describe('parseCertbotCertificatesOutput — empty successful output', () => {
  const { parseCertbotCertificatesOutput } = require('../letsencrypt/utils.js');
  const EMPTY_RESPONSE = /reported success but produced no output/;

  it.each([
    ['undefined — what an empty stdout actually resolves to', undefined],
    ['null', null],
    ['an empty string', ''],
    ['spaces', '   '],
    ['a bare newline', '\n'],
    ['CRLF', '\r\n'],
    ['mixed blank whitespace', ' \t\n \r\n '],
  ])('rejects %s', (_label, output) => {
    expect(() => parseCertbotCertificatesOutput(output)).toThrow(EMPTY_RESPONSE);
  });

  it('fails with an application error, never a raw TypeError', () => {
    // The whole point of the guard: the operator-facing diagnostic must not be
    // the parser tripping over its own input.
    expect(() => parseCertbotCertificatesOutput(undefined)).not.toThrow(TypeError);
    try {
      parseCertbotCertificatesOutput(undefined);
      throw new Error('expected a throw');
    } catch (err) {
      expect(err).toBeInstanceOf(Error);
      expect(err.message).not.toMatch(/indexOf/);
      expect(err.message).toMatch(/certbot certificates/);
    }
  });

  it('does not quietly report zero certificates', () => {
    // Silence is evidence of nothing, and this result decides which lineages
    // get deleted or reissued — so it must not be read as an empty set.
    expect(() => parseCertbotCertificatesOutput('')).toThrow();
    expect(parseCertbotCertificatesOutput('No certificates found.')).toEqual({});
  });

  it('says what it expected instead', () => {
    expect(() => parseCertbotCertificatesOutput('')).toThrow(/No certificates found/);
  });
});

describe('parseCerts — an empty successful command response', () => {
  it('surfaces the empty-output diagnostic rather than a TypeError', async () => {
    // command() resolving with no argument is exactly what an exit-0 run that
    // wrote nothing to stdout produces.
    command.mockResolvedValueOnce(undefined);

    await expect(parseCerts()).rejects.toThrow(/reported success but produced no output/);
  });

  it('rejects a blank string response too', async () => {
    command.mockResolvedValueOnce('   \n');

    await expect(parseCerts()).rejects.toThrow(/reported success but produced no output/);
  });

  it('returns nothing rather than throwing for the real no-certificates report', async () => {
    command.mockResolvedValueOnce(NO_CERTS_OUTPUT);

    await expect(parseCerts()).resolves.toEqual({});
  });

  it('still parses a real certificate listing unchanged', async () => {
    command.mockResolvedValueOnce(certbotOutput([EXAMPLE]));

    const result = await parseCerts();

    expect(Object.keys(result)).toEqual(['example']);
    expect(result.example.cert_domains).toEqual(['example.com', 'www.example.com']);
  });

  it('leaves non-empty malformed output on its existing path', async () => {
    // The invalid-renewal-config report Certbot 5.6 prints for an unparseable
    // lineage: non-empty, no certificate blocks. It must keep yielding an empty
    // map, which is what drives the undiscoverable-lineage handling — not the
    // new fatal guard.
    command.mockResolvedValueOnce(
      '\n- - - - -\n\nThe following renewal configurations were invalid:\n' +
      '  /etc/letsencrypt/renewal/main.conf\n- - - - -\n'
    );

    await expect(parseCerts()).resolves.toEqual({});
  });

  it('keeps command failures on the existing rejection path', async () => {
    command.mockRejectedValueOnce({ error: 'Permission denied' });

    await expect(parseCerts()).rejects.toThrow(/Failed to query certbot certificates/);
  });
});
