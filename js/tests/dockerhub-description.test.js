// The Docker Hub description sync: the README conversion
// (.github/scripts/dockerhub-readme.js) and the invariants of its workflow
// (.github/workflows/dockerhub-description.yml), documented in CONTRIBUTING.md.

const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const root = path.join(__dirname, '..', '..');
const script = path.join(root, '.github', 'scripts', 'dockerhub-readme.js');
const {
  InputError, completeUrls, LINK_PREFIX, IMAGE_PREFIX, MAX_BYTES,
} = require(script);
const workflow = fs.readFileSync(path.join(root, '.github', 'workflows', 'dockerhub-description.yml'), 'utf8');

const BASE = 'https://github.com/miguelcorreia19/nginx-server/tree/main/';

describe('dockerhub-readme.js — link completion', () => {
  it('points links at the main branch of the repository', () => {
    expect(LINK_PREFIX).toBe(BASE);
    expect(IMAGE_PREFIX).toBe('https://github.com/miguelcorreia19/nginx-server/raw/main/');
  });

  it('makes relative file and folder links absolute', () => {
    expect(completeUrls('See [the guide](docs/letsencrypt.md) and [examples](examples/dev/).'))
      .toBe(`See [the guide](${BASE}docs/letsencrypt.md) and [examples](${BASE}examples/dev/).`);
  });

  it('keeps anchors and titles, and drops a leading ./', () => {
    expect(completeUrls('[x](./docs/fail2ban.md#reverse-proxy-considerations "Proxy")'))
      .toBe(`[x](${BASE}docs/fail2ban.md#reverse-proxy-considerations "Proxy")`);
  });

  it('sends README anchors to the README on GitHub', () => {
    expect(completeUrls('1. [Overview](#overview)')).toBe(`1. [Overview](${BASE}README.md#overview)`);
  });

  it('finds links whose text is a code span', () => {
    expect(completeUrls('| [`examples/dev/`](examples/dev/) | Dev |'))
      .toBe(`| [\`examples/dev/\`](${BASE}examples/dev/) | Dev |`);
  });

  it('serves images from raw, including an image wrapped in a link', () => {
    expect(completeUrls('[![logo](media/logo.png)](docs/)'))
      .toBe(`[![logo](${IMAGE_PREFIX}media/logo.png)](${BASE}docs/)`);
  });

  it('rewrites reference definitions and HTML src/href attributes', () => {
    expect(completeUrls('[guide]: docs/configuration.md "Guide"')).toBe(`[guide]: ${BASE}docs/configuration.md "Guide"`);
    expect(completeUrls('<img src="media/a.svg"> <a href="docs/">d</a>'))
      .toBe(`<img src="${IMAGE_PREFIX}media/a.svg"> <a href="${BASE}docs/">d</a>`);
  });

  it('leaves absolute URLs, mailto and protocol-relative links alone', () => {
    const text = '[a](https://nginx.org/) [b](mailto:x@example.com) [c](//example.com/x) [d](http://localhost:8080/)';
    expect(completeUrls(text)).toBe(text);
  });

  it('leaves code blocks and code spans alone', () => {
    const text = ['```markdown', '[a](docs/x.md)', '```', 'Write `[a](docs/x.md)` like [this](docs/x.md).'].join('\n');
    expect(completeUrls(text)).toBe(['```markdown', '[a](docs/x.md)', '```', `Write \`[a](docs/x.md)\` like [this](${BASE}docs/x.md).`].join('\n'));
  });

  it('refuses links that leave the repository', () => {
    expect(() => completeUrls('[x](../other/README.md)')).toThrow(InputError);
    expect(() => completeUrls('[x](/etc/passwd)')).toThrow(InputError);
  });

  it('leaves no relative link in the real README and changes nothing but link targets', () => {
    const readme = fs.readFileSync(path.join(root, 'README.md'), 'utf8');
    const description = completeUrls(readme);
    const targets = [...description.matchAll(/\]\(([^)\s]+)/g)].map(([, t]) => t);
    expect(targets.length).toBeGreaterThan(20);
    expect(targets.filter((t) => !/^(https?:|mailto:)/.test(t))).toEqual([]);
    expect(description.split(`${BASE}README.md#`).join('#').split(BASE).join('')).toBe(readme);
    expect(Buffer.byteLength(description)).toBeLessThan(MAX_BYTES);
  });
});

describe('dockerhub-readme.js — command line', () => {
  const run = (...args) => spawnSync(process.execPath, [script, ...args], { encoding: 'utf8' });
  const dir = () => fs.mkdtempSync(path.join(os.tmpdir(), 'dockerhub-readme-'));

  it('writes the description and reports its size', () => {
    const d = dir();
    fs.writeFileSync(path.join(d, 'in.md'), '[a](docs/)\n');
    const r = run(path.join(d, 'in.md'), path.join(d, 'out.md'));
    expect(r.status).toBe(0);
    expect(fs.readFileSync(path.join(d, 'out.md'), 'utf8')).toBe(`[a](${BASE}docs/)\n`);
    expect(r.stdout).toMatch(/bytes \(limit 25000\)/);
  });

  it('fails instead of letting Docker Hub cut off a description over the limit', () => {
    const d = dir();
    fs.writeFileSync(path.join(d, 'in.md'), 'x'.repeat(MAX_BYTES + 1));
    const r = run(path.join(d, 'in.md'), path.join(d, 'out.md'));
    expect(r.status).toBe(1);
    expect(fs.existsSync(path.join(d, 'out.md'))).toBe(false);
  });

  it('exits 2 on unusable input', () => {
    const d = dir();
    expect(run(path.join(d, 'missing.md'), path.join(d, 'out.md')).status).toBe(2);
    fs.writeFileSync(path.join(d, 'in.md'), '[x](../up.md)\n');
    expect(run(path.join(d, 'in.md'), path.join(d, 'out.md')).status).toBe(2);
  });
});

describe('Docker Hub description workflow', () => {
  it('runs on release tags, on README changes to main, and by hand — never for pull requests', () => {
    expect(workflow).toMatch(/^ {4}branches: \[main\]$/m);
    expect(workflow).toMatch(/^ {4}tags: \['\[0-9\]\+\.\[0-9\]\+\.\[0-9\]\+'\]$/m);
    expect(workflow).toMatch(/^ {6}- README\.md$/m);
    expect(workflow).toMatch(/^ {2}workflow_dispatch:/m);
    expect(workflow).not.toMatch(/^ {2}(pull_request|pull_request_target|workflow_run):/m);
  });

  it('runs only in the upstream repository, one run at a time, with a time limit', () => {
    expect(workflow).toMatch(/^ {4}if: github\.repository == 'miguelcorreia19\/nginx-server'$/m);
    expect(workflow).toMatch(/^concurrency:\n {2}group: dockerhub-description\n/m);
    expect(workflow).toMatch(/^ {4}timeout-minutes: \d+$/m);
  });

  it('has a read-only token and uses no secret but DOCKERHUB_TOKEN, once', () => {
    expect(workflow).toMatch(/^permissions:\n {2}contents: read\n/m);
    expect(workflow).not.toMatch(/: write\b/);
    expect([...workflow.matchAll(/secrets\.(\w+)/g)].map(([, s]) => s)).toEqual(['DOCKERHUB_TOKEN']);
  });

  it('publishes main\'s README through the converter, and leaves the short description alone', () => {
    expect(workflow).toMatch(/uses: actions\/checkout@[0-9a-f]{40} # v\d+\.\d+\.\d+\n {8}with:\n {10}ref: main\n {10}persist-credentials: false\n/);
    expect(workflow).toContain('node .github/scripts/dockerhub-readme.js README.md "$RUNNER_TEMP/dockerhub-readme.md"');
    expect(workflow).toMatch(/readme-filepath: \$\{\{ runner\.temp \}\}\/dockerhub-readme\.md/);
    expect(workflow).toMatch(/repository: miguelcorreia19\/nginx-server\n/);
    // v5.0.0 reads this input with Boolean(), so even 'false' would enable it.
    expect(workflow).not.toMatch(/^\s+(enable-url-completion|short-description):/m);
  });

  it('never builds, tags or pushes an image', () => {
    expect(workflow).not.toMatch(/docker (build|push|tag)\b|buildx|imagetools|--push\b|docker login|login-action/);
  });
});
