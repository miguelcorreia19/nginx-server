#!/usr/bin/env node
'use strict';

// Turns Trivy JSON reports into the security-scan job summary and applies the
// failure policy documented in docs/security-scanning.md.
//
// nginx itself is checked against the nginx.org advisory list as well, because
// the base image installs nginx from nginx.org's own Alpine repository: Trivy
// matches Alpine packages against Alpine's secdb, which does not describe that
// build, so it reports no nginx findings at all.
//
// Exit status: 0 within policy, 1 policy violation, 2 unusable input. Unusable
// input — including a scan that left out the image's Python packages — is a
// scanner failure and is never reported as "no findings".

const fs = require('fs');

const SEVERITIES = ['CRITICAL', 'HIGH', 'MEDIUM', 'LOW', 'UNKNOWN'];
// nginx.org rated advisories major, medium, low, minor or none. "minor" and
// "none" are ratings below medium, not missing ones, so they map to LOW, as
// Trivy itself maps Ubuntu "negligible" and Debian "unimportant"; UNKNOWN stays
// for a label this table does not know. The title keeps nginx's own word.
// Since 2026-11-25 nginx.org publishes no rating at all (nginx/nginx.org commit
// b9f18f60, "Removed severity from security advisories"); an unrated advisory
// is UNKNOWN as well, and says so in its title. Whether an nginx advisory fails
// the policy does not depend on its rating (see violatesPolicy).
const NGINX_SEVERITY = { major: 'HIGH', medium: 'MEDIUM', low: 'LOW', minor: 'LOW', none: 'LOW' };
const NGINX_ADVISORIES_URL = 'https://nginx.org/en/security_advisories.html';

class InputError extends Error {}

function readFile(file) {
  try {
    return fs.readFileSync(file, 'utf8');
  } catch (err) {
    throw new InputError(`${file}: ${err.message}`);
  }
}

function parseTrivyReport(text, name) {
  let report;
  try {
    report = JSON.parse(text);
  } catch (err) {
    throw new InputError(`${name}: ${err.message}`);
  }
  if (!report || report.SchemaVersion !== 2 || !report.Metadata || !Array.isArray(report.Results)) {
    throw new InputError(`${name}: not a Trivy schema-2 JSON report`);
  }
  if (!report.Metadata.OS || !report.Results.some((r) => r.Class === 'os-pkgs')) {
    throw new InputError(`${name}: Trivy detected no operating system, so the image was not analysed`);
  }
  return report;
}

const osPackages = (report) => report.Results
  .filter((r) => r.Class === 'os-pkgs')
  .flatMap((r) => r.Packages || []);

// A Python distribution's metadata file, as an apk package's file list names it.
const PYTHON_METADATA = /(?:^|\/)site-packages\/.+\.(?:dist-info\/METADATA|egg-info\/PKG-INFO|egg-info)$/;

// Trivy reports a Python package that an Alpine package installed only under
// --detection-priority comprehensive; without it, or if Trivy stops finding
// them, the Python results simply vanish and the report reads as clean. The
// OS inventory in the same report still lists every apk-installed
// distribution's metadata file, so each one must reappear as a Python package.
// `expectFrom` names apk packages this image is known to install Python code
// with, so that a report whose inventory shows none cannot pass vacuously.
function pythonCoverage(report, name, expectFrom = []) {
  const installed = osPackages(report).flatMap((p) => (p.InstalledFiles || [])
    .filter((file) => PYTHON_METADATA.test(file)).map((file) => ({ apk: p.Name, file })));
  for (const apk of expectFrom) {
    if (!installed.some((d) => d.apk === apk)) {
      throw new InputError(`${name}: the OS package inventory lists no Python distribution installed by "${apk}", `
        + 'which this image is expected to contain, so the scan cannot show that its Python dependencies were analysed');
    }
  }
  const analysed = new Set(report.Results.filter((r) => r.Type === 'python-pkg')
    .flatMap((r) => r.Packages || []).map((p) => p.FilePath));
  const missing = installed.filter((d) => !analysed.has(d.file));
  if (missing.length) {
    const shown = missing.slice(0, 5).map((d) => `${d.file} (${d.apk})`).join(', ');
    throw new InputError(`${name}: Trivy analysed ${installed.length - missing.length} of the ${installed.length} `
      + `Python distributions installed by Alpine packages; missing: ${shown}${missing.length > 5 ? ', …' : ''}. `
      + 'The Python dependencies were not fully scanned (is --detection-priority comprehensive in effect?)');
  }
  return installed.length;
}

function compareVersions(a, b) {
  const x = a.split('.').map(Number);
  const y = b.split('.').map(Number);
  for (let i = 0; i < Math.max(x.length, y.length); i += 1) {
    const d = (x[i] || 0) - (y[i] || 0);
    if (d) return Math.sign(d);
  }
  return 0;
}

function trivyFindings(report) {
  // A language package (e.g. Certbot's Python dependencies) that an apk package
  // installed can only be fixed by a new Alpine build, not by this project.
  const apkOwner = new Map();
  for (const p of osPackages(report)) {
    for (const file of p.InstalledFiles || []) apkOwner.set(file, `${p.Name}-${p.Version}`);
  }
  return report.Results.flatMap((r) => (r.Vulnerabilities || []).map((v) => {
    const os = r.Class === 'os-pkgs';
    const source = v.DataSource || {};
    return {
      id: v.VulnerabilityID,
      severity: SEVERITIES.includes(v.Severity) ? v.Severity : 'UNKNOWN',
      pkg: v.PkgName,
      installed: v.InstalledVersion,
      fixed: v.FixedVersion || '',
      kind: os ? 'os' : 'library',
      apkPackage: os ? `${v.PkgName}-${v.InstalledVersion}` : apkOwner.get(v.PkgPath) || null,
      path: v.PkgPath || '',
      title: v.Title || '',
      url: v.PrimaryURL || '',
      evidence: os && source.ID === 'alpine'
        ? 'distribution advisory (Alpine secdb)'
        : `triage: version match (${source.Name || source.ID || 'unknown source'})`,
    };
  }));
}

function splitList(value) {
  return value.split(',').map((t) => t.trim()).filter(Boolean);
}

function decodeEntities(text) {
  return text.replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&nbsp;/g, ' ')
    .replace(/&#(x[0-9a-f]+|\d+);/gi, (_, n) => String.fromCodePoint(n[0].toLowerCase() === 'x' ? parseInt(n.slice(1), 16) : Number(n)))
    .replace(/&amp;/g, '&');
}

const pageText = (html) => decodeEntities(html.replace(/<[^>]+>/g, ' '));
const CVE_ID = /CVE-\d{4}-\d+/g;
const VERSION_RANGE = /^(\d+(?:\.\d+)*)(?:-(\d+(?:\.\d+)*))?$/;
const WINDOWS_ONLY = /^nginx\/Windows\s+/i;
const validVulnerable = (t) => t === 'all' || t === 'none' || VERSION_RANGE.test(t.replace(WINDOWS_ONLY, ''));
const validNotVulnerable = (t) => t === 'none' || /^\d+(?:\.\d+)*\+?$/.test(t);

// What a page that does not parse looks like, for the error message: the
// annotation is the only part of a failed run that is readable without admin
// rights, so it has to show what was actually fetched.
function pageShape(html) {
  const text = pageText(html);
  return `${Buffer.byteLength(html)} bytes, ${(html.match(/<li\b/gi) || []).length} list items, `
    + `${(text.match(/\bVulnerable:/g) || []).length} "Vulnerable:" lines, ${new Set(text.match(CVE_ID)).size} CVE ids`;
}

// nginx.org renders each advisory as one list item of <br>-separated lines
// (xsls/security.xsls in nginx/nginx.org): the title, until 2026-11-25 a
// "Severity:" line, the advisory and CVE links, "Not vulnerable:", "Vulnerable:"
// and any patch links. A list item that mentions a vulnerability is an advisory
// and must parse completely; anything missing or unrecognised fails the whole
// page instead of dropping the entry.
function parseAdvisory(body, index) {
  const lines = body.split(/<br\s*\/?>/i)
    .map((l) => decodeEntities(l.replace(/<[^>]+>/g, '')).replace(/\s+/g, ' ').trim()).filter(Boolean);
  const title = lines[0] || '';
  const where = `entry ${index + 1} ("${title}")`;
  const field = (name) => {
    const found = lines.filter((l) => l.startsWith(`${name}:`));
    if (found.length > 1) throw new InputError(`nginx advisories: ${where} has ${found.length} "${name}:" lines`);
    return found.length ? found[0].slice(name.length + 1).trim() : null;
  };
  if (!title || /^(Severity|Not vulnerable|Vulnerable):/.test(title)) {
    throw new InputError(`nginx advisories: entry ${index + 1} has no title`);
  }
  const severity = field('Severity');
  if (severity === '') throw new InputError(`nginx advisories: ${where} has an empty "Severity:" line`);
  const advisory = {
    title,
    severity: severity === null ? null : severity.toLowerCase(),
    ids: [...new Set(lines.join(' ').match(CVE_ID) || [])],
    vulnerable: splitList(field('Vulnerable') || ''),
    notVulnerable: splitList(field('Not vulnerable') || ''),
  };
  for (const [name, tokens, valid] of [
    ['Vulnerable', advisory.vulnerable, validVulnerable],
    ['Not vulnerable', advisory.notVulnerable, validNotVulnerable],
  ]) {
    if (!tokens.length) throw new InputError(`nginx advisories: ${where} has no "${name}:" versions`);
    const bad = tokens.find((t) => !valid(t));
    if (bad) throw new InputError(`nginx advisories: unrecognised "${name}:" version range "${bad}" in "${title}"`);
  }
  return advisory;
}

function parseNginxAdvisories(html) {
  if (!html.trim()) throw new InputError('nginx advisories: the page is empty');
  if (!/<title>[^<]*security advisories[^<]*<\/title>/i.test(html)) {
    throw new InputError(`nginx advisories: not the nginx.org security advisories page (${pageShape(html)})`);
  }
  if (!/<\/html>\s*$/i.test(html)) {
    throw new InputError(`nginx advisories: the page is incomplete, it does not end with </html> (${pageShape(html)})`);
  }
  const advisories = [...html.matchAll(/<li\b[^>]*>([\s\S]*?)<\/li>/gi)]
    .map(([, body]) => body)
    .filter((body) => /vulnerable/i.test(body) || /CVE-\d/.test(body))
    .map(parseAdvisory);
  if (!advisories.length) {
    throw new InputError(`nginx advisories: found no advisories (${pageShape(html)}); the page format may have changed`);
  }
  // Every advisory on the page must be one of those parsed: an entry in some
  // other markup would otherwise be left out without a trace.
  const text = pageText(html);
  const vulnerableLines = (text.match(/\bVulnerable:/g) || []).length;
  const parsedIds = new Set(advisories.flatMap((a) => a.ids));
  const unparsedIds = [...new Set(text.match(CVE_ID) || [])].filter((id) => !parsedIds.has(id));
  if (vulnerableLines !== advisories.length || unparsedIds.length) {
    throw new InputError(`nginx advisories: parsed ${advisories.length} advisories, but the page has ${vulnerableLines} "Vulnerable:" lines`
      + `${unparsedIds.length ? ` and CVE ids outside them (${unparsedIds.slice(0, 5).join(', ')})` : ''}; the page format may have changed`);
  }
  return advisories;
}

const branchOf = (version) => version.split('.').slice(0, 2).join('.');

// nginx.org writes one vulnerable range across branches ("1.21.4-1.31.9") and
// lists the fixed release of each branch separately ("1.31.10+, 1.30.8+"). A
// release at or above the fix listed for its own branch, or one listed exactly,
// is not vulnerable even inside the range; a fix on another branch says
// nothing about it.
function declaredNotVulnerable(advisory, version) {
  return advisory.notVulnerable.some((token) => {
    if (token === 'none') return false;
    const release = token.replace(/\+$/, '');
    return token.endsWith('+')
      ? branchOf(release) === branchOf(version) && compareVersions(version, release) >= 0
      : compareVersions(version, release) === 0;
  });
}

function advisoryAffects(advisory, version) {
  return advisory.vulnerable.some((token) => {
    if (token === 'all') return true;
    if (token === 'none' || WINDOWS_ONLY.test(token)) return false;
    const m = token.match(VERSION_RANGE);
    if (!m) throw new InputError(`nginx advisories: unrecognised version range "${token}" in "${advisory.title}"`);
    const [, low, high = low] = m;
    return compareVersions(version, low) >= 0 && compareVersions(version, high) <= 0;
  }) && !declaredNotVulnerable(advisory, version);
}

// The fixed release to move to: the fix on the installed release's own
// branch, otherwise the lowest newer fixed release on any branch.
function advisoryFixedVersion(advisory, version) {
  const newer = advisory.notVulnerable
    .map((t) => t.replace(/\+$/, ''))
    .filter((t) => /^\d+(\.\d+)*$/.test(t) && compareVersions(t, version) > 0)
    .sort(compareVersions);
  return newer.find((t) => branchOf(t) === branchOf(version)) || newer[0] || '';
}

function nginxFindings(report, advisories) {
  const pkg = osPackages(report).find((p) => p.Name === 'nginx');
  if (!pkg) throw new InputError('nginx advisories: the image has no "nginx" package to check');
  const version = pkg.Version.replace(/-r\d+$/, '');
  if (!/^\d+\.\d+\.\d+$/.test(version)) {
    throw new InputError(`nginx advisories: cannot compare the installed nginx version "${pkg.Version}" with the advisory ranges`);
  }
  return advisories.filter((a) => advisoryAffects(a, version)).flatMap((a) =>
    (a.ids.length ? a.ids : [a.title]).map((id) => ({
      id,
      severity: NGINX_SEVERITY[a.severity] || 'UNKNOWN',
      pkg: 'nginx',
      installed: pkg.Version,
      fixed: advisoryFixedVersion(a, version),
      kind: 'nginx.org',
      apkPackage: null,
      path: '',
      title: `${a.title} (${a.severity ? `nginx severity: ${a.severity}` : 'not rated by nginx.org'})`,
      url: NGINX_ADVISORIES_URL,
      evidence: 'vendor advisory (nginx.org)',
    })));
}

function remediation(f) {
  if (!f.fixed) return { actionable: false, text: 'no fix published' };
  if (f.kind === 'nginx.org') return { actionable: true, text: `move the base image to nginx ${f.fixed} or later` };
  if (f.kind === 'os') return { actionable: true, text: `Alpine ships ${f.fixed}: rebuild, or move the base image if it holds the version` };
  if (f.apkPackage) return { actionable: false, text: `fixed upstream in ${f.fixed}; no Alpine build yet (${f.apkPackage})` };
  return { actionable: true, text: `update the dependency to ${f.fixed}` };
}

// An nginx.org advisory that applies to the installed nginx and names a fixed
// release fails whatever its rating, since nginx.org no longer rates them.
const violatesPolicy = (f) => f.severity === 'CRITICAL'
  || ((f.severity === 'HIGH' || f.kind === 'nginx.org') && remediation(f).actionable);
const isSevere = (f) => f.severity === 'CRITICAL' || f.severity === 'HIGH';
const reportable = (f) => isSevere(f) || violatesPolicy(f);
const keyOf = (f) => `${f.id}|${f.pkg}`;

function bySeverity(a, b) {
  return SEVERITIES.indexOf(a.severity) - SEVERITIES.indexOf(b.severity)
    || a.pkg.localeCompare(b.pkg) || a.id.localeCompare(b.id);
}

function evaluate({ report, base = null, published = null, nginxAdvisories = null }) {
  const findings = [...trivyFindings(report), ...(nginxAdvisories ? nginxFindings(report, nginxAdvisories) : [])]
    .sort(bySeverity);
  // nginx comes from the base image, so its advisories are checked there too.
  const baseFindings = base ? [...trivyFindings(base),
    ...(nginxAdvisories && osPackages(base).some((p) => p.Name === 'nginx') ? nginxFindings(base, nginxAdvisories) : [])] : null;
  const baseKeys = base ? new Set(baseFindings.map(keyOf)) : null;
  const keys = new Set(findings.map(keyOf));
  const result = {
    findings: findings.map((f) => ({
      ...f,
      remediation: remediation(f),
      violation: violatesPolicy(f),
      origin: baseKeys ? (baseKeys.has(keyOf(f)) ? 'upstream base image' : 'added by nginx-server') : 'unknown',
    })),
    baseOnly: base ? baseFindings.filter((f) => isSevere(f) && !keys.has(keyOf(f))).sort(bySeverity) : null,
    comparison: null,
  };
  if (published) {
    const publishedFindings = [...trivyFindings(published),
      ...(nginxAdvisories ? nginxFindings(published, nginxAdvisories) : [])];
    const publishedKeys = new Set(publishedFindings.map(keyOf));
    result.comparison = {
      clearedByRebuild: publishedFindings.filter((f) => reportable(f) && !keys.has(keyOf(f))).sort(bySeverity),
      newInRebuild: result.findings.filter((f) => reportable(f) && !publishedKeys.has(keyOf(f))),
      publishedViolations: publishedFindings.filter(violatesPolicy).length,
    };
  }
  result.violations = result.findings.filter((f) => f.violation);
  // A fresh build that clears CRITICAL/HIGH findings or policy violations of
  // the published image means the published image is stale. This also catches
  // an Alpine fix for an Alpine-installed language package, which the daily
  // scan can only report.
  result.rebuildRequired = Boolean(result.comparison && result.comparison.clearedByRebuild.length);
  result.failed = result.violations.length > 0 || result.rebuildRequired;
  return result;
}

const cell = (value) => String(value || '—').replace(/\|/g, '\\|').replace(/\r?\n/g, ' ');

function findingRow(f, arch) {
  const id = f.url ? `[${cell(f.id)}](${f.url})` : cell(f.id);
  const where = f.apkPackage && f.kind !== 'os' ? `${f.pkg} (from ${f.apkPackage})` : f.pkg;
  return `| ${f.violation ? '**FAIL**' : 'report'} | ${id} | ${f.severity} | ${cell(where)} | ${cell(f.installed)} | ${cell(f.fixed)} | ${arch} | ${f.fixed ? 'yes' : 'no'} | ${cell(f.remediation.text)} | ${cell(f.evidence)} | ${cell(f.origin)} | ${cell(f.title)} |`;
}

function countTable(findings) {
  const rows = SEVERITIES.map((s) => {
    const of = findings.filter((f) => f.severity === s);
    const actionable = of.filter((f) => f.remediation.actionable).length;
    const upstreamOnly = of.filter((f) => f.fixed && !f.remediation.actionable).length;
    return `| ${s} | ${of.length} | ${actionable} | ${upstreamOnly} | ${of.length - actionable - upstreamOnly} |`;
  });
  return ['| Severity | Total | Fix this project can apply | Fixed upstream only | No fix published |', '| --- | ---: | ---: | ---: | ---: |', ...rows].join('\n');
}

function render(result, { title, arch, report, notes = [] }) {
  const os = report.Metadata.OS;
  const digest = report.ArtifactName.includes('@sha256:')
    ? ''
    : (report.Metadata.RepoDigests || [])[0] || report.Metadata.ImageID || '';
  const lines = [
    `### ${title} — linux/${arch}`,
    '',
    `Image \`${report.ArtifactName}\`${digest ? ` (\`${digest}\`)` : ''} · ${os.Family} ${os.Name}${os.EOSL ? ' · **this OS release is end-of-life**' : ''}`,
    ...notes.map((n) => `\n${n}`),
    '',
    result.violations.length
      ? `**Policy: FAIL** — ${result.violations.length} finding(s) violate the policy (any CRITICAL; HIGH with a fix this project can apply; an nginx.org advisory with a fixed release).`
      : result.rebuildRequired
        ? '**Policy: FAIL** — the rebuilt image is within policy, but the published image is stale.'
        : '**Policy: pass** — no CRITICAL finding, no HIGH finding with a fix this project can apply, and no nginx.org advisory with a fixed release.',
    ...(result.rebuildRequired
      ? ['', `**Rebuild needed** — rebuilding clears ${result.comparison.clearedByRebuild.length} CRITICAL/HIGH or policy-violating finding(s) of the published image; rebuild and release it.`]
      : []),
    '',
    countTable(result.findings),
  ];
  const header = ['| Policy | ID | Severity | Package | Installed | Fixed | Arch | Fix available | Remediation | Evidence | Origin | Impact |',
    '| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |'];
  const severe = result.findings.filter(isSevere);
  if (severe.length) {
    lines.push('', '#### CRITICAL and HIGH findings', '', ...header, ...severe.map((f) => findingRow(f, arch)));
  }
  // nginx is not in the Trivy report, so its advisories reach neither the
  // artifact nor code scanning; the other nginx.org findings are listed here.
  const nginx = result.findings.filter((f) => f.kind === 'nginx.org' && !isSevere(f));
  if (nginx.length) {
    lines.push('', '#### Other nginx.org advisories affecting the installed nginx', '',
      'Listed here because nginx is not part of the Trivy report. One with a fixed release fails the policy whatever its rating; '
        + 'one without a fix is reported for triage.',
      '', ...header, ...nginx.map((f) => findingRow(f, arch)));
  }
  if (result.baseOnly) {
    lines.push('', `CRITICAL/HIGH findings present only in the upstream base image (cleared by this image's build): ${result.baseOnly.length ? result.baseOnly.map((f) => `${f.id} (${f.pkg})`).join(', ') : 'none'}.`);
  } else {
    lines.push('', 'Upstream base image comparison: not available for this run.');
  }
  if (result.comparison) {
    const list = (items) => (items.length ? items.map((f) => `${f.id} (${f.pkg} ${f.installed})`).join(', ') : 'none');
    lines.push('', '#### Fresh rebuild compared with the published image', '',
      `- Policy violations in the published image: ${result.comparison.publishedViolations}`,
      `- CRITICAL/HIGH or policy-violating findings cleared by rebuilding: ${list(result.comparison.clearedByRebuild)}`,
      `- CRITICAL/HIGH or policy-violating findings new in the rebuild: ${list(result.comparison.newInRebuild)}`);
  }
  lines.push('', 'Trivy\'s MEDIUM, LOW and UNKNOWN findings are listed in the job artifact.', '');
  return lines.join('\n');
}

const escapeData = (s) => String(s).replace(/%/g, '%25').replace(/\r/g, '%0D').replace(/\n/g, '%0A');
const escapeProperty = (s) => escapeData(s).replace(/:/g, '%3A').replace(/,/g, '%2C');

function annotations(result, { arch }) {
  const out = result.violations.slice(0, 10).map((f) =>
    `::error title=${escapeProperty(`${f.severity} ${f.id} (linux/${arch})`)}::${escapeData(`${f.pkg} ${f.installed}: ${f.remediation.text}. ${f.title}`)}`);
  if (result.violations.length > 10) {
    out.push(`::error title=${escapeProperty(`linux/${arch}`)}::${escapeData(`${result.violations.length - 10} more policy violations; see the job summary`)}`);
  }
  if (result.rebuildRequired) {
    out.push(`::error title=${escapeProperty(`Published image needs a rebuild (linux/${arch})`)}::${escapeData(result.comparison.clearedByRebuild.map((f) => `${f.id} ${f.pkg} ${f.installed}`).join('; '))}`);
  }
  const reported = result.findings.filter((f) => f.severity === 'HIGH' && !f.violation);
  if (reported.length) {
    out.push(`::warning title=${escapeProperty(`HIGH findings without an applicable fix (linux/${arch})`)}::${escapeData(reported.map((f) => `${f.id} ${f.pkg} ${f.installed}`).join('; '))}`);
  }
  const nginxUnfixed = result.findings.filter((f) => f.kind === 'nginx.org' && !f.fixed && f.severity !== 'HIGH' && !f.violation);
  if (nginxUnfixed.length) {
    out.push(`::warning title=${escapeProperty(`nginx advisories without a fixed release (linux/${arch})`)}::${escapeData(nginxUnfixed.map((f) => `${f.id} (${f.severity}) nginx ${f.installed}`).join('; '))}`);
  }
  return out;
}

function parseArgs(argv) {
  const opts = { notes: [], expectPythonFrom: [] };
  for (let i = 0; i < argv.length; i += 2) {
    const [flag, value] = [argv[i], argv[i + 1]];
    if (value === undefined) throw new InputError(`missing value for ${flag}`);
    const name = {
      '--report': 'report', '--base': 'base', '--published': 'published', '--nginx-advisories': 'nginxAdvisories',
      '--trivy-version': 'trivyVersion', '--arch': 'arch', '--title': 'title', '--summary': 'summary', '--note': 'note',
      '--expect-python-from': 'expectPythonFrom',
    }[flag];
    if (!name) throw new InputError(`unknown option ${flag}`);
    if (name === 'note') opts.notes.push(value);
    else if (name === 'expectPythonFrom') opts.expectPythonFrom.push(value);
    else opts[name] = value;
  }
  for (const required of ['report', 'arch', 'title']) {
    if (!opts[required]) throw new InputError(`--${required} is required`);
  }
  return opts;
}

// `trivy version --format json`, recorded so a report always says which
// scanner and which vulnerability-database snapshot produced it.
function scannerNote(file) {
  let info;
  try {
    info = JSON.parse(readFile(file));
  } catch (err) {
    throw err instanceof InputError ? err : new InputError(`${file}: ${err.message}`);
  }
  const db = info.VulnerabilityDB;
  if (!info.Version || !db || !db.UpdatedAt) throw new InputError(`${file}: no Trivy version or vulnerability DB metadata`);
  return `Scanner: Trivy ${info.Version}, vulnerability DB updated ${db.UpdatedAt}.`;
}

function main(argv) {
  try {
    const opts = parseArgs(argv);
    if (opts.trivyVersion) opts.notes.push(scannerNote(opts.trivyVersion));
    const report = parseTrivyReport(readFile(opts.report), opts.report);
    const base = opts.base ? parseTrivyReport(readFile(opts.base), opts.base) : null;
    const published = opts.published ? parseTrivyReport(readFile(opts.published), opts.published) : null;
    // The expectation describes this project's image, not the upstream base.
    const covered = pythonCoverage(report, opts.report, opts.expectPythonFrom);
    if (base) pythonCoverage(base, opts.base);
    if (published) pythonCoverage(published, opts.published, opts.expectPythonFrom);
    opts.notes.push(covered
      ? `Python dependencies: all ${covered} distributions installed by Alpine packages were analysed.`
      : 'Python dependencies: the OS package inventory lists none installed by Alpine packages.');
    const result = evaluate({
      report,
      base,
      published,
      nginxAdvisories: opts.nginxAdvisories ? parseNginxAdvisories(readFile(opts.nginxAdvisories)) : null,
    });
    const markdown = render(result, { ...opts, report });
    if (opts.summary) fs.appendFileSync(opts.summary, `${markdown}\n`);
    else process.stdout.write(`${markdown}\n`);
    for (const line of annotations(result, opts)) process.stdout.write(`${line}\n`);
    return result.failed ? 1 : 0;
  } catch (err) {
    // Exit 1 is reserved for policy violations, so an unexpected error must not
    // fall through to Node's default exit status of 1.
    const message = err instanceof InputError ? err.message : err.stack;
    process.stdout.write(`::error title=Security report input unusable::${escapeData(message)}\n`);
    return 2;
  }
}

if (require.main === module) {
  process.exitCode = main(process.argv.slice(2));
}

module.exports = {
  InputError,
  parseTrivyReport,
  pythonCoverage,
  parseNginxAdvisories,
  advisoryAffects,
  advisoryFixedVersion,
  evaluate,
  render,
  annotations,
  main,
};
