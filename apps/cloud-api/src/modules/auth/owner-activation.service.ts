import {
  BadRequestException,
  ConflictException,
  Inject,
  Injectable,
  Logger,
  ServiceUnavailableException,
  UnprocessableEntityException,
} from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import { and, desc, eq, sql } from 'drizzle-orm';
import * as schema from '../../database/schema';
import { PasswordHasherService } from '../../common/security/password-hasher.service';
import { ParentLinkClient } from '../parent-link/parent-link.client';
import { ParentRequestError, ParentUnavailableError } from '../parent-link/parent-link.errors';

export const MIN_OWNER_PASSWORD_LENGTH = 12;

/**
 * How many not-yet-activated restaurants one activation attempt looks through. New restaurants
 * wait for their owner for at most the 72 h life of an invite and activation is a one-off per
 * restaurant, so the set is a handful in practice; the cap only keeps a pathological backlog
 * from turning a throttled public endpoint into dozens of calls to the parent.
 */
export const MAX_ACTIVATION_CANDIDATES = 50;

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
    @Inject(ParentLinkClient) private readonly parent: ParentLinkClient | null
  ) {}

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

    const target = await this.findTargetByInviteEmail(parent, input.email);
    if (!target) throw new BadRequestException(body('invite_invalid'));

    // Hashing is slow; do it before the claim so a failure here cannot strand a consumed invite.
    const passwordHash = await this.passwordHasher.hash(input.password);

    try {
      // Code and e-mail exactly as typed: normalisation and the comparison are the parent's.
      await parent.claimOwnerInvite(target.subscriptionId, {
        code: input.code,
        email: input.email,
      });
    } catch (e) {
      throw this.translateClaimError(e);
    }

    return this.createOwner(target.tenantId, input.email.trim(), passwordHash);
  }

  /**
   * Restaurants that have no owner yet, newest first, whose invite at the parent is for this
   * e-mail and is still usable. The first such restaurant wins. Wrong e-mail and "no pending
   * invite" are deliberately the same outcome (null) so the caller cannot tell them apart.
   */
  private async findTargetByInviteEmail(
    parent: ParentLinkClient,
    email: string
  ): Promise<{ tenantId: string; subscriptionId: string } | null> {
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
      .limit(MAX_ACTIVATION_CANDIDATES);

    const now = Date.now();
    for (const candidate of candidates) {
      let invite;
      try {
        invite = await parent.getOwnerInvite(candidate.subscriptionId);
      } catch (e) {
        if (e instanceof ParentRequestError && e.status === 404) continue; // no invite issued
        throw this.translateParentFailure(e);
      }
      if (invite.usedAt) continue;
      if (Date.parse(invite.expiresAt) <= now) continue;
      if (invite.email.trim().toLowerCase() === wanted) return candidate;
    }
    return null;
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
