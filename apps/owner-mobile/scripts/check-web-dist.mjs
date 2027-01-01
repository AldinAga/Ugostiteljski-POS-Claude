// Expo single-page exports load their entry from the same origin under /_expo/static/js/web/.
import { readFileSync, statSync } from 'node:fs';
import { dirname, join } from 'node:path';

const PAGE_URL = new URL('https://expo-export.invalid/');
const BUNDLE_PATH = /^\/_expo\/static\/js\/web\/[\w.-]+\.js$/;
const TEXT_ELEMENTS = new Set([
  'script',
  'noscript',
  'style',
  'title',
  'textarea',
  'iframe',
  'xmp',
  'noembed',
  'noframes',
]);

function entryScriptProblem(html, dist) {
  // Scan the generated template's tags without treating comments, quoted attributes,
  // text elements, or nested template contents as executable markup.
  const tags =
    /<!--[\s\S]*?(?:-->|$)|<(\/?)([a-z][\w:-]*)(?=[\s/>])((?:[^"'<>]|"[^"]*"|'[^']*')*)>/gi;
  let templateDepth = 0;
  let hasEntry = false;

  for (let tag; (tag = tags.exec(html));) {
    const [, closing, name, attributes] = tag;
    const element = name?.toLowerCase();
    if (element === 'template') {
      templateDepth = Math.max(0, templateDepth + (closing ? -1 : 1));
    }
    if (closing || !element) continue;
    if (element === 'plaintext') break;
    if (TEXT_ELEMENTS.has(element)) {
      // The browser consumes these contents as text and needs a complete script end tag.
      const end = new RegExp(`</${element}[\\t\\n\\f\\r ]*/?>`, 'gi');
      end.lastIndex = tags.lastIndex;
      if (!end.exec(html)) break;
      tags.lastIndex = end.lastIndex;
    }
    if (templateDepth || element !== 'script') continue;

    const attrs = new Map();
    for (const [, key, double, single, bare] of attributes.matchAll(
      /([^\s"'<>/=]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+)))?/g
    )) {
      const attr = key.toLowerCase();
      if (!attrs.has(attr)) attrs.set(attr, double ?? single ?? bare ?? '');
    }
    const type = attrs.get('type')?.trim().toLowerCase();
    if (
      attrs.has('nomodule') ||
      (type && !/^(module|(?:text|application)\/javascript)$/.test(type))
    ) {
      continue;
    }
    if (!attrs.has('src')) {
      return "dist-web/index.html sadrži inline skriptu koju CSP script-src 'self' blokira.";
    }

    const src = attrs
      .get('src')
      .trim()
      .replace(/[\t\r\n]/g, '');
    if (!src || !URL.canParse(src, PAGE_URL)) continue;
    const url = new URL(src, PAGE_URL);
    if (!BUNDLE_PATH.test(url.pathname)) continue;
    // The deployment host varies, so the export must reference its own files by path.
    if (url.origin !== PAGE_URL.origin || /^(?:[\w+.-]+:|[/\\]{2})/.test(src)) {
      return `CSP script-src 'self' blokira ulaznu skriptu sa druge adrese (${src}).`;
    }
    // nginx also serves this index at nested routes, where relative paths resolve differently.
    if (!src.startsWith('/')) {
      return `Putanja ulazne skripte mora da počinje znakom / (${src}).`;
    }
    if (!statSync(join(dist, url.pathname.slice(1)), { throwIfNoEntry: false })?.isFile()) {
      return `U web izvozu nedostaje datoteka ulazne skripte ${url.pathname}.`;
    }
    hasEntry = true;
  }
  return hasEntry
    ? null
    : 'dist-web/index.html nema ulazne skripte koju pregledač može da pokrene.';
}

const file = process.argv[2] ?? 'dist-web/index.html';
const problem = entryScriptProblem(readFileSync(file, 'utf8'), dirname(file));
if (problem) {
  console.error(problem);
  process.exit(1);
}
console.log('Provera web izvoza je uspešna. Ulazna skripta je dostupna.');
