import {
  BadRequestException,
  ConflictException,
  HttpException,
  HttpStatus,
  Inject,
  Injectable,
  Logger,
  Optional,
  ServiceUnavailableException,
  UnprocessableEntityException,
} from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import { and, desc, eq, sql } from 'drizzle-orm';
import * as schema from '../../database/schema';
import { PasswordHasherService } from '../../common/security/password-hasher.service';
import { ParentLinkClient, type OwnerInviteInfo } from '../parent-link/parent-link.client';
import { ParentRequestError, ParentUnavailableError } from '../parent-link/parent-link.errors';
import {
  ACTIVATION_PARENT_CALLS_PER_MINUTE,
  CallBudget,
  INVITE_CACHE_TTL_MS,
  InviteLookupCache,
  type ActivationLimitOptions,
} from './owner-activation.limits';

export const MIN_OWNER_PASSWORD_LENGTH = 12;

/**
 * How many restaurants one activation attempt may ASK THE PARENT about. A restaurant waits for
 * its owner for as long as it takes (invites expire after 72 h but support can re-issue one
 * for a restaurant of any age), so the candidate set is not bounded by an invite's life. The
 * cap keeps a backlog from turning a throttled public endpoint into dozens of calls to the
 * parent; the scan rotates (see findTargetsByInviteEmail), so a restaurant beyond one batch is
 * still reached by the next request instead of being invisible forever.
 */
export const MAX_ACTIVATION_CANDIDATES = 50;

/** Local rows read per request. Cheap (one SQL statement, no hosted call), so far above the cap. */
const MAX_CANDIDATE_ROWS = 1_000;

/** Optional injection token for the limits (cache TTL, hosted calls per minute, clock). */
export const ACTIVATION_OPTIONS = Symbol('OWNER_ACTIVATION_OPTIONS');

/** Optional injection token for the post-claim retry backoff; unset means 100/300/900 ms. */
export const RETRY_DELAYS = Symbol('OWNER_ACTIVATION_RETRY_DELAYS');

const UNAVAILABLE_MESSAGE = 'Centralni admin trenutno nije dostupan, pokušajte ponovo.';

type ErrorBody = { code: string; message: string };

const MESSAGES: Record<string, string> = {
  invite_invalid: 'E-pošta ili kod iz pozivnice nisu ispravni.',
  invite_locked: 'Previše pogrešnih pokušaja. Pozivnica je zaključana, obratite se podršci.',
  invite_used: 'Ova pozivnica je već iskorišćena.',
  invite_expired: 'Pozivnica je istekla. Zatražite novu.',
  subscription_not_live: 'Pretplata za ovaj lokal trenutno nije aktivna.',
  password_too_weak: `Lozinka mora imati najmanje ${MIN_OWNER_PASSWORD_LENGTH} znakova.`,
};

function body(code: string): ErrorBody {
  return { code, message: MESSAGES[code] };
}

export interface ActivatedOwner {
  id: string;
  tenantId: string;
  email: string | null;
  firstName: string | null;
  lastName: string | null;
}

/**
 * A new restaurant's owner turns the one-time invite from Centralni admin into an account.
 *
 * POS never stores or hashes invites: the parent is the single place that verifies the code
 * (normalised, constant-time, attempt-limited) and consumes it with a conditional UPDATE. This
 * service therefore (1) finds which restaurant the e-mail belongs to WITHOUT trusting any
 * client-supplied tenant id, (2) asks the parent to claim, and (3) only after a successful
 * claim creates the owner. An unreachable parent never produces an owner.
 */
@Injectable()
export class OwnerActivationService {
  private readonly logger = new Logger(OwnerActivationService.name);

  constructor(
    @Inject('DRIZZLE_DB') private readonly db: any,
    private readonly passwordHasher: PasswordHasherService,
    // null when CENTRAL_ADMIN_URL / token are not configured (see ParentLinkModule).
    @Inject(ParentLinkClient) private readonly parent: ParentLinkClient | null,
    // Backoff between attempts to create the owner after a successful claim (tests pass zeros).
    @Optional() @Inject(RETRY_DELAYS) private readonly retryDelaysMs: number[] = [100, 300, 900],
    @Optional() @Inject(ACTIVATION_OPTIONS) options?: ActivationLimitOptions
  ) {
    const now = options?.now ?? Date.now;
    this.inviteCache = new InviteLookupCache(options?.cacheTtlMs ?? INVITE_CACHE_TTL_MS, now);
    this.budget = new CallBudget(
      options?.callsPerMinute ?? ACTIVATION_PARENT_CALLS_PER_MINUTE,
      now
    );
    this.now = now;
  }

  private readonly inviteCache: InviteLookupCache;
  private readonly budget: CallBudget;
  private readonly now: () => number;

  async activate(input: {
    email: string;
    code: string;
    password: string;
  }): Promise<ActivatedOwner> {
    // First, so a weak password never burns one of the invite's five attempts at the parent.
    if (input.password.length < MIN_OWNER_PASSWORD_LENGTH) {
      throw new UnprocessableEntityException(body('password_too_weak'));
    }
    if (!this.parent) {
      throw new ServiceUnavailableException({
        code: 'parent_unavailable',
        message: UNAVAILABLE_MESSAGE,
      });
    }
    const parent = this.parent;

    // Hashed on EVERY path, before the scan: if argon2 ran only for a matching e-mail, the
    // response time would tell a caller "this e-mail has a pending invite". A residual
    // difference remains (a match costs extra parent and DB round trips); it is network-noisy
    // and the 5/min throttle bounds how often it can be sampled. Hashing here also keeps the
    // slow work out of the window between the claim and owner creation.
    const passwordHash = await this.passwordHasher.hash(input.password);

    const targets = await this.findTargetsByInviteEmail(parent, input.email);

    // One person can own two new restaurants under the same e-mail. Try them newest first and
    // stop at the first answer that is not "invalid". Each wrong try costs one of that
    // invite's five attempts at the parent; a plain typo would burn the same attempts, and the
    // lock itself is the parent's.
    for (const target of targets) {
      // A claim changes the invite at the parent (attempts, used, locked), so whatever was
      // remembered about it is stale from here on, success or not.
      this.budget.take();
      this.inviteCache.forget(target.subscriptionId);
      try {
        // Code and e-mail exactly as typed: normalisation and the comparison are the parent's.
        await parent.claimOwnerInvite(target.subscriptionId, {
          code: input.code,
          email: input.email,
        });
      } catch (e) {
        const mapped = this.translateClaimError(e);
        if (mapped instanceof BadRequestException) continue; // invite_invalid: try the next match
        throw mapped;
      }
      return this.createOwnerAfterClaim(target, input.email.trim().toLowerCase(), passwordHash);
    }
    throw new BadRequestException(body('invite_invalid'));
  }

  /**
   * Restaurants that have no owner yet, newest first, whose invite at the parent is for this
   * e-mail and is still usable, and where creating the owner can actually succeed (Owner role
   * present, e-mail not already an employee). A candidate failing any test simply does not
   * match, so wrong e-mail, no pending invite and "cannot be activated" are the same outcome
   * (empty list) and the caller cannot tell them apart.
   */
  private async findTargetsByInviteEmail(
    parent: ParentLinkClient,
    email: string
  ): Promise<Array<{ tenantId: string; subscriptionId: string }>> {
    const wanted = email.trim().toLowerCase();
    const candidates: Array<{ tenantId: string; subscriptionId: string }> = await this.db
      .select({
        tenantId: schema.tenantLicenceState.tenantId,
        subscriptionId: schema.tenantLicenceState.subscriptionId,
      })
      .from(schema.tenantLicenceState)
      .innerJoin(schema.tenants, eq(schema.tenants.id, schema.tenantLicenceState.tenantId))
      .where(
        and(
          eq(schema.tenants.status, 'active'),
          sql`NOT EXISTS (
            SELECT 1 FROM ${schema.employees} e
            JOIN ${schema.employeeRoles} er ON er.employee_id = e.id
            JOIN ${schema.roles} r ON r.id = er.role_id
            WHERE e.tenant_id = ${schema.tenantLicenceState.tenantId}
              AND r.tenant_id = ${schema.tenantLicenceState.tenantId}
              AND r.is_system = true
              AND lower(r.name) = 'owner'
          )`
        )
      )
      .orderBy(desc(schema.tenants.createdAt))
      .limit(MAX_CANDIDATE_ROWS);

    // Which restaurants to ASK about, and in what order. Restaurants are listed newest first,
    // but an invite can be re-issued for a restaurant of any age, so "ask the newest 50" would
    // make an old restaurant's re-issued invite invisible for good. Instead: answers still
    // fresh in the cache cost nothing and are used as they are; the rest are asked about
    // least-recently-asked first (never asked = first, newest first among those), at most
    // MAX_ACTIVATION_CANDIDATES per request and only while the global budget lasts. Every
    // restaurant is therefore reached within ceil(N / 50) requests, and an invite re-issued
    // after its restaurant was last asked about is found within the cache window (60 s) plus
    // that rotation, never lost.
    const known: Array<{ index: number; candidate: (typeof candidates)[number]; invite: any }> = [];
    const toAsk: Array<{ index: number; candidate: (typeof candidates)[number]; at: number }> = [];
    candidates.forEach((candidate, index) => {
      const cached = this.inviteCache.get(candidate.subscriptionId);
      if (cached?.fresh) known.push({ index, candidate, invite: cached.invite });
      else toAsk.push({ index, candidate, at: cached?.at ?? 0 });
    });
    toAsk.sort((a, b) => a.at - b.at || a.index - b.index);

    let asked = 0;
    let budgetSpent = false;
    for (const item of toAsk) {
      if (asked >= MAX_ACTIVATION_CANDIDATES) break;
      if (!this.budget.tryTake()) {
        budgetSpent = true;
        break;
      }
      asked++;
      let invite: OwnerInviteInfo | null;
      try {
        invite = await parent.getOwnerInvite(item.candidate.subscriptionId);
      } catch (e) {
        if (e instanceof ParentRequestError) {
          // 401/403 mean OUR service token is wrong: an outage, not "no invite".
          if (e.status === 401 || e.status === 403) throw this.translateParentFailure(e);
          // 404 = no invite issued. Any other 4xx concerns this one subscription only, so it
          // must not lock every other restaurant out of activating. Both are remembered as
          // "no invite" for the cache window, which also bounds what a refusing subscription
          // can cost. (Outages are not 4xx and are never cached: unknown is not "none".)
          if (e.status !== 404) {
            this.logger.warn(
              `Aktivacija vlasnika: roditelj je odbio pregled pozivnice za pretplatu ${item.candidate.subscriptionId} (${e.code})`
            );
          }
          this.inviteCache.set(item.candidate.subscriptionId, null);
          known.push({ index: item.index, candidate: item.candidate, invite: null });
          continue;
        }
        throw this.translateParentFailure(e);
      }
      this.inviteCache.set(item.candidate.subscriptionId, invite);
      known.push({ index: item.index, candidate: item.candidate, invite });
    }
    known.sort((a, b) => a.index - b.index); // back to newest first for the match order

    const now = this.now();
    const matches: Array<{ tenantId: string; subscriptionId: string }> = [];
    for (const { candidate, invite } of known) {
      if (!invite) continue;
      if (invite.usedAt) continue;
      if (Date.parse(invite.expiresAt) <= now) continue;
      if (invite.email.trim().toLowerCase() !== wanted) continue;
      if (!(await this.canCreateOwner(candidate.tenantId, wanted))) {
        this.logger.warn(
          `Aktivacija vlasnika: restoran ${candidate.tenantId} se ne može aktivirati (nema ulogu vlasnika ili je e-pošta već zaposlena); pozivnica nije iskorišćena`
        );
        continue;
      }
      matches.push(candidate);
    }
    // Out of budget with nothing found is NOT "no invite": we stopped asking. Say so (429)
    // rather than let the caller conclude their code is wrong and burn attempts elsewhere.
    if (budgetSpent && matches.length === 0) {
      this.logger.warn('Aktivacija vlasnika: ukupni limit poziva ka roditelju je potrošen');
      throw new HttpException(
        {
          code: 'activation_busy',
          message: 'Aktivacija je trenutno preopterećena. Pokušajte ponovo za nekoliko minuta.',
        },
        HttpStatus.TOO_MANY_REQUESTS
      );
    }
    return matches;
  }

  /**
   * Checked BEFORE the claim, because the claim is irreversible: the tenant must have its
   * system Owner role and no employee may already hold this e-mail (compared case-insensitively;
   * the unique index is case-sensitive). Otherwise the owner insert would fail after the invite
   * was already consumed.
   */
  private async canCreateOwner(tenantId: string, emailLower: string): Promise<boolean> {
    const [role] = await this.db
      .select({ id: schema.roles.id })
      .from(schema.roles)
      .where(
        and(
          eq(schema.roles.tenantId, tenantId),
          eq(schema.roles.isSystem, true),
          sql`lower(${schema.roles.name}) = 'owner'`
        )
      )
      .limit(1);
    if (!role) return false;
    const [clash] = await this.db
      .select({ id: schema.employees.id })
      .from(schema.employees)
      .where(
        and(
          eq(schema.employees.tenantId, tenantId),
          sql`lower(${schema.employees.email}) = ${emailLower}`
        )
      )
      .limit(1);
    return !clash;
  }

  /**
   * The invite is already consumed here, so a transient DB error must not strand it: retry a
   * few times with short backoff. A unique-index conflict is not transient (an employee with
   * this e-mail now exists) and is answered as such. If it still fails, log loudly and tell the
   * user to contact support instead of calling the invite merely invalid.
   */
  private async createOwnerAfterClaim(
    target: { tenantId: string; subscriptionId: string },
    emailLower: string,
    passwordHash: string
  ): Promise<ActivatedOwner> {
    for (let attempt = 0; ; attempt++) {
      try {
        return await this.createOwner(target.tenantId, emailLower, passwordHash);
      } catch (e) {
        if (e instanceof ConflictException) throw e;
        if (attempt < this.retryDelaysMs.length) {
          await new Promise((r) => setTimeout(r, this.retryDelaysMs[attempt]));
          continue;
        }
        this.logger.error(
          `Aktivacija vlasnika: pozivnica iskorišćena, vlasnik nije napravljen (restoran ${target.tenantId}, pretplata ${target.subscriptionId}): ${(e as Error)?.message ?? 'greška'}`
        );
        throw new ServiceUnavailableException({
          code: 'owner_not_created',
          message:
            'Pozivnica je iskorišćena, ali nalog nije napravljen zbog greške. Obratite se podršci i nemojte ponovo unositi kod.',
        });
      }
    }
  }

  private translateClaimError(e: unknown): Error {
    if (e instanceof ParentRequestError) {
      const code = e.status === 404 ? 'invite_invalid' : e.code;
      if (code === 'invite_invalid') return new BadRequestException(body(code));
      if (MESSAGES[code] && code !== 'password_too_weak') {
        return new ConflictException(body(code));
      }
    }
    return this.translateParentFailure(e);
  }

  /** Anything we cannot interpret is "the parent could not answer": honest 503, never success. */
  private translateParentFailure(e: unknown): Error {
    if (e instanceof ParentUnavailableError || e instanceof ParentRequestError) {
      this.logger.warn(`Aktivacija vlasnika: roditelj nije dao upotrebljiv odgovor (${e.name})`);
    } else {
      this.logger.error('Aktivacija vlasnika: neočekivana greška pri pozivu roditelja');
    }
    return new ServiceUnavailableException({
      code: 'parent_unavailable',
      message: UNAVAILABLE_MESSAGE,
    });
  }

  /**
   * Employee + owner role in one transaction, after the parent already consumed the invite.
   * The unique (tenant, e-mail) index is the guard against a retry creating a second owner:
   * the INSERT either returns a row or this call did not win.
   */
  private async createOwner(
    tenantId: string,
    email: string,
    passwordHash: string
  ): Promise<ActivatedOwner> {
    return this.db.transaction(async (tx: any) => {
      const [role] = await tx
        .select({ id: schema.roles.id })
        .from(schema.roles)
        .where(
          and(
            eq(schema.roles.tenantId, tenantId),
            eq(schema.roles.isSystem, true),
            sql`lower(${schema.roles.name}) = 'owner'`
          )
        )
        .limit(1);
      // Throwing rolls the employee back; seeing this means provisioning (Task 7) was incomplete.
      if (!role) throw new Error(`Restoran ${tenantId} nema ulogu vlasnika`);

      const [employee] = await tx
        .insert(schema.employees)
        .values({
          id: randomUUID(),
          tenantId,
          email,
          firstName: 'Vlasnik',
          passwordHash,
          isActive: true,
          hiredAt: new Date(),
        })
        .onConflictDoNothing({ target: [schema.employees.tenantId, schema.employees.email] })
        .returning();
      if (!employee) {
        throw new ConflictException(body('invite_used'));
      }
      await tx.insert(schema.employeeRoles).values({ employeeId: employee.id, roleId: role.id });
      this.logger.log(`Vlasnik restorana ${tenantId} je aktivirao nalog`);
      return {
        id: employee.id,
        tenantId,
        email: employee.email,
        firstName: employee.firstName,
        lastName: employee.lastName,
      };
    });
  }
}
