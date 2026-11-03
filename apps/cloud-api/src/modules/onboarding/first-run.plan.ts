import { HttpException } from '@nestjs/common';
import type { FirstRunPlan, StepDefinition, StepResult } from '@platform/onboarding/steps';
import type {
  CreateLocationInput,
  CreateStationsInput,
  FirstRunStepsService,
} from './first-run-steps.service';
import type { OnboardingService, OnboardingStepKey } from './onboarding.service';

/**
 * What a POS first-run step needs. Deliberately thin: the steps keep living in
 * FirstRunStepsService (each claims its onboarding_steps row in the same transaction as its effect),
 * and this plan only describes them in @platform/onboarding's step contract. The HTTP API does not
 * go through the plan, so describing a step here changes nothing a caller sees.
 */
export interface PosStepCtx {
  /** The authenticated tenant; never a client value. */
  tenantId: string;
  /** The authenticated caller, whose own PIN the owner_pin step sets; never a client value. */
  employeeId: string;
  steps: FirstRunStepsService;
  onboarding: OnboardingService;
}

/** The wizard's own copy for this step (admin-web prvo-pokretanje), not a new string. */
const CONNECT_PENDING = 'Povežite kasu i kuhinju sa lokalom. Vodič vas vodi korak po korak.';

/** done is read from onboarding_steps, the same rows the wizard shows, never from a separate flag. */
async function statusOf(ctx: PosStepCtx, key: OnboardingStepKey) {
  const progress = await ctx.onboarding.getProgress(ctx.tenantId);
  return progress.steps.find((s) => s.key === key)?.status ?? 'pending';
}

/**
 * The services answer bad input with an HttpException carrying an honest Serbian message. In the
 * step contract that is a refusal, which must be returned, not thrown. Anything else (a database
 * failure) is not an answer about the input and still throws.
 */
async function asStep(effect: () => Promise<string | null>): Promise<StepResult> {
  try {
    return { status: 'done', resultRef: await effect() };
  } catch (err) {
    if (err instanceof HttpException) {
      const body = err.getResponse();
      const message =
        typeof body === 'object' && body !== null && typeof (body as any).message === 'string'
          ? (body as any).message
          : err.message;
      return { status: 'refused', message };
    }
    throw err;
  }
}

function step(
  key: OnboardingStepKey,
  title: string,
  skippable: boolean,
  run: StepDefinition<PosStepCtx>['run']
): StepDefinition<PosStepCtx> {
  return {
    key,
    title,
    skippable,
    isDone: async (ctx) => (await statusOf(ctx, key)) === 'done',
    // Only consulted for a skippable step (the contract ignores it otherwise).
    isSkipped: async (ctx) => (await statusOf(ctx, key)) === 'skipped',
    run,
  };
}

/**
 * The six first-run steps in ONBOARDING_STEP_KEYS order. "Lokal" is the one step that cannot be
 * skipped (OnboardingService.skip refuses it): everything else hangs off the location.
 */
export const posFirstRunPlan: FirstRunPlan<PosStepCtx> = [
  step('location', 'Lokal', false, (ctx, input) =>
    asStep(
      async () =>
        (await ctx.steps.createLocation(ctx.tenantId, input as CreateLocationInput)).locationId
    )
  ),
  step('stations', 'Stanice', true, (ctx, input) =>
    asStep(async () => {
      await ctx.steps.createStations(ctx.tenantId, input as CreateStationsInput);
      return null;
    })
  ),
  step('owner_pin', 'Vaš PIN za kasu', true, (ctx, input) =>
    asStep(async () => {
      await ctx.steps.setOwnerPin(ctx.tenantId, ctx.employeeId, (input as { pin: string })?.pin);
      return null;
    })
  ),
  step('menu', 'Meni', true, (ctx, input) =>
    asStep(async () => {
      const mode = (input as { mode: 'empty' | 'sample' })?.mode;
      await ctx.steps.loadMenu(ctx.tenantId, mode);
      return mode;
    })
  ),
  step('tables', 'Stolovi', true, (ctx, input) =>
    asStep(
      async () =>
        (await ctx.steps.createTables(ctx.tenantId, (input as { count?: number })?.count)).areaId
    )
  ),
  step('connect', 'Povezivanje', true, (ctx) =>
    asStep(async () => {
      // Nothing the wizard does completes this step. A gateway heartbeat claims it, and only on
      // evidence: an approved terminal of that gateway heard from after its approval
      // (DeviceService). So run reports done only when that claim exists, and never fakes it;
      // otherwise it refuses with the wizard's own pointer to the connection guide.
      if ((await statusOf(ctx, 'connect')) === 'done') return null;
      throw new HttpException(CONNECT_PENDING, 409);
    })
  ),
];
