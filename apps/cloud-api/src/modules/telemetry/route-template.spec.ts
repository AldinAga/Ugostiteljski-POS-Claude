import { capRoute, templateRoute } from './route-template';

describe('templateRoute', () => {
  it('templates a raw route with a query string and a UUID path segment', () => {
    const raw = '/tenants/9f1c1e2a-1111-4111-8111-abcdef012345/orders/4821?table=12&waiter=Ana';
    expect(templateRoute(raw)).toBe('/tenants/:id/orders/:id');
  });

  it('drops the fragment as well as the query string', () => {
    expect(templateRoute('/orders/4821?x=1#section')).toBe('/orders/:id');
  });

  it('templates a purely numeric segment', () => {
    expect(templateRoute('/orders/4821')).toBe('/orders/:id');
  });

  it('templates a long opaque token segment', () => {
    expect(templateRoute('/uploads/abcDEF012345678901234567')).toBe('/uploads/:id');
  });

  it('leaves ordinary path segments untouched', () => {
    expect(templateRoute('/orders/:id/items')).toBe('/orders/:id/items');
  });

  it('strips scheme and host for an http(s) URL', () => {
    expect(templateRoute('https://pos.example.rs/orders/4821')).toBe('/orders/:id');
  });

  it('treats a custom-scheme deep link authority as the first path segment, not a host', () => {
    // owner-mobile deep links: ugostiteljski://reports/<id> — the segment
    // after `://` must NOT be eaten as if it were an http(s) authority.
    expect(templateRoute('ugostiteljski://reports/4821')).toBe('/reports/:id');
  });

  it('returns "/" for an empty path', () => {
    expect(templateRoute('')).toBe('/');
    expect(templateRoute('?x=1')).toBe('/');
  });

  it('redacts a JWT-shaped substring inside the templated route', () => {
    const jwt =
      'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.dozjgNryP4J3jVmNHl0w5N_XgL0n3I9PlFUP0THsR8U';
    expect(templateRoute(`/debug/${jwt}`)).not.toContain(jwt);
  });

  it('does NOT trust an already-templated-looking client value blindly — it re-derives from the raw string', () => {
    // A client claiming its route is already templated but actually sending
    // ids must still be re-templated server-side (PLAN.md B2/R2).
    const raw = '/orders/99999999?token=eyJhbGciOiJIUzI1NiJ9.secretpayloadhere.sig';
    const result = templateRoute(raw);
    expect(result).toBe('/orders/:id');
    expect(result).not.toContain('token');
  });
});

describe('capRoute', () => {
  it('leaves a short route untouched', () => {
    expect(capRoute('/orders/:id')).toBe('/orders/:id');
  });

  it('truncates a route longer than the column width', () => {
    const long = '/' + 'a'.repeat(600);
    const capped = capRoute(long, 500);
    expect(capped.length).toBe(501); // 500 chars + the truncation marker
    expect(capped.endsWith('…')).toBe(true);
  });
});
