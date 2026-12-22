import { describe, expect, it, vi, afterEach } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import { SessionErrorView } from '../SessionErrorScreen';
import {
  SessionBootstrapError,
  bootstrapSession,
  clearSessionMemory,
  sessionBootstrapMessage,
} from '@/utils/sessionAuth';

describe('session bootstrap failure screen', () => {
  it('renders a Serbian title, the message, and retry + logout actions', () => {
    const html = renderToStaticMarkup(
      <SessionErrorView message="Poruka za vlasnika" onRetry={() => {}} onLogout={() => {}} />
    );
    expect(html).toContain('role="alert"');
    expect(html).toContain('Sesiju nije moguće učitati');
    expect(html).toContain('Poruka za vlasnika');
    expect(html).toContain('Pokušaj ponovo');
    expect(html).toContain('Odjavi se');
    expect(html.match(/<button/g)).toHaveLength(2);
    // 48px touch targets.
    expect(html.match(/min-h-12/g)).toHaveLength(2);
    expect(html).not.toMatch(/Session bootstrap failed/);
  });

  it('disables both actions while a retry/logout is in flight', () => {
    const html = renderToStaticMarkup(
      <SessionErrorView message="x" busy onRetry={() => {}} onLogout={() => {}} />
    );
    expect(html.match(/disabled=""/g)).toHaveLength(2);
    expect(html).toContain('Proveravam');
  });
});

describe('sessionBootstrapMessage', () => {
  it('explains 403 (missing module/access) in Serbian', () => {
    expect(sessionBootstrapMessage(403)).toMatch(/nema pristup/);
  });
  it('explains 402, 5xx and other statuses distinctly', () => {
    expect(sessionBootstrapMessage(402)).toBe('Licenca je blokirana. Obratite se podršci.');
    expect(sessionBootstrapMessage(503)).toMatch(/Server/);
    expect(sessionBootstrapMessage(418)).toMatch(/418/);
  });
});

describe('bootstrapSession on a non-401 failure', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    clearSessionMemory();
  });

  it('rejects with a SessionBootstrapError carrying the status and the Serbian message', async () => {
    clearSessionMemory();
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response('{}', { status: 403 })));
    const error = await bootstrapSession().catch((e) => e);
    expect(error).toBeInstanceOf(SessionBootstrapError);
    expect(error.status).toBe(403);
    expect(error.message).toBe(sessionBootstrapMessage(403));
  });
});
