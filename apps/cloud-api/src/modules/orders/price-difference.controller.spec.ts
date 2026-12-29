import { REJECT_API_KEY_KEY } from '../../common/guards/jwt-auth.decorator';
import { PriceDifferenceController } from './price-difference.controller';

describe('PriceDifferenceController', () => {
  it('the write-off is closed to an automation key (removing @RejectApiKey fails this)', () => {
    expect(
      Reflect.getMetadata(REJECT_API_KEY_KEY, PriceDifferenceController.prototype.writeOff)
    ).toBe(true);
  });

  it('takes tenant and employee from the request, never from the body', async () => {
    const service = { writeOff: jest.fn().mockResolvedValue({ id: 'd' }) };
    const c = new PriceDifferenceController(service as any);
    await c.writeOff(
      '11111111-1111-1111-1111-111111111111',
      { pin: '4711', note: 'razlog' } as any,
      {
        tenantId: 't-1',
        employeeId: 'boss',
      }
    );
    expect(service.writeOff).toHaveBeenCalledWith(
      '11111111-1111-1111-1111-111111111111',
      't-1',
      'boss',
      '4711',
      'razlog'
    );
  });
});
