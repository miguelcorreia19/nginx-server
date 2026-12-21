#!/usr/bin/env node
'use strict';

// Turns README.md into the Docker Hub repository description, for
// .github/workflows/dockerhub-description.yml.
//
// Docker Hub renders the description outside the repository, so every link
// and image that is relative in README.md would point nowhere there. This
// rewrites each one to an absolute GitHub URL on the main branch:
//   - links (to files, folders and README anchors) to
//     https://github.com/miguelcorreia19/nginx-server/tree/main/<path>
//     (GitHub redirects a file's tree URL to its blob view);
//   - images to .../raw/main/<path>, so Docker Hub receives the image itself.
// Absolute URLs (any scheme, or protocol-relative), mailto: links and anything
// inside code blocks or code spans are left as they are.
//
// peter-evans/dockerhub-description can complete URLs itself, but it builds
// them from GITHUB_REF_NAME, so a run started by a release tag would link to
// that tag rather than to main. This script always links to main, whatever
// started the run.
//
// Usage: node dockerhub-readme.js <README.md> <output.md>
// Exit status: 0 written, 1 the result exceeds Docker Hub's 25,000-byte limit
// (rather than letting the description be cut off silently), 2 unusable input.

const fs = require('fs');

const REPOSITORY_URL = 'https://github.com/miguelcorreia19/nginx-server';
const LINK_PREFIX = `${REPOSITORY_URL}/tree/main/`;
const IMAGE_PREFIX = `${REPOSITORY_URL}/raw/main/`;
const README_PATH = 'README.md';
// Docker Hub's limit for the full description, in bytes.
const MAX_BYTES = 25000;

class InputError extends Error {}

const isAbsolute = (target) => /^[a-z][a-z0-9+.-]*:/i.test(target) || target.startsWith('//');

function absolute(target, image) {
  if (target === '' || isAbsolute(target)) return target;
  if (target.startsWith('#')) return `${LINK_PREFIX}${README_PATH}${target}`;
  const relative = target.replace(/^(\.\/)+/, '');
  if (relative.startsWith('/') || relative.split(/[/?#]/).includes('..')) {
    throw new InputError(`link "${target}" does not stay inside the repository`);
  }
  return `${image ? IMAGE_PREFIX : LINK_PREFIX}${relative}`;
}

// [text](target "title") and ![alt](target "title"). The text may hold one
// level of brackets, so an image wrapped in a link is matched as the link, and
// its own image is then rewritten through the recursive call.
const INLINE = /(!?)\[((?:[^[\]]|\[[^\]]*\])*)\]\(\s*<?([^\s)>]*)>?((?:\s+(?:"[^"]*"|'[^']*'))?)\s*\)/g;
const HTML_ATTRIBUTE = /(<(img|a)\b[^>]*?\s(src|href)\s*=\s*)(["'])([^"']*)\4/gi;
const DEFINITION = /^( {0,3}\[[^\]]+\]:\s*)<?([^\s>]+)>?(.*)$/;

function rewriteText(text) {
  return text
    .replace(INLINE, (_, bang, label, target, title) =>
      `${bang}[${rewriteText(label)}](${absolute(target, bang === '!')}${title})`)
    .replace(HTML_ATTRIBUTE, (_, before, tag, attribute, quote, target) =>
      `${before}${quote}${absolute(target, tag.toLowerCase() === 'img' && attribute.toLowerCase() === 'src')}${quote}`);
}

// Code spans are copied unchanged. They are swapped for placeholders while the
// line is rewritten, so a link whose text is a code span — [`docs/`](docs/) —
// is still found, but a link written inside a code span is not touched.
function rewriteLine(line) {
  const definition = line.match(DEFINITION);
  if (definition) {
    const [, before, target, rest] = definition;
    return `${before}${absolute(target, false)}${rest}`;
  }
  const spans = [];
  const masked = line.replace(/(`+)[^`]*?\1/g, (span) => `\u0000${spans.push(span) - 1}\u0000`);
  return rewriteText(masked).replace(/\u0000(\d+)\u0000/g, (_, i) => spans[Number(i)]);
}

function completeUrls(markdown) {
  let fence = null;
  return markdown.split('\n').map((line) => {
    const marker = line.match(/^ {0,3}(`{3,}|~{3,})/);
    if (fence) {
      if (marker && marker[1][0] === fence[0] && marker[1].length >= fence.length) fence = null;
      return line;
    }
    if (marker) {
      fence = marker[1];
      return line;
    }
    return rewriteLine(line);
  }).join('\n');
}

function main(argv) {
  const [input, output] = argv;
  if (!input || !output) throw new InputError('usage: dockerhub-readme.js <README.md> <output.md>');
  let markdown;
  try {
    markdown = fs.readFileSync(input, 'utf8');
  } catch (err) {
    throw new InputError(`${input}: ${err.message}`);
  }
  const description = completeUrls(markdown);
  const bytes = Buffer.byteLength(description, 'utf8');
  if (bytes > MAX_BYTES) {
    console.error(`::error title=Docker Hub description too long::${bytes} bytes; Docker Hub accepts at most ${MAX_BYTES}`);
    return 1;
  }
  fs.writeFileSync(output, description);
  console.log(`Wrote ${output}: ${bytes} bytes (limit ${MAX_BYTES}), links pointing at ${LINK_PREFIX}`);
  return 0;
}

if (require.main === module) {
  try {
    process.exitCode = main(process.argv.slice(2));
  } catch (err) {
    if (!(err instanceof InputError)) throw err;
    console.error(`::error title=Unusable README::${err.message}`);
    process.exitCode = 2;
  }
}

module.exports = {
  InputError, completeUrls, main, LINK_PREFIX, IMAGE_PREFIX, MAX_BYTES,
};
