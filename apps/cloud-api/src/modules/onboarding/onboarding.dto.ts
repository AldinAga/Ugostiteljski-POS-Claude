export const ONBOARDING_STEP_KEYS = [
  'location',
  'stations',
  'owner_pin',
  'menu',
  'tables',
  'connect',
] as const;

export type OnboardingStepKey = (typeof ONBOARDING_STEP_KEYS)[number];

export type OnboardingStepStatus = 'pending' | 'done' | 'skipped';

export interface OnboardingStepView {
  key: OnboardingStepKey;
  status: OnboardingStepStatus;
  completedAt: string | null;
}

export interface OnboardingProgress {
  steps: OnboardingStepView[];
  /** The `result_ref` of the `location` step; null until the location exists. */
  locationId: string | null;
  /** True when every step is done or skipped. */
  complete: boolean;
}

export function isOnboardingStepKey(value: string): value is OnboardingStepKey {
  // includes() on a fixed tuple, not `in`: '__proto__' and 'constructor' must not pass.
  return (ONBOARDING_STEP_KEYS as readonly string[]).includes(value);
}
