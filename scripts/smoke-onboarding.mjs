#!/usr/bin/env node
/**
 * Smoke test of wizard-only onboarding against a running stack (NAS staging, or any cloud-api
 * plus site-gateway pair). It walks the path a restaurant owner walks, through the real HTTP
 * APIs, and stops at the first step that does not hold:
 *
 *   1. login            the owner logs in to cloud-api (e-mail + password);
 *   2. first-run        every pending "Prvo pokretanje" step is completed (or skipped where the
 *                       product allows it), so the tenant has a location;
 *   3. gateway          the location's gateway is online; with --link-gateway an unlinked
 *                       gateway is linked first with a fresh gateway code (POST /api/cloud-link);
 *   4. request          a new till asks the gateway to be approved (POST /api/pairing/requests),
 *                       as the till page does; it must run on the restaurant's LAN;
 *   5. approve          the owner finds the waiting card with the same verification number and
 *                       approves it (GET + POST /devices/terminal-requests), as Povezivanje
 *                       restorana does;
 *   6. collect          the till polls the gateway until it collects its credential, then makes
 *                       one authenticated call via the gateway proxy;
 *   7. online           GET /devices/location-status shows the till 'online' (timeout 120 s).
 *
 * Exit code 0 means every step passed; otherwise non-zero with the failing step named.
 *
 * Credentials come from arguments or the environment, never from this repository:
 *   --owner-email / SMOKE_OWNER_EMAIL, --owner-password / SMOKE_OWNER_PASSWORD.
 *
 * Usage:
 *   node scripts/smoke-onboarding.mjs --cloud http://192.168.1.199:13000 \
 *     --gateway http://192.168.1.199:13100 --owner-email owner@example.rs --owner-password '...'
 *
 * Options:
 *   --tenant-id <uuid>     when the e-mail exists in several restaurants
 *   --location-id <uuid>   adopt this existing location in the "Lokal" step (pass it for a
 *                          tenant that already has a location, or a new one is created)
 *   --location-name <s>    name for a new location (default "Smoke lokal")
 *   --owner-pin <digits>   set the owner's till PIN if that step is pending (else it is skipped)
 *   --link-gateway         link an unlinked gateway when the location has none
 *   --timeout <s>          how long to wait at each waiting step (default 120)
 *
 * It creates real rows (a location if none, stations, tables, a till device). Run it against a
 * test tenant; revoke the till afterwards in "Upravljanje lokalom" if it should not stay.
 */

const args = parseArgs(process.argv.slice(2));
const CLOUD = trimSlash(args.cloud ?? process.env.SMOKE_CLOUD_URL ?? '');
const GATEWAY = trimSlash(args.gateway ?? process.env.SMOKE_GATEWAY_URL ?? '');
const EMAIL = args['owner-email'] ?? process.env.SMOKE_OWNER_EMAIL ?? '';
const PASSWORD = args['owner-password'] ?? process.env.SMOKE_OWNER_PASSWORD ?? '';
const TIMEOUT_S = Number(args.timeout ?? 120);
const API = `${CLOUD}/api/v1`;

let token = null;
let currentStep = 'arguments';

function parseArgs(argv) {
  const out = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (!a.startsWith('--')) continue;
    const key = a.slice(2);
    const next = argv[i + 1];
    if (next === undefined || next.startsWith('--')) out[key] = true;
    else {
      out[key] = next;
      i++;
    }
  }
  return out;
}

function trimSlash(s) {
  return String(s).replace(/\/+$/, '');
}

function log(msg) {
  console.log(`[${new Date().toISOString()}] ${currentStep}: ${msg}`);
}

class StepError extends Error {}

function fail(msg) {
  throw new StepError(msg);
}

function step(name) {
  currentStep = name;
  log('start');
}

async function call(method, url, { body, headers = {}, auth = true } = {}) {
  const h = { accept: 'application/json', ...headers };
  if (body !== undefined) h['content-type'] = 'application/json';
  if (auth && token) h.authorization = `Bearer ${token}`;
  let res;
  try {
    res = await fetch(url, {
      method,
      headers: h,
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(20_000),
    });
  } catch (err) {
    fail(`${method} ${url} did not answer (${err?.cause?.code ?? err?.name ?? err})`);
  }
  const text = await res.text();
  let json = null;
  try {
    json = text ? JSON.parse(text) : null;
  } catch {
    json = null;
  }
  return { status: res.status, json, text };
}

function expectOk(r, what) {
  if (r.status < 200 || r.status >= 300) {
    // The body is printed because it names the refusal; it never holds this script's secrets.
    fail(`${what} answered ${r.status}: ${r.text.slice(0, 300)}`);
  }
  return r.json;
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function locationStatus(locationId) {
  return expectOk(
    await call(
      'GET',
      `${API}/devices/location-status?locationId=${encodeURIComponent(locationId)}`
    ),
    'GET /devices/location-status'
  );
}

async function waitFor(what, seconds, probe) {
  const deadline = Date.now() + seconds * 1000;
  let last = null;
  while (Date.now() < deadline) {
    last = await probe();
    if (last.done) return last.value;
    await sleep(3000);
  }
  fail(
    `${what} not reached within ${seconds} s (last seen: ${JSON.stringify(last?.seen ?? null)})`
  );
}

async function main() {
  step('arguments');
  if (!CLOUD || !GATEWAY) fail('--cloud and --gateway are required');
  if (!EMAIL || !PASSWORD) {
    fail(
      'owner credentials are required (--owner-email/--owner-password or SMOKE_OWNER_EMAIL/SMOKE_OWNER_PASSWORD)'
    );
  }
  log(`cloud ${CLOUD}, gateway ${GATEWAY}`);

  // 1 ──────────────────────────────────────────────────────────────────────
  step('1 login');
  const loginBody = { email: EMAIL, password: PASSWORD };
  if (args['tenant-id']) loginBody.tenantId = args['tenant-id'];
  const login = await call('POST', `${API}/auth/login`, { body: loginBody, auth: false });
  if (login.status === 409) fail('the e-mail is in several restaurants; pass --tenant-id');
  const session = expectOk(login, 'POST /auth/login');
  token = session?.accessToken;
  if (!token) fail('login answered without an accessToken (is the token omitted from the body?)');
  const me = expectOk(await call('GET', `${API}/auth/me`), 'GET /auth/me');
  log(`logged in as ${me.firstName} ${me.lastName}, tenant ${me.tenantId}`);

  // 2 ──────────────────────────────────────────────────────────────────────
  step('2 first-run');
  let progress = expectOk(
    await call('GET', `${API}/onboarding/progress`),
    'GET /onboarding/progress'
  );
  for (const s of progress.steps) {
    if (s.status !== 'pending') {
      log(`${s.key}: already ${s.status}`);
      continue;
    }
    let r;
    switch (s.key) {
      case 'location':
        r = await call('POST', `${API}/onboarding/steps/location`, {
          body: args['location-id']
            ? { useExistingLocationId: args['location-id'] }
            : { name: args['location-name'] ?? 'Smoke lokal' },
        });
        break;
      case 'stations':
        r = await call('POST', `${API}/onboarding/steps/stations`, {
          body: {
            stations: [
              { code: 'Kitchen', name: 'Kuhinja' },
              { code: 'Beverages', name: 'Šank' },
            ],
          },
        });
        break;
      case 'owner_pin':
        r = args['owner-pin']
          ? await call('POST', `${API}/onboarding/steps/owner_pin`, {
              body: { pin: String(args['owner-pin']) },
            })
          : await call('POST', `${API}/onboarding/steps/owner_pin/skip`);
        break;
      case 'menu':
        r = await call('POST', `${API}/onboarding/steps/menu`, { body: { mode: 'sample' } });
        // A tenant that already has products refuses the sample (409); its own menu is kept.
        if (r.status === 409) {
          log(`menu: sample refused (${r.json?.message}); keeping the existing menu`);
          r = await call('POST', `${API}/onboarding/steps/menu`, { body: { mode: 'empty' } });
        }
        break;
      case 'tables':
        r = await call('POST', `${API}/onboarding/steps/tables`, { body: { count: 5 } });
        break;
      case 'connect':
        // Completed by the gateway's own link (step 3), not by a call here.
        log('connect: left to the gateway link');
        continue;
      default:
        log(`${s.key}: unknown step, skipped`);
        continue;
    }
    expectOk(r, `step ${s.key}`);
    log(`${s.key}: done`);
  }
  progress = expectOk(await call('GET', `${API}/onboarding/progress`), 'GET /onboarding/progress');
  const locationId = progress.locationId;
  if (!locationId) fail('no location after the first-run steps');
  log(`location ${locationId}`);

  // 3 ──────────────────────────────────────────────────────────────────────
  step('3 gateway');
  // The gateway's own word decides whether it needs a link: the location may still list an
  // older gateway that has gone quiet, and that one must not be mistaken for this box.
  const before = await call('GET', `${GATEWAY}/api/setup-status`, { auth: false });
  if (before.status !== 200) fail(`GET gateway /api/setup-status answered ${before.status}`);
  if (before.json?.linked !== true) {
    if (!args['link-gateway']) {
      fail(`${GATEWAY} is not linked; link it in the wizard or pass --link-gateway`);
    }
    const code = expectOk(
      await call('POST', `${API}/devices/pairing-codes`, {
        body: { deviceType: 'site_gateway', locationId },
      }),
      'POST /devices/pairing-codes (site_gateway)'
    );
    log(`gateway code issued (${code.displayCode}); linking ${GATEWAY}`);
    expectOk(
      await call('POST', `${GATEWAY}/api/cloud-link`, { body: { code: code.code }, auth: false }),
      'POST gateway /api/cloud-link'
    );
    log('linked; the gateway restarts to use its new identity');
  }
  const gateway = await waitFor('gateway online', TIMEOUT_S, async () => {
    const st = await locationStatus(locationId);
    return { done: st.gateway?.status === 'online', value: st.gateway, seen: st.gateway };
  });
  log(`gateway ${gateway.id} (${gateway.name}) online`);
  const setup = await call('GET', `${GATEWAY}/api/setup-status`, { auth: false });
  if (setup.status !== 200 || setup.json?.linked !== true) {
    fail(`${GATEWAY} does not say it is linked (${setup.status}: ${setup.text.slice(0, 200)})`);
  }

  // 4 ──────────────────────────────────────────────────────────────────────
  // What a new till does when it opens the gateway and taps "Ovo je kasa". The gateway accepts
  // this only from its LAN, so the script has to run on the restaurant's network (a 403
  // PAIRING_LAN_ONLY here means it does not, or the gateway sees a proxy's address instead).
  step('4 request');
  const asked = expectOk(
    await call('POST', `${GATEWAY}/api/pairing/requests`, {
      body: { deviceType: 'pos' },
      auth: false,
    }),
    'POST gateway /api/pairing/requests'
  );
  // The poll secret is the device's alone: kept in memory, sent only as a header, never printed.
  const requestSecret = asked?.secret;
  if (!asked?.requestId || !requestSecret || !/^\d{6}$/.test(asked?.verificationCode ?? '')) {
    fail('the gateway answered without a request id, secret or verification number');
  }
  log(
    `request ${asked.requestId} waiting, number ${asked.verificationCode} (expires ${asked.expiresAt})`
  );

  // 5 ──────────────────────────────────────────────────────────────────────
  // What the owner does in Povezivanje restorana (admin-web PendingDevices): find the card with
  // the same number as the device shows, then Odobri. The relay carries the request up on its 2 s
  // poll, so the card may take a moment to appear.
  step('5 approve');
  const card = await waitFor('request listed to the owner', TIMEOUT_S, async () => {
    const list = expectOk(
      await call(
        'GET',
        `${API}/devices/terminal-requests?locationId=${encodeURIComponent(locationId)}`
      ),
      'GET /devices/terminal-requests'
    );
    const same = (list ?? []).filter((r) => r.verificationCode === asked.verificationCode);
    // Two cards with one number: the owner could not tell them apart, and neither may the script.
    if (same.length > 1)
      fail(`${same.length} waiting devices show number ${asked.verificationCode}`);
    return { done: same.length === 1, value: same[0], seen: (list ?? []).length };
  });
  const approval = expectOk(
    await call('POST', `${API}/devices/terminal-requests/${encodeURIComponent(card.id)}/approve`, {
      body: { name: 'Smoke kasa' },
    }),
    'POST /devices/terminal-requests/:id/approve'
  );
  log(`approved as terminal ${approval?.terminalDeviceId}`);

  // 6 ──────────────────────────────────────────────────────────────────────
  // The device's own 2 s poll: the relay brings the decision down and stores the terminal, and
  // the device collects its credential exactly once.
  step('6 collect');
  const collected = await waitFor('credential collected', TIMEOUT_S, async () => {
    const r = await call(
      'GET',
      `${GATEWAY}/api/pairing/requests/${encodeURIComponent(asked.requestId)}`,
      {
        auth: false,
        headers: { 'x-pairing-secret': requestSecret },
      }
    );
    const status = r.json?.status;
    if (r.status !== 200) fail(`the device poll answered ${r.status}`);
    if (['rejected', 'expired', 'collected', 'approved_lost'].includes(status)) {
      fail(`the device poll answered '${status}' instead of the approval`);
    }
    // Only the status is ever shown: the approved body holds the credential and locator token.
    return { done: status === 'approved', value: r.json, seen: status };
  });
  const tillId = collected?.device?.id;
  if (!tillId || !collected.credential)
    fail('the approval was collected without a device or credential');
  if (approval?.terminalDeviceId && tillId !== approval.terminalDeviceId) {
    fail(`the device collected terminal ${tillId}, not the approved ${approval.terminalDeviceId}`);
  }
  log(`till ${tillId} paired (${collected.deviceType})`);
  // One authenticated call as the till, through the gateway's cloud proxy: it proves the proxy is
  // on, and the gateway notes the till as seen, which its next heartbeat reports to the cloud.
  const viaProxy = await call('GET', `${GATEWAY}/api/backend/health/live`, {
    auth: false,
    headers: { 'x-device-id': tillId, 'x-device-credential': collected.credential },
  });
  if (viaProxy.status !== 200) {
    fail(
      `GET gateway /api/backend/health/live as the till answered ${viaProxy.status}: ${viaProxy.text.slice(0, 200)}`
    );
  }
  log('till reached the cloud through the gateway proxy');

  // 7 ──────────────────────────────────────────────────────────────────────
  step('7 online');
  const started = Date.now();
  const till = await waitFor('till online', TIMEOUT_S, async () => {
    const st = await locationStatus(locationId);
    const t = st.terminals?.find((x) => x.id === tillId);
    return { done: t?.status === 'online', value: t, seen: t ?? null };
  });
  log(`till ${till.id} '${till.name}' online after ${Math.round((Date.now() - started) / 1000)} s`);

  currentStep = 'result';
  log('PASS: every step held');
}

main().catch((err) => {
  if (err instanceof StepError) {
    console.error(`[${new Date().toISOString()}] FAIL at step "${currentStep}": ${err.message}`);
  } else {
    console.error(
      `[${new Date().toISOString()}] FAIL at step "${currentStep}": unexpected ${err?.stack ?? err}`
    );
  }
  process.exit(1);
});
