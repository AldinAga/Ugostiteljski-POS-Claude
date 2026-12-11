import { HttpException } from '@nestjs/common';
import type { Response } from 'express';
import type { GatewayTerminalPrincipal } from '../../common/auth/gateway-terminal.guard';
import type * as schema from '../../database/schema';
import type { EmployeeService } from './employee.service';
import { PinAttemptLimiter, newTerminalBudgetKey, pinLimiterKey } from './pin-attempt-limiter';

/**
 * The employee a PIN belongs to on this terminal, or null. Shared by PIN login, the kitchen
 * screen's manager PIN and the storno approval, so all of them spend ONE failure budget per
 * terminal (the limiter is keyed by the authenticated terminal, never by the route).
 *
 * The tenant and the location come from the terminal's stored rows, never from the body. The
 * attempt is claimed (counted) BEFORE the lookup; a locked terminal is answered 429 without any
 * lookup. On a match the caller decides whether the attempt counts as a success (`succeeded()`):
 * login does at once, the manager and approval checks only once the permission is confirmed too.
 */
export async function matchTerminalPin(
  deps: { pinLimiter: PinAttemptLimiter; employeeService: Pick<EmployeeService, 'findByPin'> },
  terminal: GatewayTerminalPrincipal,
  pin: string,
  response: Response | undefined
): Promise<{ employee: schema.Employee; succeeded: () => void } | null> {
  const key = pinLimiterKey(terminal);
  // A terminal created in the last 24 h also spends from its gateway's shared new-terminal
  // budget, so a burst of fresh terminals cannot multiply the per-terminal limit.
  const claim = deps.pinLimiter.claim(
    key,
    deps.pinLimiter.isNewTerminal(terminal.terminalCreatedAt)
      ? newTerminalBudgetKey(terminal.gatewayId)
      : undefined
  );
  if (!claim.allowed) {
    response?.setHeader('Retry-After', String(Math.ceil(claim.retryAfterMs / 1000)));
    const minutes = Math.max(1, Math.ceil(claim.retryAfterMs / 60_000));
    throw new HttpException(
      {
        code: 'PIN_LOCKED',
        message: `Previše pogrešnih PIN-ova. Pokušajte ponovo za ${minutes} min.`,
      },
      429
    );
  }
  const employee = await deps.employeeService.findByPin(terminal.tenantId, pin);
  // A row without a lookup digest was not found BY this PIN; never accept it.
  if (!employee || !employee.pinLookup) return null;
  // An employee bound to a location works only there.
  if (employee.locationId && employee.locationId !== terminal.locationId) return null;
  return { employee, succeeded: claim.succeeded };
}
