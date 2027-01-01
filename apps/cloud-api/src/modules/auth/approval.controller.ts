import {
  Body,
  Controller,
  ForbiddenException,
  Header,
  HttpCode,
  HttpStatus,
  Post,
  Req,
  Res,
  UnauthorizedException,
} from '@nestjs/common';
import { AllowStornoLicence } from '../../common/guards/storno-licence.decorator';
import { RejectApiKey } from '../../common/guards/jwt-auth.decorator';
import { ApiOperation, ApiResponse, ApiTags } from '@nestjs/swagger';
import { Throttle } from '@nestjs/throttler';
import type { Request, Response } from 'express';
import { RequireModule } from '../../common/guards/module.decorator';
import { RequirePermission } from '../../common/guards/permissions.decorator';
import type { GatewayTerminalPrincipal } from '../../common/auth/gateway-terminal.guard';
import { AuditService } from '../audit/audit.service';
import { ApprovalAssertionDto } from './auth.dto';
import { EmployeeAssertionService } from './employee-assertion.service';
import { EmployeeService } from './employee.service';
import { PinAttemptLimiter } from './pin-attempt-limiter';
import { RbacService } from './rbac.service';
import { matchTerminalPin } from './terminal-pin';

/** Held by default by everyone with settings.manage (migration 0054); owner and admin bypass RBAC. */
export const REFUND_APPROVE_PERMISSION = 'pos.payments.refund.approve';

/** An id no employee has, so a PIN miss runs the same permission query as a hit. */
const NO_EMPLOYEE_ID = '00000000-0000-0000-0000-000000000000';

/** One answer for a wrong PIN, a PIN of someone who may not approve, and another location's PIN. */
const REFUSED = {
  code: 'APPROVAL_REFUSED',
  message: 'PIN nije prihvaćen ili ta osoba ne može da odobri storno.',
};

@ApiTags('auth')
@Controller('auth')
@RequireModule('identity')
export class ApprovalController {
  constructor(
    private readonly employeeService: EmployeeService,
    private readonly rbac: RbacService,
    private readonly assertions: EmployeeAssertionService,
    private readonly audit: AuditService,
    private readonly pinLimiter: PinAttemptLimiter
  ) {}

  /**
   * Verify-only check of a supervisor's PIN for one storno. It opens NO session (the cashier stays
   * logged in) and hands back a signed token the gateway verifies offline; the PIN never leaves
   * this request. The caller is the logged-in cashier (JWT) on a paired POS till, and must hold
   * pos.payments.refund themselves. A supervisor may approve their own storno (owner decision).
   *
   * Only a PIN that matches AND holds the approve permission is a success for the limiter, so
   * this cannot be used to list which PINs belong to supervisors.
   */
  @RejectApiKey() // a manager approval must come from a person, never from automation
  @AllowStornoLicence() // owner 2026-12-28: expired/suspended may still storno an issued receipt
  @Post('approval-assertion')
  @RequirePermission('pos.payments.refund')
  @HttpCode(HttpStatus.OK)
  @Header('Cache-Control', 'no-store')
  @Throttle({ default: { limit: 5, ttl: 60_000 } })
  @ApiOperation({ summary: "Check a supervisor's PIN and sign a one-storno approval (no session)" })
  @ApiResponse({ status: 200, description: '{ approval, expiresAt }' })
  @ApiResponse({ status: 403, description: 'APPROVAL_REFUSED' })
  @ApiResponse({ status: 429, description: 'PIN_LOCKED: too many wrong PINs on this terminal' })
  async issue(
    @Body() body: ApprovalAssertionDto,
    @Req() request: Request & Record<string, any>,
    @Res({ passthrough: true }) response?: Response
  ) {
    const terminal: GatewayTerminalPrincipal | undefined = request.gatewayTerminal;
    if (!terminal) throw new UnauthorizedException('Odobrenje zahteva uparenu kasu.');
    if (terminal.terminalType !== 'pos') {
      throw new ForbiddenException('Odobrenje storna se traži samo sa kase.');
    }

    const matched = await matchTerminalPin(
      { pinLimiter: this.pinLimiter, employeeService: this.employeeService },
      terminal,
      body.pin,
      response
    );
    // Runs on a hit AND a miss, so a PIN that exists costs the same as one that does not.
    const mayApprove = await this.rbac.canAccess(
      terminal.tenantId,
      matched?.employee.id ?? NO_EMPLOYEE_ID,
      REFUND_APPROVE_PERMISSION
    );
    if (!matched || !mayApprove) {
      if (matched) {
        await this.audit.log({
          tenantId: terminal.tenantId,
          actorType: 'employee',
          actorId: matched.employee.id,
          action: 'fiscal.refund.approval.refused',
          resourceType: 'fiscal_document',
          resourceId: body.documentId,
          locationId: terminal.locationId,
          metadata: { reason: 'not_authorized', requesterId: request.employeeId },
          requestId: request.requestId,
          correlationId: request.correlationId,
          ipAddress: request.ip,
          userAgent: request.headers?.['user-agent'],
        });
      }
      // A wrong PIN and a PIN without the permission stay counted as failures: no succeeded().
      throw new ForbiddenException(REFUSED);
    }

    const issued = await this.assertions.issueApproval({
      tenantId: terminal.tenantId,
      approverId: matched.employee.id,
      requesterId: request.employeeId,
      documentId: body.documentId,
    });
    matched.succeeded();
    await this.audit.log({
      tenantId: terminal.tenantId,
      actorType: 'employee',
      actorId: matched.employee.id,
      action: 'fiscal.refund.approval.issued',
      resourceType: 'fiscal_document',
      resourceId: body.documentId,
      locationId: terminal.locationId,
      // Never the PIN or the token.
      metadata: { requesterId: request.employeeId, terminalId: terminal.terminalId },
      requestId: request.requestId,
      correlationId: request.correlationId,
      ipAddress: request.ip,
      userAgent: request.headers?.['user-agent'],
    });
    return issued;
  }
}
