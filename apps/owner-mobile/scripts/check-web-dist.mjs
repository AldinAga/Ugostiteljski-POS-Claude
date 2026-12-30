// Fails the web build when dist-web/index.html would ship a blank page: the app starts only from
// an external <script src> entry bundle, and a bundle tag that ended up inside an HTML comment
// (Expo inserts it at the first closing body tag, even one written in a comment) never runs.
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

export function entryScriptProblem(html) {
  const outsideComments = html.replace(/<!--[\s\S]*?-->/g, '');
  if (
    !/<script\b[^>]*\bsrc="[^"]*\/_expo\/static\/js\/web\/[^"]+\.js"[^>]*>/.test(outsideComments)
  ) {
    return 'dist-web/index.html has no entry script outside HTML comments (blank page).';
  }
  if (/<script\b(?![^>]*\bsrc=)[^>]*>/.test(outsideComments)) {
    return 'dist-web/index.html has an inline script (CSP script-src self would block it).';
  }
  return null;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const file = process.argv[2] ?? 'dist-web/index.html';
  const problem = entryScriptProblem(readFileSync(file, 'utf8'));
  if (problem) {
    console.error(problem);
    process.exit(1);
  }
  console.log('web dist ok: entry script present outside comments');
}
