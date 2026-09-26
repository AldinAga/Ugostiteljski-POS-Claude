import { ForbiddenException } from '@nestjs/common';
import { GuestRequestsStaffController } from './guest-requests-staff.controller';

describe('GuestRequestsStaffController', () => {
  let service: any;
  let controller: GuestRequestsStaffController;

  beforeEach(() => {
    service = {
      listOpenForLocation: jest.fn().mockResolvedValue([]),
      acknowledge: jest.fn().mockResolvedValue({ id: 'r1' }),
    };
    controller = new GuestRequestsStaffController(service);
  });

  it('lists with the authenticated tenant and the queried location', async () => {
    await controller.list({ locationId: 'loc-1' } as any, { tenantId: 't1', employeeId: 'e1' });
    expect(service.listOpenForLocation).toHaveBeenCalledWith('t1', 'loc-1');
  });

  it('acknowledges as the authenticated employee', async () => {
    await controller.acknowledge('r1', { tenantId: 't1', employeeId: 'e1' });
    expect(service.acknowledge).toHaveBeenCalledWith('t1', 'r1', 'e1');
  });

  it('rejects a guest principal on both routes', async () => {
    const guest = { tenantId: 't1', employeeId: 'qr-guest', guestTableId: 'table-1' };
    await expect(controller.list({ locationId: 'loc-1' } as any, guest)).rejects.toBeInstanceOf(
      ForbiddenException
    );
    await expect(controller.acknowledge('r1', guest)).rejects.toBeInstanceOf(ForbiddenException);
    expect(service.listOpenForLocation).not.toHaveBeenCalled();
    expect(service.acknowledge).not.toHaveBeenCalled();
  });
});
