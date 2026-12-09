import { afterEach, describe, expect, it } from 'vitest';
import * as fs from 'node:fs';
import * as net from 'node:net';
import * as os from 'node:os';
import * as path from 'node:path';
import type { NetworkInterfaceInfo } from 'node:os';
import {
  defaultDeps,
  main,
  parseServiceRunning,
  runPreflight,
  type Check,
  type PreflightDeps,
  type PreflightOptions,
} from './preflight.js';

function v4(address: string, internal = false): NetworkInterfaceInfo {
  return {
    address,
    netmask: '255.255.255.0',
    family: 'IPv4',
    mac: '00:00:00:00:00:00',
    internal,
    cidr: `${address}/24`,
  };
}

function portError(code: string): Error {
  return Object.assign(new Error(`listen ${code}`), { code });
}

/** A healthy Windows 10 x64 machine; each test breaks exactly one thing. */
function deps(overrides: Partial<PreflightDeps> = {}): PreflightDeps {
  return {
    platform: () => 'win32',
    release: () => '10.0.19045',
    env: { PROCESSOR_ARCHITECTURE: 'AMD64', ProgramData: 'C:\\ProgramData' },
    statfs: () => ({ bavail: 10 * 1024 * 1024, bsize: 4096 }),
    networkInterfaces: () => ({ Ethernet: [v4('192.168.1.50')] }),
    networkCategories: async () => ['Private'],
    fetch: async () => new Response('ok', { status: 200 }),
    probePort: async () => {},
    routeAddress: async () => null,
    serviceRunning: async () => false,
    ...overrides,
  };
}

const opts: PreflightOptions = { cloudUrl: 'https://cloud.example', upgrade: false };

async function check(id: Check['id'], d: PreflightDeps, o: Partial<PreflightOptions> = {}) {
  const { checks } = await runPreflight(d, { ...opts, ...o });
  const found = checks.find((c) => c.id === id);
  if (!found) throw new Error(`no ${id} check`);
  return found;
}

describe('runPreflight', () => {
  it('os: error on 32-bit Windows with the Serbian fix sentence', async () => {
    const c = await check('os', deps({ env: { PROCESSOR_ARCHITECTURE: 'x86' } }));
    expect(c.level).toBe('error');
    expect(c.fix).toBe('Gateway traži Windows 10 ili 11, 64-bitni.');
  });

  it('os: ok on Windows 10 x64 build 19045', async () => {
    const c = await check('os', deps());
    expect(c.level).toBe('ok');
  });

  it('os: a 32-bit process on 64-bit Windows still counts as 64-bit', async () => {
    const c = await check(
      'os',
      deps({ env: { PROCESSOR_ARCHITECTURE: 'x86', PROCESSOR_ARCHITEW6432: 'AMD64' } })
    );
    expect(c.level).toBe('ok');
  });

  it('disk: error below 2 GB and names the drive letter', async () => {
    const c = await check(
      'disk',
      deps({
        env: { PROCESSOR_ARCHITECTURE: 'AMD64', ProgramData: 'D:\\ProgramData' },
        statfs: () => ({ bavail: 1024, bsize: 1024 * 1024 }), // 1 GB
      })
    );
    expect(c.level).toBe('error');
    expect(c.fix).toBe('Oslobodite bar 2 GB na disku D:.');
  });

  it('disk: a statfs that throws is an error with the reason, never ok', async () => {
    const c = await check(
      'disk',
      deps({
        statfs: () => {
          throw new Error('ENOENT: no such drive');
        },
      })
    );
    expect(c.level).toBe('error');
    expect(c.title).toContain('ENOENT');
  });

  it('network: error when only loopback and 169.254 interfaces exist', async () => {
    const c = await check(
      'network',
      deps({
        networkInterfaces: () => ({
          lo: [v4('127.0.0.1', true)],
          Ethernet: [v4('169.254.10.20')],
        }),
      })
    );
    expect(c.level).toBe('error');
    expect(c.fix).toBe('Priključite mrežni kabl ili se povežite na Wi-Fi lokala.');
  });

  it('profile: Public is a warn, not an error', async () => {
    const c = await check(
      'profile',
      deps({ networkCategories: async () => ['Private', 'Public'] })
    );
    expect(c.level).toBe('warn');
    expect(c.fix).toContain('Privatna mreža');
  });

  it('profile: anything but Private warns, because the firewall rule is private-only', async () => {
    for (const categories of [['DomainAuthenticated'], [], ['Private', 'DomainAuthenticated']]) {
      const c = await check('profile', deps({ networkCategories: async () => categories }));
      expect(c.level, JSON.stringify(categories)).toBe('warn');
      expect(c.title).not.toBe('Mreža je privatna');
    }
    expect(
      (await check('profile', deps({ networkCategories: async () => ['Private'] }))).level
    ).toBe('ok');
  });

  it('profile: a PowerShell that fails is a warn with the reason, never ok', async () => {
    const c = await check(
      'profile',
      deps({
        networkCategories: async () => {
          throw new Error('powershell.exe not found');
        },
      })
    );
    expect(c.level).toBe('warn');
    expect(c.title).toContain('powershell.exe not found');
  });

  it('cloud: error names HTTP 503', async () => {
    let requested = '';
    const c = await check(
      'cloud',
      deps({
        fetch: async (url) => {
          requested = String(url);
          return new Response('down', { status: 503 });
        },
      }),
      { cloudUrl: 'https://cloud.example/' }
    );
    expect(requested).toBe('https://cloud.example/api/v1/health/live');
    expect(c.level).toBe('error');
    expect(c.title).toContain('HTTP 503');
    expect(c.fix).toBe('Proverite internet vezu ovog računara.');
  });

  it('cloud: error says nema odgovora on timeout', async () => {
    const c = await check(
      'cloud',
      deps({
        fetch: async () => {
          throw new DOMException('The operation was aborted due to timeout', 'TimeoutError');
        },
      })
    );
    expect(c.level).toBe('error');
    expect(c.title).toContain('nema odgovora');
  });

  it('port: EADDRINUSE is an error without --upgrade and ok with it', async () => {
    const busy = deps({
      probePort: async () => {
        throw portError('EADDRINUSE');
      },
    });
    const fresh = await check('port', busy);
    expect(fresh.level).toBe('error');
    expect(fresh.fix).toBe('Port 13100 koristi drugi program; zatvorite ga ili nas pozovite.');

    const upgrade = await check(
      'port',
      { ...busy, serviceRunning: async () => true },
      {
        upgrade: true,
      }
    );
    expect(upgrade.level).toBe('ok');
    expect(upgrade.title).toContain('koristi ga postojeći gateway; biće zamenjen');
  });

  it('port: with --upgrade a listener that is not our running service is still an error', async () => {
    const busy = (serviceRunning: PreflightDeps['serviceRunning']) =>
      deps({
        probePort: async () => {
          throw portError('EADDRINUSE');
        },
        serviceRunning,
      });
    expect(
      (
        await check(
          'port',
          busy(async () => false),
          { upgrade: true }
        )
      ).level
    ).toBe('error');
    // A crashed service probe must not turn into "existing gateway".
    const crashed = await check(
      'port',
      busy(async () => {
        throw new Error('sc.exe failed');
      }),
      { upgrade: true }
    );
    expect(crashed.level).toBe('error');
  });

  it('parseServiceRunning reads the numeric state, not the localized word', () => {
    expect(parseServiceRunning('SERVICE_NAME: X\n        STATE              : 4  RUNNING\n')).toBe(
      true
    );
    expect(parseServiceRunning('        ZUSTAND            : 4  AUSGEFÜHRT\n')).toBe(true);
    expect(parseServiceRunning('        STATE              : 1  STOPPED\n')).toBe(false);
    expect(parseServiceRunning('')).toBe(false);
  });

  it('port: EACCES reports the reserved-port sentence', async () => {
    const c = await check(
      'port',
      deps({
        probePort: async () => {
          throw portError('EACCES');
        },
      })
    );
    expect(c.level).toBe('error');
    expect(c.fix).toContain('Port 13100 je rezervisan u Windows-u (često Hyper-V/Docker).');
  });

  it('addresses come from lanUrls with port 13100', async () => {
    const { addresses } = await runPreflight(
      deps({
        networkInterfaces: () => ({
          lo: [v4('127.0.0.1', true)],
          Ethernet: [v4('192.168.1.50')],
          WiFi: [v4('10.0.0.7')],
        }),
      }),
      opts
    );
    expect(addresses).toEqual(['http://10.0.0.7:13100', 'http://192.168.1.50:13100']);
  });

  it('addresses: the interface that routes to the cloud goes first, ahead of a Hyper-V switch', async () => {
    let asked = '';
    const { addresses } = await runPreflight(
      deps({
        networkInterfaces: () => ({
          'vEthernet (WSL)': [v4('172.18.48.1')],
          Ethernet: [v4('192.168.1.200')],
        }),
        routeAddress: async (url) => {
          asked = url;
          return '192.168.1.200';
        },
      }),
      opts
    );
    expect(asked).toBe('https://cloud.example');
    expect(addresses).toEqual(['http://192.168.1.200:13100', 'http://172.18.48.1:13100']);
  });

  it('every check is reported once, in a fixed order', async () => {
    const { checks } = await runPreflight(deps(), opts);
    expect(checks.map((c) => c.id)).toEqual(['os', 'disk', 'network', 'profile', 'cloud', 'port']);
    expect(checks.every((c) => c.level === 'ok')).toBe(true);
  });
});

describe('cli', () => {
  const tmp: string[] = [];
  afterEach(() => {
    for (const dir of tmp.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
  });

  it('cli writes tab-separated UTF-8 lines with a BOM', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'preflight-'));
    tmp.push(dir);
    const out = path.join(dir, 'result.txt');
    await main(
      ['--cloud', 'https://cloud.example', '--out', out],
      deps({ networkCategories: async () => ['Public'] })
    );

    const bytes = fs.readFileSync(out);
    expect([...bytes.subarray(0, 3)]).toEqual([0xef, 0xbb, 0xbf]);
    const lines = bytes.subarray(3).toString('utf8').split('\r\n').filter(Boolean);
    expect(lines).toHaveLength(7);
    for (const line of lines.slice(0, 6)) expect(line.split('\t')).toHaveLength(3);
    expect(lines[3]!.startsWith('warn\t')).toBe(true);
    expect(lines[3]).toContain('Privatna mreža');
    expect(lines[6]).toBe('addr\thttp://192.168.1.50:13100');
  });

  it('cli refuses to run without --cloud and --out', async () => {
    await expect(main([], deps())).rejects.toThrow(/--cloud/);
  });
});

describe('real probe', () => {
  it('real probe: a server already listening on an ephemeral port makes the port check report busy', async () => {
    const server = net.createServer();
    await new Promise<void>((resolve) => server.listen(0, '0.0.0.0', resolve));
    const port = (server.address() as net.AddressInfo).port;
    try {
      const c = await check('port', deps({ probePort: defaultDeps.probePort }), { port });
      expect(c.level).toBe('error');
      expect(c.title).toContain('EADDRINUSE');
    } finally {
      await new Promise((resolve) => server.close(resolve));
    }
  });

  it('real probe: a free port is ok and is released again', async () => {
    const probe = net.createServer();
    await new Promise<void>((resolve) => probe.listen(0, '0.0.0.0', resolve));
    const port = (probe.address() as net.AddressInfo).port;
    await new Promise((resolve) => probe.close(resolve));

    const c = await check('port', deps({ probePort: defaultDeps.probePort }), { port });
    expect(c.level).toBe('ok');
    // Released: binding it again must succeed.
    await defaultDeps.probePort(port);
  });
});
