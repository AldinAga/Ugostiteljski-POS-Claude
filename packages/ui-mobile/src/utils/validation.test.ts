import {
  required,
  email,
  phone,
  oib,
  minLength,
  maxLength,
  pattern,
  numeric,
  positive,
  min,
  max,
  url,
  strongPassword,
  compose,
  validateForm,
  hasErrors,
  getFirstError,
} from './validation';

describe('required', () => {
  it('fails for undefined, null, and empty string', () => {
    expect(required()(undefined as unknown as string).isValid).toBe(false);
    expect(required()(null as unknown as string).isValid).toBe(false);
    expect(required()('').isValid).toBe(false);
  });

  it('passes for any non-empty value', () => {
    expect(required()('x').isValid).toBe(true);
  });
});

describe('email', () => {
  it('accepts a well-formed address', () => {
    expect(email()('user@example.com').isValid).toBe(true);
  });

  it('rejects a malformed address', () => {
    expect(email()('not-an-email').isValid).toBe(false);
  });

  it('treats an empty value as valid (use required() to enforce presence)', () => {
    expect(email()('').isValid).toBe(true);
  });
});

describe('phone (Croatian mobile)', () => {
  it('accepts a local 09X number', () => {
    expect(phone()('0911234567').isValid).toBe(true);
  });

  it('does NOT accept an international +385-prefixed number', () => {
    // Known bug, not a spec: the regex checks for a literal "+385" prefix,
    // but `value.replace(/\D/g, '')` strips the "+" before testing, so the
    // "+385" branch of croatianRegex can never match. Only the local "0..."
    // form validates. Documented here rather than silently masked so this
    // is discoverable instead of assumed to be intentional.
    expect(phone()('+385911234567').isValid).toBe(false);
  });

  it('rejects a landline-shaped or too-short number', () => {
    expect(phone()('12345').isValid).toBe(false);
  });
});

describe('oib (Croatian tax ID checksum)', () => {
  // 11-digit OIBs with valid ISO 7064 MOD 11-10 checksum.
  const VALID_OIB = '94577403195';

  it('accepts a valid OIB checksum', () => {
    expect(oib()(VALID_OIB).isValid).toBe(true);
  });

  it('rejects an OIB with the wrong length', () => {
    expect(oib()('123').isValid).toBe(false);
  });

  it('rejects an OIB with a correct length but invalid checksum digit', () => {
    const tampered = VALID_OIB.slice(0, 10) + (VALID_OIB[10] === '0' ? '1' : '0');
    expect(oib()(tampered).isValid).toBe(false);
  });
});

describe('minLength / maxLength', () => {
  it('minLength rejects strings shorter than the bound', () => {
    expect(minLength(3)('ab').isValid).toBe(false);
    expect(minLength(3)('abc').isValid).toBe(true);
  });

  it('maxLength rejects strings longer than the bound', () => {
    expect(maxLength(3)('abcd').isValid).toBe(false);
    expect(maxLength(3)('abc').isValid).toBe(true);
  });
});

describe('pattern', () => {
  it('validates against an arbitrary regex', () => {
    const v = pattern(/^\d+$/, 'digits only');
    expect(v('123').isValid).toBe(true);
    expect(v('12a').isValid).toBe(false);
  });
});

describe('numeric / positive / min / max', () => {
  it('numeric accepts numeric strings and numbers, rejects non-numeric', () => {
    expect(numeric()('42').isValid).toBe(true);
    expect(numeric()(42).isValid).toBe(true);
    expect(numeric()('abc').isValid).toBe(false);
  });

  it('positive requires a strictly positive number', () => {
    expect(positive()(1).isValid).toBe(true);
    expect(positive()(0).isValid).toBe(false);
    expect(positive()(-1).isValid).toBe(false);
  });

  it('min / max enforce inclusive bounds', () => {
    expect(min(10)(9).isValid).toBe(false);
    expect(min(10)(10).isValid).toBe(true);
    expect(max(10)(11).isValid).toBe(false);
    expect(max(10)(10).isValid).toBe(true);
  });
});

describe('url', () => {
  it('accepts a well-formed URL', () => {
    expect(url()('https://example.com').isValid).toBe(true);
  });

  it('rejects a malformed URL', () => {
    expect(url()('not a url').isValid).toBe(false);
  });
});

describe('strongPassword', () => {
  it('requires length, upper, lower, number and special character', () => {
    expect(strongPassword()('Abc123!!').isValid).toBe(true);
    expect(strongPassword()('weak').isValid).toBe(false);
    expect(strongPassword()('alllowercase123!').isValid).toBe(false);
    expect(strongPassword()('ALLUPPERCASE123!').isValid).toBe(false);
    expect(strongPassword()('NoNumber!!').isValid).toBe(false);
    expect(strongPassword()('NoSpecial123').isValid).toBe(false);
  });
});

describe('compose', () => {
  it('runs validators in order and stops at the first failure', () => {
    const validator = compose(required(), minLength(3, 'too short'));
    expect(validator('').error).toBe('This field is required');
    expect(validator('ab').error).toBe('too short');
    expect(validator('abc').isValid).toBe(true);
  });
});

describe('validateForm / hasErrors / getFirstError', () => {
  it('validateForm collects one error per invalid field', () => {
    const errors = validateForm(
      { name: '', email: 'bad-email' },
      { name: required(), email: email() }
    );
    expect(errors.name).toBe('This field is required');
    expect(errors.email).toBeDefined();
  });

  it('validateForm supports an array of validators per field', () => {
    const errors = validateForm(
      { password: 'short' },
      { password: [required(), minLength(8, 'min 8 chars')] }
    );
    expect(errors.password).toBe('min 8 chars');
  });

  it('validateForm omits fields that pass', () => {
    const errors = validateForm({ name: 'Ana' }, { name: required() });
    expect(errors.name).toBeUndefined();
  });

  it('hasErrors / getFirstError read the errors object produced by validateForm', () => {
    const errors = validateForm({ name: '' }, { name: required() });
    expect(hasErrors(errors)).toBe(true);
    expect(getFirstError(errors)).toBe('This field is required');

    const noErrors = validateForm({ name: 'Ana' }, { name: required() });
    expect(hasErrors(noErrors)).toBe(false);
    expect(getFirstError(noErrors)).toBeUndefined();
  });
});
