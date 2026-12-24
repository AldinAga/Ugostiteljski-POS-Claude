import { AUDIT_SKIP_KEY } from '../audit/audit.decorator';
import { REJECT_API_KEY_KEY } from '../../common/guards/jwt-auth.decorator';
import { McpKeyController } from './mcp-key.controller';

describe('McpKeyController', () => {
  const key = 'mk_' + 'B'.repeat(43);
  const created = { id: 'k1', key, keyPrefix: 'BBBBBBBB', scope: 'write', expiresAt: new Date() };

  it('writes an audit row that never contains the secret key', async () => {
    const audit = { log: jest.fn(async (_entry: Record<string, unknown>) => undefined) };
    const keys = { create: jest.fn(async () => created) };
    const c = new McpKeyController(keys as any, audit as any);
    const out = await c.create({ name: 'n', scope: 'write' } as any, {
      tenantId: 't1',
      employeeId: 'e1',
    });
    expect(out.key).toBe(key);
    expect(keys.create).toHaveBeenCalledWith('t1', 'e1', { name: 'n', scope: 'write' });
    expect(audit.log).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(audit.log.mock.calls[0])).not.toContain(key);
    expect(audit.log.mock.calls[0][0]).toMatchObject({ tenantId: 't1', action: 'mcp_key.create' });
  });

  it('skips the global audit interceptor on create and rejects key callers on the controller', () => {
    expect(Reflect.getMetadata(AUDIT_SKIP_KEY, McpKeyController.prototype.create)).toBe(true);
    expect(Reflect.getMetadata(REJECT_API_KEY_KEY, McpKeyController)).toBe(true);
  });
});
