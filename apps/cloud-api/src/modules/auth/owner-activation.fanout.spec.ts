import { BadRequestException, HttpException } from '@nestjs/common';
import * as schema from '../../database/schema';
import { ParentLinkClient, type OwnerInviteInfo } from '../parent-link/parent-link.client';
import { ParentRequestError } from '../parent-link/parent-link.errors';
import {
  ACTIVATION_OPTIONS,
  MAX_ACTIVATION_CANDIDATES,
  OwnerActivationService,
} from './owner-activation.service';

/**
 * Unit tier for what the Postgres spec cannot show cheaply: how many HOSTED calls one public
 * endpoint can cause. The database is a fake that returns a fixed candidate list (the SQL
 * itself is covered by test/postgres/owner-activation.postgres.spec.ts); the parent counts calls.
 */

const EMAIL = 'vlasnik@example.rs';
const FUTURE = new Date(Date.now() + 3600_000).toISOString();

class CountingParent extends ParentLinkClient {
  invites = new Map<string, OwnerInviteInfo>();
  lookups: string[] = [];
  claims: string[] = [];
  async changes(): Promise<never> {
    throw new Error('not used');
  }
  async checkLicence(): Promise<never> {
    throw new Error('not used');
  }
  async getClient(): Promise<never> {
    throw new Error('not used');
  }
  async requestInstallation(): Promise<never> {
    throw new Error('not used');
  }
  async getOwnerInvite(subscriptionId: string): Promise<OwnerInviteInfo> {
    this.lookups.push(subscriptionId);
    const inv = this.invites.get(subscriptionId);
    if (!inv) throw new ParentRequestError('invite_not_found', 404);
    return inv;
  }
  async claimOwnerInvite(subscriptionId: string): Promise<void> {
    this.claims.push(subscriptionId);
    // The code is wrong on purpose: the scan is under test, not owner creation.
    throw new ParentRequestError('invite_invalid', 409);
  }
}

function fakeDb(candidates: Array<{ tenantId: string; subscriptionId: string }>) {
  const select = () => {
    let table: unknown;
    const chain: any = {
      from: (t: unknown) => {
        table = t;
        return chain;
      },
      innerJoin: () => chain,
      where: () => chain,
      orderBy: () => chain,
      limit: () => {
        if (table === schema.tenantLicenceState) return Promise.resolve(candidates);
        if (table === schema.roles) return Promise.resolve([{ id: 'owner-role' }]);
        return Promise.resolve([]); // employees: no e-mail clash
      },
    };
    return chain;
  };
  return { select, transaction: async () => undefined };
}

function restaurants(n: number) {
  return Array.from({ length: n }, (_, i) => ({ tenantId: `t-${i}`, subscriptionId: `s-${i}` }));
}

function build(
  candidates: Array<{ tenantId: string; subscriptionId: string }>,
  options: { callsPerMinute?: number } = {}
) {
  const parent = new CountingParent();
  const clock = { t: 1_000_000 };
  const service = new OwnerActivationService(
    fakeDb(candidates) as any,
    { hash: async () => 'hash' } as any,
    parent,
    [0, 0, 0],
    { ...options, now: () => clock.t }
  );
  return { service, parent, clock };
}

const attempt = { email: EMAIL, code: 'WRONG-CODE', password: 'dovoljno-dugacka-lozinka' };

describe('owner activation: hosted-call fan-out', () => {
  it('asks the parent about a subscription at most once inside the cache window', async () => {
    const { service, parent, clock } = build(restaurants(5));
    for (let i = 0; i < 4; i++) {
      await expect(service.activate(attempt)).rejects.toBeInstanceOf(BadRequestException);
      clock.t += 5_000;
    }
    expect(parent.lookups).toHaveLength(5);
    expect(new Set(parent.lookups).size).toBe(5);

    clock.t += 61_000; // window over: asked again, not remembered forever
    await expect(service.activate(attempt)).rejects.toBeInstanceOf(BadRequestException);
    expect(parent.lookups).toHaveLength(10);
  });

  it('does not re-ask about invites that are already used or expired', async () => {
    const { service, parent } = build(restaurants(2));
    parent.invites.set('s-0', {
      email: EMAIL,
      expiresAt: FUTURE,
      usedAt: new Date().toISOString(),
    });
    parent.invites.set('s-1', { email: EMAIL, expiresAt: new Date(0).toISOString(), usedAt: null });
    await expect(service.activate(attempt)).rejects.toBeInstanceOf(BadRequestException);
    await expect(service.activate(attempt)).rejects.toBeInstanceOf(BadRequestException);
    expect(parent.lookups).toHaveLength(2);
    expect(parent.claims).toHaveLength(0);
  });

  it('refuses honestly (429, Serbian) when the global budget is spent, and never says "invalid"', async () => {
    const { service, parent, clock } = build(restaurants(10), { callsPerMinute: 4 });
    const err: any = await service.activate(attempt).catch((e) => e);
    expect(err).toBeInstanceOf(HttpException);
    expect(err).not.toBeInstanceOf(BadRequestException);
    expect(err.getStatus()).toBe(429);
    expect(err.getResponse()).toMatchObject({ code: 'activation_busy' });
    expect(String(err.getResponse().message)).toMatch(/pokušajte/i);
    expect(parent.lookups).toHaveLength(4);

    // A different caller in the same minute gets the same honest refusal and no hosted call.
    await expect(service.activate(attempt)).rejects.toMatchObject({ status: 429 });
    expect(parent.lookups).toHaveLength(4);

    clock.t += 61_000; // the budget is per minute
    await service.activate(attempt).catch(() => undefined);
    expect(parent.lookups.length).toBeGreaterThan(4);
  });

  it('still finds an invite re-issued for a restaurant beyond the first lookup batch', async () => {
    const total = MAX_ACTIVATION_CANDIDATES + 10;
    const { service, parent, clock } = build(restaurants(total));
    // Newest restaurants first, so the OLD restaurant is last in the candidate list.
    const oldest = `s-${total - 1}`;
    parent.invites.set(oldest, { email: EMAIL, expiresAt: FUTURE, usedAt: null });

    // First request looks through one batch and does not reach the old restaurant...
    await expect(service.activate(attempt)).rejects.toBeInstanceOf(BadRequestException);
    expect(parent.lookups.length).toBeLessThanOrEqual(MAX_ACTIVATION_CANDIDATES);
    expect(parent.claims).toHaveLength(0);

    // ...the next one rotates on to the restaurants not asked about yet and finds it.
    clock.t += 1_000;
    await expect(service.activate(attempt)).rejects.toBeInstanceOf(BadRequestException);
    expect(parent.claims).toEqual([oldest]);
  });

  it('exposes the option token used to configure the limits', () => {
    expect(typeof ACTIVATION_OPTIONS).toBe('symbol');
  });
});
