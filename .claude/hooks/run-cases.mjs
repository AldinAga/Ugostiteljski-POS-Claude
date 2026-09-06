import { readFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';

const HOOK = process.argv[2];
const CASES = process.argv[3];
const cases = JSON.parse(readFileSync(CASES, 'utf8'));

let failed = 0;
for (const c of cases) {
  const payload = JSON.stringify({ tool_name: 'Bash', tool_input: { command: c.command } });
  const out = execFileSync('node', [HOOK], { input: payload, encoding: 'utf8' });
  const actual = out.includes('"deny"') ? 'deny' : 'allow';
  const ok = actual === c.expect;
  if (!ok) failed++;
  console.log(`${ok ? 'OK  ' : 'FAIL'}  expected=${c.expect.padEnd(5)} got=${actual.padEnd(5)}  ${c.label}`);
}
console.log(`\n${cases.length - failed}/${cases.length} kontrola prošlo`);
process.exit(failed ? 1 : 0);
