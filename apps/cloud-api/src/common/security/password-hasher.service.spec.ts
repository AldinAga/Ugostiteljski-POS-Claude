import { PasswordHasherService } from './password-hasher.service';

describe('PasswordHasherService', () => {
  let service: PasswordHasherService;

  beforeEach(() => {
    service = new PasswordHasherService();
  });

  it('produces a "salt:hash" formatted string', () => {
    const result = service.hash('correct horse battery staple');
    expect(result).toMatch(/^[a-f0-9]{32}:[a-f0-9]{128}$/);
  });

  it('verifies a correct plaintext against its own hash', () => {
    const stored = service.hash('my-pin-1234');
    expect(service.verify('my-pin-1234', stored)).toBe(true);
  });

  it('rejects an incorrect plaintext', () => {
    const stored = service.hash('my-pin-1234');
    expect(service.verify('wrong-pin', stored)).toBe(false);
  });

  it('produces different hashes for the same input on repeated calls (random salt)', () => {
    const a = service.hash('same-input');
    const b = service.hash('same-input');
    expect(a).not.toBe(b);
    expect(service.verify('same-input', a)).toBe(true);
    expect(service.verify('same-input', b)).toBe(true);
  });

  it('rejects a malformed stored hash without throwing', () => {
    expect(service.verify('anything', 'not-a-valid-hash')).toBe(false);
  });
});
