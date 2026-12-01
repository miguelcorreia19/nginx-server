// The security-scan workflow's report and failure policy
// (.github/scripts/security-report.js, documented in docs/security-scanning.md).

const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const script = path.join(__dirname, '..', '..', '.github', 'scripts', 'security-report.js');
const {
  InputError, parseTrivyReport, pythonCoverage, parseNginxAdvisories, advisoryAffects, advisoryFixedVersion, evaluate,
} = require(script);

const vuln = (id, pkg, severity, installed, fixed, extra = {}) => ({
  VulnerabilityID: id, PkgName: pkg, Severity: severity, InstalledVersion: installed,
  FixedVersion: fixed, DataSource: { ID: 'alpine', Name: 'Alpine Secdb' }, Title: `${id} title`, ...extra,
});

const CRYPTOGRAPHY_METADATA = 'usr/lib/python3.14/site-packages/cryptography-47.0.0.dist-info/METADATA';
const CERTBOT_METADATA = 'usr/lib/python3.14/site-packages/certbot-5.6.0.dist-info/METADATA';
const pythonPackage = (Name, Version, FilePath) => ({ Name, Version, FilePath });

// Shaped like Trivy's own output: under --detection-priority comprehensive the
// Python result lists every distribution an apk package installed, at the
// metadata path that package's file list names.
function report({
  osVulns = [], libVulns = [], packages = [], nginx = '1.31.9-r1',
  pythonPackages = [pythonPackage('cryptography', '47.0.0', CRYPTOGRAPHY_METADATA)],
} = {}) {
  return {
    SchemaVersion: 2,
    ArtifactName: 'nginx-server:test',
    Metadata: { OS: { Family: 'alpine', Name: '3.24.4' }, RepoDigests: ['nginx-server@sha256:abc'] },
    Results: [
      {
        Target: 'nginx-server:test (alpine 3.24.4)', Class: 'os-pkgs', Type: 'alpine',
        Packages: [
          { Name: 'nginx', Version: nginx, InstalledFiles: ['usr/sbin/nginx'] },
          { Name: 'py3-cryptography', Version: '47.0.0-r0', InstalledFiles: [CRYPTOGRAPHY_METADATA] },
          ...packages,
        ],
        Vulnerabilities: osVulns,
      },
      { Target: 'Python', Class: 'lang-pkgs', Type: 'python-pkg', Packages: pythonPackages, Vulnerabilities: libVulns },
    ],
  };
}

// This image as the pinned Certbot stack installs it: certbot's own
// distribution next to the transitive py3-cryptography one.
const certbotImage = (options = {}) => report({
  packages: [{ Name: 'certbot', Version: '5.6.0-r0', InstalledFiles: ['usr/bin/certbot', CERTBOT_METADATA] }],
  pythonPackages: [
    pythonPackage('cryptography', '47.0.0', CRYPTOGRAPHY_METADATA),
    pythonPackage('certbot', '5.6.0', CERTBOT_METADATA),
  ],
  ...options,
});

// What Trivy writes when it skips the Python packages (for instance without
// --detection-priority comprehensive): no Python result at all.
const withoutPythonResult = (r) => ({ ...r, Results: r.Results.filter((x) => x.Type !== 'python-pkg') });

const appliedCryptographyFinding = (severity) => vuln('CVE-2026-1', 'cryptography', severity, '47.0.0', '50.0.0', {
  PkgPath: CRYPTOGRAPHY_METADATA,
  DataSource: { ID: 'ghsa', Name: 'GitHub Security Advisory pip' },
});

// One advisory as nginx.org's xsls/security.xsls renders it; a null severity
// leaves out the "Severity:" line, as nginx.org has since 2026-11-25.
const advisoryItem = (title, severity, cve, notVulnerable, vulnerable) =>
  `<li><p>${title}<br>${severity === null ? '' : `Severity: ${severity}<br>`}<a href="#">Advisory</a><br><a href="#">${cve}</a><br>Not vulnerable: ${notVulnerable}<br>Vulnerable: ${vulnerable}</p></li>`;

// The page around the list, reduced to what identifies it.
const advisoryPage = (items) => '<!DOCTYPE html PUBLIC "-//W3C//DTD HTML 4.01 Transitional//EN">\n'
  + '<html><head><meta charset="utf-8"><title>nginx security advisories</title></head><body>'
  + '<div id="menu"><ul><li>english<br></li><li><a href="../news.html">news</a></li><li>security<br></li></ul></div>'
  + `<div id="content"><h2>nginx security advisories</h2><ul>\n\n${items.map((li) => `${li}\n\n`).join('')}</ul></div>`
  + '<div id="footer">footer</div></body></html>\n';

const advisoriesHtml = advisoryPage([
  advisoryItem('Memory corruption in HTTP/2 flow control', '<b>major</b>', 'CVE-2026-123007', '1.31.9+, 1.30.7+', '1.9.5-1.31.8'),
  advisoryItem('Use-after-free in HTTP/3', 'medium', 'CVE-CVE-2026-121810', '1.31.9+, 1.30.7+', '1.25.0-1.31.8'),
  advisoryItem('Future issue', '<b>major</b>', 'CVE-2027-1', '1.31.10+', '1.31.0-1.31.9'),
  advisoryItem('Windows only', 'low', 'CVE-2010-1', '0.8.33+', 'nginx/Windows 0.7.52-0.8.32'),
  advisoryItem('Old issue', 'medium', 'CVE-2009-1', 'none', 'all'),
  advisoryItem('Minor issue', 'minor', 'CVE-2026-125283', '1.31.10+', '0.9.6-1.31.9'),
  advisoryItem('Not sanitized', 'none', 'CVE-2009-4487', 'none', 'all'),
  advisoryItem('Unrated issue', 'grave', 'CVE-2026-9', '1.31.10+', '1.31.0-1.31.9'),
  ...Array.from({ length: 6 }, (_, i) => advisoryItem(`Filler ${i}`, 'low', `CVE-2000-${i}`, '1.0.0+', '0.1.0-0.9.9')),
]);

describe('security report — failure policy', () => {
  it('fails on a HIGH OS-package finding that Alpine has fixed', () => {
    const result = evaluate({ report: report({ osVulns: [vuln('CVE-2026-2', 'curl', 'HIGH', '8.19.0-r0', '8.23.0-r0')] }) });
    expect(result.violations.map((f) => f.id)).toEqual(['CVE-2026-2']);
    expect(result.violations[0].evidence).toMatch(/Alpine secdb/);
  });

  it('fails on every CRITICAL finding, fixed or not', () => {
    const result = evaluate({ report: report({ osVulns: [vuln('CVE-2026-3', 'zlib', 'CRITICAL', '1.0-r0', '')] }) });
    expect(result.violations).toHaveLength(1);
    expect(result.violations[0].remediation.text).toBe('no fix published');
  });

  it('reports, but does not fail on, a HIGH finding with no fix published', () => {
    const result = evaluate({ report: report({ osVulns: [vuln('CVE-2026-4', 'musl', 'HIGH', '1.2.6-r3', '')] }) });
    expect(result.violations).toEqual([]);
    expect(result.findings).toHaveLength(1);
  });

  it('does not fail on a HIGH finding in a package only Alpine can rebuild, and says so', () => {
    const result = evaluate({ report: report({ libVulns: [appliedCryptographyFinding('HIGH')] }) });
    expect(result.violations).toEqual([]);
    const [finding] = result.findings;
    expect(finding.apkPackage).toBe('py3-cryptography-47.0.0-r0');
    expect(finding.remediation).toEqual({ actionable: false, text: expect.stringMatching(/no Alpine build yet/) });
    expect(finding.evidence).toMatch(/^triage:/);
  });

  it('still fails on a CRITICAL finding in an Alpine-managed language package', () => {
    const result = evaluate({ report: report({ libVulns: [appliedCryptographyFinding('CRITICAL')] }) });
    expect(result.violations).toHaveLength(1);
  });

  it('fails on a HIGH finding in a project-managed dependency that has a fix', () => {
    const npm = vuln('CVE-2026-5', 'luxon', 'HIGH', '3.7.2', '3.7.3', {
      PkgPath: 'home/scripts/js/node_modules/luxon/package.json', DataSource: { ID: 'ghsa', Name: 'GitHub Security Advisory npm' },
    });
    const result = evaluate({ report: report({ libVulns: [npm] }) });
    expect(result.violations.map((f) => f.remediation.text)).toEqual(['update the dependency to 3.7.3']);
  });

  it('never fails on MEDIUM or LOW findings', () => {
    const result = evaluate({ report: report({ osVulns: [
      vuln('CVE-2026-6', 'busybox', 'MEDIUM', '1.37.0-r30', '1.37.0-r31'),
      vuln('CVE-2026-7', 'busybox', 'LOW', '1.37.0-r30', '1.37.0-r31'),
    ] }) });
    expect(result.violations).toEqual([]);
  });
});

describe('security report — upstream base and published-image comparison', () => {
  const inherited = vuln('CVE-2026-10', 'musl', 'HIGH', '1.2.6-r3', '');
  const added = vuln('CVE-2026-11', 'certbot', 'HIGH', '5.6.0-r0', '');
  const clearedByBuild = vuln('CVE-2026-12', 'libcurl', 'HIGH', '8.19.0-r0', '8.23.0-r0');

  it('separates findings inherited from the base image from those this image adds', () => {
    const result = evaluate({
      report: report({ osVulns: [inherited, added] }),
      base: report({ osVulns: [inherited, clearedByBuild] }),
    });
    const origin = Object.fromEntries(result.findings.map((f) => [f.id, f.origin]));
    expect(origin).toEqual({ 'CVE-2026-10': 'upstream base image', 'CVE-2026-11': 'added by nginx-server' });
    expect(result.baseOnly.map((f) => f.id)).toEqual(['CVE-2026-12']);
  });

  it('marks the origin unknown when no base scan is available', () => {
    const result = evaluate({ report: report({ osVulns: [inherited] }) });
    expect(result.findings[0].origin).toBe('unknown');
    expect(result.baseOnly).toBeNull();
  });

  it('lists what a fresh rebuild clears and what it introduces', () => {
    const result = evaluate({
      report: report({ osVulns: [added] }),
      published: report({ osVulns: [clearedByBuild] }),
    });
    expect(result.comparison.clearedByRebuild.map((f) => f.id)).toEqual(['CVE-2026-12']);
    expect(result.comparison.newInRebuild.map((f) => f.id)).toEqual(['CVE-2026-11']);
    expect(result.comparison.publishedViolations).toBe(1);
    expect(result.rebuildRequired).toBe(true);
    expect(result.failed).toBe(true);
  });

  // Alpine fixing py3-cryptography is invisible to the daily policy (the
  // finding stays "fixed upstream only" in the published image), but a fresh
  // build no longer has it.
  it('fails the rebuild check when a fresh build clears a finding the daily policy only reports', () => {
    const result = evaluate({ report: report(), published: report({ libVulns: [appliedCryptographyFinding('HIGH')] }) });
    expect(result.violations).toEqual([]);
    expect(result.comparison.publishedViolations).toBe(0);
    expect(result.rebuildRequired).toBe(true);
  });

  it('passes when the fresh build clears nothing severe', () => {
    const same = report({ libVulns: [appliedCryptographyFinding('HIGH')] });
    const result = evaluate({ report: same, published: same });
    expect(result.rebuildRequired).toBe(false);
    expect(result.failed).toBe(false);
  });
});

describe('security report — nginx.org advisories', () => {
  const advisories = parseNginxAdvisories(advisoriesHtml);

  it('parses severity, CVE ids and version ranges from the advisory page', () => {
    expect(advisories[0]).toMatchObject({
      severity: 'major', ids: ['CVE-2026-123007'], notVulnerable: ['1.31.9+', '1.30.7+'], vulnerable: ['1.9.5-1.31.8'],
    });
    expect(advisories[1].ids).toEqual(['CVE-2026-121810']);
  });

  it('matches inclusive ranges, "all", "none" and ignores nginx/Windows-only entries', () => {
    expect(advisoryAffects(advisories[0], '1.31.8')).toBe(true);
    expect(advisoryAffects(advisories[0], '1.31.9')).toBe(false);
    expect(advisoryAffects(advisories[3], '0.8.0')).toBe(false);
    expect(advisoryAffects(advisories[4], '1.31.9')).toBe(true);
    expect(advisoryAffects({ ...advisories[4], vulnerable: ['none'] }, '1.31.9')).toBe(false);
  });

  it('picks the fixed release on the installed branch', () => {
    expect(advisoryFixedVersion(advisories[0], '1.31.4')).toBe('1.31.9');
    expect(advisoryFixedVersion(advisories[0], '1.30.5')).toBe('1.30.7');
    expect(advisoryFixedVersion(advisories[4], '1.31.9')).toBe('');
  });

  // Whether an nginx advisory fails depends on a fixed release existing for the
  // installed nginx, not on its rating: "major", "minor" and an unknown label
  // alike. "Old issue" and "Not sanitized" have no fix and do not fail.
  it('fails the policy on every nginx advisory with a fixed release affecting the installed nginx, whatever its rating', () => {
    const result = evaluate({ report: report(), nginxAdvisories: advisories });
    expect(result.violations.map((f) => [f.id, f.severity, f.fixed])).toEqual([
      ['CVE-2027-1', 'HIGH', '1.31.10'], ['CVE-2026-125283', 'LOW', '1.31.10'], ['CVE-2026-9', 'UNKNOWN', '1.31.10'],
    ]);
    expect(result.violations[0]).toMatchObject({ evidence: 'vendor advisory (nginx.org)' });
    expect(result.findings.filter((f) => f.kind === 'nginx.org' && !f.violation).map((f) => f.id).sort())
      .toEqual(['CVE-2009-1', 'CVE-2009-4487']);
  });

  // nginx.org rated below "medium" with "low", "minor" or "none"; all three are
  // ratings, so none of them is reported as UNKNOWN. The rating is shown, but
  // no longer decides whether a fixable advisory fails.
  it('reports nginx "minor" and "none" advisories as LOW, keeping nginx\'s wording', () => {
    const findings = Object.fromEntries(evaluate({ report: report(), nginxAdvisories: advisories }).findings
      .filter((f) => f.kind === 'nginx.org').map((f) => [f.id, f]));
    expect(findings['CVE-2026-125283']).toMatchObject({ severity: 'LOW', violation: true, title: 'Minor issue (nginx severity: minor)' });
    expect(findings['CVE-2009-4487']).toMatchObject({ severity: 'LOW', violation: false, title: 'Not sanitized (nginx severity: none)' });
  });

  it('still reports a severity label it does not know as UNKNOWN', () => {
    const result = evaluate({ report: report(), nginxAdvisories: advisories });
    expect(result.findings.find((f) => f.id === 'CVE-2026-9').severity).toBe('UNKNOWN');
  });

  it('refuses a page it cannot parse instead of reporting no advisories', () => {
    expect(() => parseNginxAdvisories('<html>moved</html>')).toThrow(InputError);
  });

  it('refuses a version range it does not understand', () => {
    expect(() => advisoryAffects({ title: 't', vulnerable: ['1.2.x'] }, '1.31.9')).toThrow(/unrecognised version range/);
  });
});

// Excerpts of the real page (see the comment at the top of each fixture): the
// same 15 advisories before and after nginx.org removed the "Severity:" lines on
// 2026-11-25, which made the previous parser drop every entry.
describe('security report — the nginx.org advisory page as published', () => {
  const fixture = (name) => fs.readFileSync(path.join(__dirname, 'fixtures', name), 'utf8');
  const unratedPage = fixture('nginx-advisories-unrated.html');
  const ratedPage = fixture('nginx-advisories-rated.html');
  const unrated = parseNginxAdvisories(unratedPage);
  const rated = parseNginxAdvisories(ratedPage);
  const byId = (list, id) => list.find((a) => a.ids.includes(id) || a.title === id);
  const nginxFindings = (advisories, nginx) => evaluate({ report: report({ nginx }), nginxAdvisories: advisories })
    .findings.filter((f) => f.kind === 'nginx.org');

  it('parses every advisory of the current, unrated format', () => {
    expect(unrated).toHaveLength(15);
    expect(unrated.every((a) => a.severity === null)).toBe(true);
    expect(byId(unrated, 'CVE-2026-132779')).toEqual({
      title: 'Excessive CPU usage in TLS 1.3 with ssl_early_data', severity: null, ids: ['CVE-2026-132779'],
      vulnerable: ['1.21.4-1.31.9'], notVulnerable: ['1.31.10+', '1.30.8+'],
    });
  });

  it('still parses the historical format with "Severity:" lines, to the same advisories', () => {
    expect(rated.map((a) => a.severity)).toEqual(['medium', 'medium', 'minor', 'medium', 'medium', 'major', 'low',
      'medium', 'medium', 'medium', 'medium', 'major', 'none', 'major', 'major']);
    expect(rated.map(({ severity, ...a }) => a)).toEqual(unrated.map(({ severity, ...a }) => a));
  });

  it('reads identifiers, multi-range and single-version entries and patch lines as published', () => {
    expect(byId(unrated, 'CVE-2009-3555').ids).toEqual(['CVE-2009-3555']); // next to VU#120541
    expect(byId(unrated, 'CVE-2011-4315').vulnerable).toEqual(['0.6.18-1.1.7']); // no advisory link
    expect(byId(unrated, 'Vulnerabilities with Windows 8.3 filename pseudonyms').ids).toEqual([]); // CORE-2010-0121 only
    expect(byId(unrated, 'CVE-2016-4450').vulnerable).toEqual(['1.3.9-1.11.0']); // "(for 1.9.13-1.11.0)" patch lines
    expect(byId(unrated, 'CVE-2013-2070').notVulnerable).toEqual(['1.5.0+', '1.4.1+', '1.2.9+']);
    const twoRanges = byId(unrated, 'CVE-2026-93479');
    expect(twoRanges.vulnerable).toEqual(['1.31.2-1.31.6', '1.30.0-1.30.5']);
    expect([advisoryAffects(twoRanges, '1.30.3'), advisoryAffects(twoRanges, '1.31.1'), advisoryAffects(twoRanges, '1.31.7')])
      .toEqual([true, false, false]);
    const single = byId(unrated, 'CVE-2024-32760');
    expect([advisoryAffects(single, '1.26.0'), advisoryAffects(single, '1.26.1')]).toEqual([true, false]);
    expect(advisoryAffects(byId(unrated, 'CVE-2011-4963'), '1.0.0')).toBe(false); // nginx/Windows only
  });

  it('fails nginx 1.31.9 on the unrated CVE-2026-132779, fixed in 1.31.10, and reports the unfixed CVE-2009-4487', () => {
    const findings = nginxFindings(unrated, '1.31.9-r1');
    expect(findings.map((f) => [f.id, f.severity, f.fixed, f.violation])).toEqual([
      ['CVE-2009-4487', 'UNKNOWN', '', false],
      ['CVE-2026-132779', 'UNKNOWN', '1.31.10', true],
    ]);
    expect(findings[1]).toMatchObject({
      installed: '1.31.9-r1',
      title: 'Excessive CPU usage in TLS 1.3 with ssl_early_data (not rated by nginx.org)',
      remediation: { actionable: true, text: 'move the base image to nginx 1.31.10 or later' },
    });
  });

  it('classifies the same advisories as before when the page still rated them', () => {
    expect(nginxFindings(rated, '1.31.9-r1').map((f) => [f.id, f.severity, f.title])).toEqual([
      ['CVE-2026-132779', 'MEDIUM', 'Excessive CPU usage in TLS 1.3 with ssl_early_data (nginx severity: medium)'],
      ['CVE-2009-4487', 'LOW', 'An error log data are not sanitized (nginx severity: none)'],
    ]);
  });

  it('finds the fixed release 1.31.10 affected only by CVE-2009-4487, and older releases by more', () => {
    expect(nginxFindings(unrated, '1.31.10-r1').map((f) => [f.id, f.violation])).toEqual([['CVE-2009-4487', false]]);
    expect(evaluate({ report: report({ nginx: '1.31.10-r1' }), nginxAdvisories: unrated }).violations).toEqual([]);
    expect(nginxFindings(unrated, '1.31.8-r1').map((f) => f.id).sort())
      .toEqual(['CVE-2009-4487', 'CVE-2026-123634', 'CVE-2026-120993', 'CVE-2026-132779'].sort());
  });

  // "Vulnerable: 1.21.4-1.31.9" with "Not vulnerable: 1.31.10+, 1.30.8+": the
  // range spans the 1.30 stable branch, whose own fix is 1.30.8.
  it('applies the fix listed for the installed release\'s own branch, mainline or stable', () => {
    const cve = byId(unrated, 'CVE-2026-132779');
    const classify = (v) => [v, advisoryAffects(cve, v), advisoryAffects(cve, v) ? advisoryFixedVersion(cve, v) : ''];
    expect(['1.31.9', '1.31.10', '1.31.11', '1.30.7', '1.30.8', '1.30.9', '1.28.0', '1.21.3'].map(classify)).toEqual([
      ['1.31.9', true, '1.31.10'], // vulnerable mainline
      ['1.31.10', false, ''], // patched mainline
      ['1.31.11', false, ''],
      ['1.30.7', true, '1.30.8'], // vulnerable stable, fixed on its own branch
      ['1.30.8', false, ''], // patched stable, although inside the numeric range
      ['1.30.9', false, ''],
      ['1.28.0', true, '1.30.8'], // a branch with no fix of its own: the lowest newer fix
      ['1.21.3', false, ''], // below the range
    ]);
    expect(nginxFindings(unrated, '1.30.8-r1').map((f) => f.id)).toEqual(['CVE-2009-4487']);
    expect(nginxFindings(unrated, '1.30.7-r1').filter((f) => f.violation).map((f) => [f.id, f.fixed]))
      .toEqual([['CVE-2026-132779', '1.30.8']]);
  });

  it('does not take a fix on one branch for a fix on another, and honours a release listed exactly', () => {
    const [mainlineOnly, exception] = parseNginxAdvisories(advisoryPage([
      advisoryItem('Mainline fix only', null, 'CVE-2027-100010', '1.31.11+', '1.21.4-1.31.10'),
      advisoryItem('One exception', null, 'CVE-2027-100011', '1.26.0, 1.26.2+', '1.25.0-1.26.1'),
    ]));
    expect([advisoryAffects(mainlineOnly, '1.30.8'), advisoryFixedVersion(mainlineOnly, '1.30.8')]).toEqual([true, '1.31.11']);
    expect([advisoryAffects(mainlineOnly, '1.32.0'), advisoryAffects(mainlineOnly, '1.31.11')]).toEqual([false, false]);
    expect(['1.25.9', '1.26.0', '1.26.1', '1.26.2'].map((v) => advisoryAffects(exception, v))).toEqual([true, false, true, false]);
  });

  it('refuses an installed nginx version it cannot compare instead of guessing', () => {
    for (const nginx of ['1.31.10_git20261201-r0', '1.31-r1', 'mainline']) {
      expect(() => evaluate({ report: report({ nginx }), nginxAdvisories: unrated }))
        .toThrow(/cannot compare the installed nginx version/);
    }
  });

  it('reports every CVE of an advisory that lists several', () => {
    const page = advisoryPage([advisoryItem('Two issues', null,
      'CVE-2027-100001</a>  <a href="#">CVE-2027-100002', '1.31.11+', '1.31.0-1.31.10')]);
    const [advisory] = parseNginxAdvisories(page);
    expect(advisory.ids).toEqual(['CVE-2027-100001', 'CVE-2027-100002']);
    expect(nginxFindings([advisory], '1.31.9-r1').map((f) => [f.id, f.fixed]))
      .toEqual([['CVE-2027-100001', '1.31.11'], ['CVE-2027-100002', '1.31.11']]);
  });

  // nginx is installed by the base image, so its advisories are attributed to
  // it whenever the base scan has the same nginx.
  it('attributes an nginx advisory to the upstream base image that installs that nginx', () => {
    const origin = (base) => evaluate({ report: report(), base, nginxAdvisories: unrated })
      .findings.find((f) => f.id === 'CVE-2026-132779').origin;
    expect(origin(report())).toBe('upstream base image');
    expect(origin(report({ nginx: '1.31.10-r1' }))).toBe('added by nginx-server');
    const noNginx = report();
    noNginx.Results[0].Packages = noNginx.Results[0].Packages.filter((p) => p.Name !== 'nginx');
    expect(origin(noNginx)).toBe('added by nginx-server');
  });

  // A fresh build that leaves an nginx advisory behind marks the published
  // image stale, as it does for a cleared HIGH finding.
  it('asks for a rebuild when the fresh build clears an nginx advisory the published image fails on', () => {
    const result = evaluate({ report: report({ nginx: '1.31.10-r1' }), published: report(), nginxAdvisories: unrated });
    expect(result.violations).toEqual([]);
    expect(result.comparison.publishedViolations).toBe(1);
    expect(result.comparison.clearedByRebuild.map((f) => f.id)).toEqual(['CVE-2026-132779']);
    expect(result.rebuildRequired).toBe(true);
  });

  // A rated "major" advisory still fails the policy exactly as before.
  it('still fails the policy on a rated major advisory with a fix', () => {
    const page = advisoryPage([advisoryItem('Severe issue', '<b>major</b>', 'CVE-2027-100003', '1.31.11+', '1.31.0-1.31.10')]);
    const result = evaluate({ report: report(), nginxAdvisories: parseNginxAdvisories(page) });
    expect(result.violations.map((f) => [f.id, f.severity])).toEqual([['CVE-2027-100003', 'HIGH']]);
  });
});

describe('security report — unusable nginx.org advisory input', () => {
  const unratedPage = fs.readFileSync(path.join(__dirname, 'fixtures', 'nginx-advisories-unrated.html'), 'utf8');
  const good = (n) => advisoryItem(`Issue ${n}`, null, `CVE-2027-10${n}`, '1.31.11+', '1.31.0-1.31.10');
  const withEntry = (li) => advisoryPage([good(1), li, good(2)]);
  const refuses = (page, message) => expect(() => parseNginxAdvisories(page)).toThrow(message);

  it('refuses an empty response', () => {
    refuses('', /the page is empty/);
    refuses(' \n', /the page is empty/);
  });

  // The workflow's curl -f fails the fetch on an HTTP error status; this is an
  // error page that reaches the parser anyway, e.g. served with status 200.
  it('refuses an HTTP error page', () => {
    const errorPage = '<html>\r\n<head><title>503 Service Temporarily Unavailable</title></head>\r\n<body>\r\n'
      + '<center><h1>503 Service Temporarily Unavailable</h1></center>\r\n<hr><center>nginx</center>\r\n</body>\r\n</html>\r\n';
    refuses(errorPage, /not the nginx\.org security advisories page \(\d+ bytes, 0 list items/);
  });

  it('refuses a truncated page', () => {
    refuses(unratedPage.slice(0, Math.floor(unratedPage.length / 2)), /the page is incomplete/);
  });

  it('refuses the right page with the advisories in unexpected markup', () => {
    const table = advisoryPage([]).replace('<ul>\n\n</ul>',
      '<table><tr><td>Issue</td><td>CVE-2027-1001</td><td>Not vulnerable: 1.31.11+</td><td>Vulnerable: 1.31.0-1.31.10</td></tr></table>');
    refuses(table, /found no advisories \(.*1 "Vulnerable:" lines, 1 CVE ids\)/);
    const mixed = advisoryPage([good(1)]).replace('<div id="footer">',
      '<div><p>New issue<br>CVE-2027-1009<br>Not vulnerable: 1.31.11+<br>Vulnerable: 1.31.0-1.31.10</p></div><div id="footer">');
    refuses(mixed, /parsed 1 advisories, but the page has 2 "Vulnerable:" lines and CVE ids outside them \(CVE-2027-1009\)/);
  });

  // One bad entry fails the whole page and names that entry; it is never
  // dropped while the rest are used.
  it('refuses an entry in an unfamiliar format among valid ones', () => {
    refuses(withEntry('<li><p>New issue<br><a href="#">CVE-2027-1005</a><br>Fixed in: 1.31.11<br>Affected: 1.0.0-1.31.10</p></li>'),
      /entry 2 \("New issue"\) has no "Vulnerable:" versions/);
  });

  it('refuses missing, empty or malformed version ranges', () => {
    refuses(withEntry(advisoryItem('No fix list', null, 'CVE-2027-1005', '', '1.0.0-1.31.10')),
      /entry 2 \("No fix list"\) has no "Not vulnerable:" versions/);
    refuses(withEntry('<li><p>No fix line<br><a href="#">CVE-2027-1005</a><br>Vulnerable: 1.0.0-1.31.10</p></li>'),
      /entry 2 \("No fix line"\) has no "Not vulnerable:" versions/);
    refuses(withEntry(advisoryItem('Empty range', null, 'CVE-2027-1005', '1.31.11+', '')), /has no "Vulnerable:" versions/);
    refuses(withEntry(advisoryItem('Odd range', null, 'CVE-2027-1005', '1.31.11+', '1.31.x')),
      /unrecognised "Vulnerable:" version range "1\.31\.x" in "Odd range"/);
    refuses(withEntry(advisoryItem('Odd fix', null, 'CVE-2027-1005', 'soon', '1.0.0-1.31.10')),
      /unrecognised "Not vulnerable:" version range "soon" in "Odd fix"/);
    refuses(withEntry(advisoryItem('Twice', null, 'CVE-2027-1005', '1.31.11+<br>Vulnerable: 1.0.0', '1.0.0-1.31.10')),
      /entry 2 \("Twice"\) has 2 "Vulnerable:" lines/);
  });

  it('refuses an entry with an empty rating or no title', () => {
    refuses(withEntry(advisoryItem('Blank rating', '', 'CVE-2027-1005', '1.31.11+', '1.0.0-1.31.10')), /empty "Severity:" line/);
    refuses(withEntry('<li><p>Not vulnerable: 1.31.11+<br>Vulnerable: 1.0.0-1.31.10</p></li>'), /entry 2 has no title/);
  });
});

describe('security report — Python dependency coverage', () => {
  it('accepts a report that analysed every Python distribution an Alpine package installed', () => {
    expect(pythonCoverage(certbotImage(), 'r.json', ['certbot'])).toBe(2);
  });

  it('refuses a report with no Python result although Alpine installed Python packages', () => {
    expect(() => pythonCoverage(withoutPythonResult(report()), 'r.json'))
      .toThrow(InputError);
    expect(() => pythonCoverage(withoutPythonResult(report()), 'r.json'))
      .toThrow(/analysed 0 of the 1 Python distributions installed by Alpine packages; missing: .*cryptography-47\.0\.0\.dist-info\/METADATA \(py3-cryptography\)/);
  });

  it('refuses a report that analysed only some of them, naming what is missing', () => {
    const partial = certbotImage({ pythonPackages: [pythonPackage('cryptography', '47.0.0', CRYPTOGRAPHY_METADATA)] });
    expect(() => pythonCoverage(partial, 'r.json')).toThrow(/analysed 1 of the 2 .*; missing: [^,]*certbot-5\.6\.0\.dist-info\/METADATA \(certbot\)\. /);
  });

  // Coverage is judged from the scan's own OS inventory, so a report whose
  // inventory names no Python at all would otherwise pass vacuously.
  it('refuses a report of this image whose inventory shows no Python installed by certbot', () => {
    expect(() => pythonCoverage(report(), 'r.json', ['certbot'])).toThrow(/no Python distribution installed by "certbot"/);
    const noFileLists = certbotImage();
    for (const p of noFileLists.Results[0].Packages) delete p.InstalledFiles;
    expect(() => pythonCoverage(noFileLists, 'r.json', ['certbot'])).toThrow(InputError);
  });

  it('expects nothing of an image that installs no Python, such as the upstream base', () => {
    const base = withoutPythonResult(report());
    base.Results[0].Packages = base.Results[0].Packages.filter((p) => p.Name === 'nginx');
    expect(pythonCoverage(base, 'base.json')).toBe(0);
  });
});

describe('security report — input validation and exit status', () => {
  let dir;
  beforeAll(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), 'security-report-')); });
  afterAll(() => { fs.rmSync(dir, { recursive: true, force: true }); });

  const write = (name, value) => {
    const file = path.join(dir, name);
    fs.writeFileSync(file, typeof value === 'string' ? value : JSON.stringify(value));
    return file;
  };
  const run = (...args) => spawnSync(process.execPath, [script, '--arch', 'amd64', '--title', 'test', ...args], { encoding: 'utf8' });

  it('rejects a report in which Trivy detected no operating system', () => {
    const noOs = { SchemaVersion: 2, ArtifactName: 'x', Metadata: {}, Results: [] };
    expect(() => parseTrivyReport(JSON.stringify(noOs), 'x.json')).toThrow(/detected no operating system/);
  });

  it('exits 0 and writes the summary when the image is within policy', () => {
    const summary = path.join(dir, 'summary.md');
    const res = run('--report', write('clean.json', report()), '--summary', summary);
    expect(res.status).toBe(0);
    expect(fs.readFileSync(summary, 'utf8')).toMatch(/\*\*Policy: pass\*\*/);
  });

  it('exits 1 with an error annotation on a policy violation', () => {
    const res = run('--report', write('bad.json', report({ osVulns: [vuln('CVE-2026-2', 'curl', 'HIGH', '8.19.0-r0', '8.23.0-r0')] })));
    expect(res.status).toBe(1);
    expect(res.stdout).toMatch(/^::error title=HIGH CVE-2026-2 \(linux\/amd64\)::/m);
  });

  it('exits 1 and asks for a rebuild when a fresh build clears a published HIGH finding', () => {
    const published = write('published.json', report({ libVulns: [appliedCryptographyFinding('HIGH')] }));
    const res = run('--report', write('candidate.json', report()), '--published', published);
    expect(res.status).toBe(1);
    expect(res.stdout).toMatch(/^::error title=Published image needs a rebuild \(linux\/amd64\)::CVE-2026-1 cryptography 47\.0\.0$/m);
    expect(res.stdout).toMatch(/\*\*Rebuild needed\*\*/);
  });

  it('exits 2, never 0, on a missing or malformed report', () => {
    expect(run('--report', path.join(dir, 'missing.json')).status).toBe(2);
    expect(run('--report', write('broken.json', '{"Results":')).status).toBe(2);
  });

  it('names the scanner and vulnerability-database snapshot in the summary', () => {
    const summary = path.join(dir, 'with-version.md');
    const version = write('version.json', { Version: '0.76.2', VulnerabilityDB: { UpdatedAt: '2026-11-18T13:03:23Z' } });
    const res = run('--report', write('v.json', report()), '--trivy-version', version, '--summary', summary);
    expect(res.status).toBe(0);
    expect(fs.readFileSync(summary, 'utf8')).toMatch('Scanner: Trivy 0.76.2, vulnerability DB updated 2026-11-18T13:03:23Z.');
  });

  it('exits 2 when the scanner metadata has no vulnerability database', () => {
    const res = run('--report', write('v2.json', report()), '--trivy-version', write('noversion.json', { Version: '0.76.2' }));
    expect(res.status).toBe(2);
  });

  // The difference this guard exists for: zero findings in a complete scan is a
  // pass; the same zero because the Python packages were never analysed is not.
  it('passes a complete scan with no findings and says what it covered', () => {
    const summary = path.join(dir, 'covered.md');
    const res = run('--report', write('covered.json', certbotImage()), '--expect-python-from', 'certbot', '--summary', summary);
    expect(res.status).toBe(0);
    expect(fs.readFileSync(summary, 'utf8')).toMatch('Python dependencies: all 2 distributions installed by Alpine packages were analysed.');
  });

  it('exits 2, not 0, when the scan left out the Python packages', () => {
    const res = run('--report', write('nopython.json', withoutPythonResult(certbotImage())), '--expect-python-from', 'certbot');
    expect(res.status).toBe(2);
    expect(res.stdout).toMatch(/^::error title=Security report input unusable::.*analysed 0 of the 2 Python distributions/m);
    expect(res.stdout).not.toMatch(/Policy: pass/);
  });

  it('applies the expectation to the published image in a rebuild comparison, but not to the base', () => {
    const base = write('base-nopython.json', (() => {
      const b = withoutPythonResult(report());
      b.Results[0].Packages = b.Results[0].Packages.filter((p) => p.Name === 'nginx');
      return b;
    })());
    const ok = run('--report', write('cand.json', certbotImage()), '--base', base,
      '--published', write('pub.json', certbotImage()), '--expect-python-from', 'certbot');
    expect(ok.status).toBe(0);
    const bad = run('--report', write('cand2.json', certbotImage()), '--base', base,
      '--published', write('pub2.json', withoutPythonResult(certbotImage())), '--expect-python-from', 'certbot');
    expect(bad.status).toBe(2);
    expect(bad.stdout).toMatch(/pub2\.json: Trivy analysed 0 of the 2/);
  });

  it('exits 2 when the nginx advisory page cannot be parsed', () => {
    const res = run('--report', write('ok.json', report()), '--nginx-advisories', write('page.html', '<html></html>'));
    expect(res.status).toBe(2);
    expect(res.stdout).toMatch(/Security report input unusable/);
  });

  const unratedPage = fs.readFileSync(path.join(__dirname, 'fixtures', 'nginx-advisories-unrated.html'), 'utf8');

  it('exits 1 for nginx 1.31.9 on the current, unrated advisory page, naming CVE-2026-132779', () => {
    const summary = path.join(dir, 'nginx.md');
    const res = run('--report', write('nginx.json', certbotImage()), '--expect-python-from', 'certbot',
      '--nginx-advisories', write('unrated.html', unratedPage), '--summary', summary);
    expect(res.status).toBe(1);
    const markdown = fs.readFileSync(summary, 'utf8');
    expect(markdown).toMatch(/\*\*Policy: FAIL\*\* — 1 finding\(s\) violate the policy/);
    expect(markdown).toMatch('#### Other nginx.org advisories affecting the installed nginx');
    expect(markdown).toMatch(/\| \*\*FAIL\*\* \| \[CVE-2026-132779\]\([^)]+\) \| UNKNOWN \| nginx \| 1\.31\.9-r1 \| 1\.31\.10 \|/);
    expect(markdown).toMatch('Python dependencies: all 2 distributions installed by Alpine packages were analysed.');
    expect(res.stdout).toMatch(/^::error title=UNKNOWN CVE-2026-132779 \(linux\/amd64\)::nginx 1\.31\.9-r1: move the base image to nginx 1\.31\.10 or later\. Excessive CPU usage in TLS 1\.3 with ssl_early_data \(not rated by nginx\.org\)$/m);
  });

  it('exits 0 for nginx 1.31.10 on the same page, still reporting the unfixed CVE-2009-4487', () => {
    const summary = path.join(dir, 'nginx-fixed.md');
    const res = run('--report', write('nginx-fixed.json', certbotImage({ nginx: '1.31.10-r1' })), '--expect-python-from', 'certbot',
      '--nginx-advisories', write('unrated2.html', unratedPage), '--summary', summary);
    expect(res.status).toBe(0);
    const markdown = fs.readFileSync(summary, 'utf8');
    expect(markdown).toMatch(/\*\*Policy: pass\*\*/);
    expect(markdown).not.toMatch('CVE-2026-132779');
    expect(markdown).toMatch(/\| report \| \[CVE-2009-4487\]\([^)]+\) \| UNKNOWN \| nginx \| 1\.31\.10-r1 \| — \|/);
    expect(res.stdout).toMatch(/^::warning title=nginx advisories without a fixed release \(linux\/amd64\)::CVE-2009-4487 \(UNKNOWN\) nginx 1\.31\.10-r1$/m);
    expect(res.stdout).not.toMatch(/^::error/m);
  });

  // The Python and OS policies are unchanged next to the nginx one: a HIGH
  // finding only Alpine can fix is still a warning, a fixed Alpine one a failure.
  it('keeps the Python and OS package policies unchanged alongside the nginx advisories', () => {
    const page = write('unrated3.html', unratedPage);
    const pythonOnly = run('--report', write('py.json', certbotImage({ nginx: '1.31.10-r1', libVulns: [appliedCryptographyFinding('HIGH')] })),
      '--expect-python-from', 'certbot', '--nginx-advisories', page);
    expect(pythonOnly.status).toBe(0);
    expect(pythonOnly.stdout).toMatch(/^::warning title=HIGH findings without an applicable fix \(linux\/amd64\)::CVE-2026-1 cryptography 47\.0\.0$/m);
    const osFixed = run('--report', write('os.json', certbotImage({ nginx: '1.31.10-r1', osVulns: [vuln('CVE-2026-86138', 'libxml2', 'HIGH', '2.13.9-r3', '2.13.9-r4')] })),
      '--expect-python-from', 'certbot', '--nginx-advisories', page);
    expect(osFixed.status).toBe(1);
    expect(osFixed.stdout).toMatch(/^::error title=HIGH CVE-2026-86138 \(linux\/amd64\)::libxml2 2\.13\.9-r3: Alpine ships 2\.13\.9-r4/m);
  });

  it('exits 2, never 0, on an empty, error, truncated or partly unparseable advisory page', () => {
    const pages = {
      'empty.html': '',
      'error.html': '<html><head><title>502 Bad Gateway</title></head><body><center><h1>502 Bad Gateway</h1></center></body></html>\n',
      'truncated.html': unratedPage.slice(0, unratedPage.indexOf('CVE-2009-4487')),
      'partial.html': unratedPage.replace('Vulnerable: all', 'Affected: all'),
      'malformed-range.html': unratedPage.replace('Vulnerable: 1.21.4-1.31.9', 'Vulnerable: 1.21.4-1.31.x'),
    };
    for (const [name, page] of Object.entries(pages)) {
      const res = run('--report', write(`r-${name}.json`, report()), '--nginx-advisories', write(name, page));
      expect([name, res.status]).toEqual([name, 2]);
      expect(res.stdout).toMatch(/^::error title=Security report input unusable::nginx advisories: /m);
      expect(res.stdout).not.toMatch(/Policy: pass/);
    }
  });

  it('exits 1, not 2, when a rated nginx advisory violates the policy', () => {
    const page = advisoryPage([advisoryItem('Severe issue', '<b>major</b>', 'CVE-2027-100003', '1.31.11+', '1.31.0-1.31.10')]);
    const res = run('--report', write('major.json', report()), '--nginx-advisories', write('major.html', page));
    expect(res.status).toBe(1);
    expect(res.stdout).toMatch(/^::error title=HIGH CVE-2027-100003 \(linux\/amd64\)::nginx 1\.31\.9-r1: move the base image to nginx 1\.31\.11 or later/m);
  });
});
