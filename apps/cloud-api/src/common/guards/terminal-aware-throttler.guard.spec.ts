import { Reflector } from '@nestjs/core';
import { TerminalAwareThrottlerGuard } from './terminal-aware-throttler.guard';

function guard(): { getTracker(req: Record<string, any>): Promise<string> } {
  const g = new TerminalAwareThrottlerGuard(
    { throttlers: [{ name: 'default', ttl: 60_000, limit: 100 }] } as any,
    {} as any,
    new Reflector()
  );
  return g as any;
}

describe('TerminalAwareThrottlerGuard.getTracker', () => {
  it('keys an authenticated terminal on the terminal, not on the gateway address', async () => {
    const t = guard();
    const one = await t.getTracker({ ip: '192.168.1.5', gatewayTerminal: { terminalId: 'T1' } });
    const two = await t.getTracker({ ip: '192.168.1.5', gatewayTerminal: { terminalId: 'T2' } });
    expect(one).toBe('terminal:T1');
    expect(two).toBe('terminal:T2');
  });

  it('keys everything else on the address, as before', async () => {
    const t = guard();
    expect(await t.getTracker({ ip: '203.0.113.7' })).toBe('203.0.113.7');
  });

  it('never keys on a header: only the authenticated principal counts', async () => {
    const t = guard();
    const tracker = await t.getTracker({
      ip: '203.0.113.7',
      headers: { 'x-terminal-id': 'forged' },
    });
    expect(tracker).toBe('203.0.113.7');
  });
});
