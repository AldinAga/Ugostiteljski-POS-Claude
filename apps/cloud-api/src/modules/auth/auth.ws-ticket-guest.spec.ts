import { ForbiddenException } from '@nestjs/common';
import { AuthController } from './auth.controller';

describe('POST /auth/ws-ticket for a QR guest', () => {
  it('refuses a guest principal and never issues a ticket', async () => {
    const tokens = { issueWsTicket: jest.fn() };
    const controller = Object.create(AuthController.prototype) as AuthController;
    (controller as any).authTokenService = tokens;
    await expect(
      controller.issueWsTicket({ employeeId: 'qr', tenantId: 't1', guestTableId: 'tb-4' })
    ).rejects.toBeInstanceOf(ForbiddenException);
    expect(tokens.issueWsTicket).not.toHaveBeenCalled();
  });
});
