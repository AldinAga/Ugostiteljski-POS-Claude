import { UnauthorizedException } from '@nestjs/common';

export function tenantOf(request: { tenantId?: string }): string {
  const tenantId = request?.tenantId;
  if (!tenantId) {
    throw new UnauthorizedException('Nedostaje tenant u zahtevu.');
  }
  return tenantId;
}
