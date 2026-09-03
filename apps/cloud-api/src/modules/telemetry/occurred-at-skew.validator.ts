/**
 * Custom class-validator constraint for `CrashReportDto.occurredAt`.
 *
 * PLAN.md B2: "`occurredAt`: strict ISO, and bounded skew in both
 * directions. Expect legitimately old values (queued reports arrive when the
 * uplink returns) but reject absurd ones."
 *
 * The client queues up to 20 reports offline (docs/crash-reporting.md) and
 * flushes on reconnect, sometimes hours or days later on a café's uplink —
 * so the past bound is generous (400 days: comfortably beyond any realistic
 * offline stretch, while still catching a garbage/1970 timestamp). The
 * future bound is tight (5 minutes): `occurredAt` is the CLIENT's clock
 * (untrusted — see the DTO/schema comments), so some skew is expected, but
 * anything meaningfully in the future is a clock that is wrong or a forged
 * payload, not a legitimate queued report.
 */
import { registerDecorator, ValidationArguments, ValidationOptions } from 'class-validator';

export const MAX_OCCURRED_AT_PAST_DAYS = 400;
export const MAX_OCCURRED_AT_FUTURE_MS = 5 * 60_000;

export function isWithinOccurredAtSkew(value: unknown, now: number = Date.now()): boolean {
  if (typeof value !== 'string') return false;
  const t = Date.parse(value);
  if (Number.isNaN(t)) return false;
  const earliest = now - MAX_OCCURRED_AT_PAST_DAYS * 24 * 60 * 60_000;
  const latest = now + MAX_OCCURRED_AT_FUTURE_MS;
  return t >= earliest && t <= latest;
}

export function IsWithinOccurredAtSkew(validationOptions?: ValidationOptions) {
  return function (object: object, propertyName: string): void {
    registerDecorator({
      name: 'isWithinOccurredAtSkew',
      target: object.constructor,
      propertyName,
      options: validationOptions,
      validator: {
        validate(value: unknown): boolean {
          return isWithinOccurredAtSkew(value);
        },
        defaultMessage(args: ValidationArguments): string {
          return (
            `${args.property} must be within ${MAX_OCCURRED_AT_PAST_DAYS} days in the past ` +
            `and ${MAX_OCCURRED_AT_FUTURE_MS / 60_000} minutes in the future`
          );
        },
      },
    });
  };
}
