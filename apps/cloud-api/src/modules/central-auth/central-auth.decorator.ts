import { createParamDecorator, ExecutionContext } from '@nestjs/common';

/**
 * Extracts the authenticated central admin's id, set by CentralAuthGuard on
 * request.centralAdminId. Use inside controllers guarded by @UseGuards(CentralAuthGuard).
 */
export const CentralAdminId = createParamDecorator(
  (_data: unknown, ctx: ExecutionContext): string => {
    const request = ctx.switchToHttp().getRequest();
    return request.centralAdminId;
  }
);
