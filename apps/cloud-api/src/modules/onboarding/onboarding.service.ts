import { BadRequestException, Inject, Injectable } from '@nestjs/common';
import { and, eq, sql } from 'drizzle-orm';
import { onboardingSteps } from '../../database/schema';
import {
  isOnboardingStepKey,
  ONBOARDING_STEP_KEYS,
  OnboardingProgress,
  OnboardingStepKey,
} from './onboarding.dto';

export { ONBOARDING_STEP_KEYS };
export type { OnboardingProgress, OnboardingStepKey };

@Injectable()
export class OnboardingService {
  constructor(@Inject('DRIZZLE_DB') private readonly db: any) {}

  /**
   * Claim a step: the INSERT itself is the guard, so of any number of concurrent or repeated
   * callers exactly one gets a row back and may perform the step's side effect. A read-then-write
   * status check here would be a TOCTOU bug.
   *
   * One exception is deliberate: a 'skipped' row is upgraded to 'done' (a skipped card stays
   * reachable from the wizard), and only that transition. The WHERE on the conflict branch keeps
   * done->done, done->skipped, skipped->skipped from winning, so none of them repeats a side
   * effect or erases a finished step.
   *
   * Must run inside the caller's transaction (`tx`) so a step whose side effect later fails rolls
   * the claim back with it instead of leaving a step marked done that never happened.
   */
  async claimStep(
    tx: any,
    tenantId: string,
    key: OnboardingStepKey,
    status: 'done' | 'skipped',
    resultRef: string | null
  ): Promise<boolean> {
    const rows = await tx
      .insert(onboardingSteps)
      .values({ tenantId, stepKey: key, status, resultRef })
      .onConflictDoUpdate({
        target: [onboardingSteps.tenantId, onboardingSteps.stepKey],
        set: { status, resultRef, completedAt: sql`now()` },
        setWhere: sql`${onboardingSteps.status} = 'skipped' AND excluded.status = 'done'`,
      })
      .returning({ stepKey: onboardingSteps.stepKey });
    return rows.length === 1;
  }

  /**
   * Record what a won claim created. Fails loudly when there is no claimed row to update, so a
   * step can never report a reference for something nobody claimed.
   */
  async setResultRef(
    tx: any,
    tenantId: string,
    key: OnboardingStepKey,
    resultRef: string | null
  ): Promise<void> {
    const rows = await tx
      .update(onboardingSteps)
      .set({ resultRef })
      .where(and(eq(onboardingSteps.tenantId, tenantId), eq(onboardingSteps.stepKey, key)))
      .returning({ stepKey: onboardingSteps.stepKey });
    if (rows.length !== 1) {
      throw new Error(`Onboarding step "${key}" is not claimed for this tenant`);
    }
  }

  /** `exec` lets a step read its own progress through the transaction that holds the claim. */
  async getProgress(tenantId: string, exec: any = this.db): Promise<OnboardingProgress> {
    const rows: Array<{
      stepKey: string;
      status: string;
      resultRef: string | null;
      completedAt: Date;
    }> = await exec.select().from(onboardingSteps).where(eq(onboardingSteps.tenantId, tenantId));
    const byKey = new Map(rows.map((r) => [r.stepKey, r]));

    const steps = ONBOARDING_STEP_KEYS.map((key) => {
      const row = byKey.get(key);
      return row
        ? {
            key,
            status: row.status as 'done' | 'skipped',
            completedAt: row.completedAt.toISOString(),
          }
        : { key, status: 'pending' as const, completedAt: null };
    });

    return {
      steps,
      locationId: byKey.get('location')?.resultRef ?? null,
      complete: steps.every((s) => s.status !== 'pending'),
    };
  }

  /** Skip a step. The location is the one step that cannot be skipped: everything else hangs off it. */
  async skip(tenantId: string, key: string): Promise<OnboardingProgress> {
    if (!isOnboardingStepKey(key)) {
      throw new BadRequestException('Nepoznat korak.');
    }
    if (key === 'location') {
      throw new BadRequestException('Lokal se ne može preskočiti.');
    }
    // The result is intentionally not an error when the step was already settled: skipping twice,
    // or skipping a step that is done, leaves it as it was.
    await this.db.transaction((tx: any) => this.claimStep(tx, tenantId, key, 'skipped', null));
    return this.getProgress(tenantId);
  }
}
