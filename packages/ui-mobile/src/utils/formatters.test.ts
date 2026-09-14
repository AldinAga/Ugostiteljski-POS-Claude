import {
  formatPhone,
  formatOIB,
  formatIBAN,
  truncate,
  capitalize,
  slugify,
  formatQuantity,
} from './formatters';

describe('formatPhone', () => {
  it('formats a +385-prefixed Croatian mobile number in groups', () => {
    expect(formatPhone('+385911234567')).toBe('+385 911 234 567');
  });

  it('formats a 9-digit local number with a leading 0', () => {
    expect(formatPhone('911234567')).toBe('091 123 4567');
  });

  it('returns the input unchanged when it matches no known shape', () => {
    expect(formatPhone('123')).toBe('123');
  });

  it('strips non-digit characters before formatting', () => {
    expect(formatPhone('+385 911 234 567')).toBe('+385 911 234 567');
  });
});

describe('formatOIB', () => {
  it('leaves short input ungrouped', () => {
    expect(formatOIB('123')).toBe('123');
  });

  it('groups a partial OIB as 4-3', () => {
    expect(formatOIB('1234567')).toBe('1234 567');
  });

  it('groups a full 11-digit OIB as 4-3-4', () => {
    expect(formatOIB('12345678901')).toBe('1234 567 8901');
  });

  it('strips non-digit characters first', () => {
    expect(formatOIB('1234-5678-901')).toBe('1234 567 8901');
  });
});

describe('formatIBAN', () => {
  it('groups into blocks of 4 and uppercases', () => {
    expect(formatIBAN('hr1210010051863000160')).toBe('HR12 1001 0051 8630 0016 0');
  });

  it('strips existing whitespace before regrouping', () => {
    expect(formatIBAN('HR12 1001 0051 8630 0016 0')).toBe('HR12 1001 0051 8630 0016 0');
  });
});

describe('truncate', () => {
  it('returns the text unchanged when within maxLength', () => {
    expect(truncate('hello', 10)).toBe('hello');
  });

  it('truncates and appends an ellipsis when over maxLength', () => {
    expect(truncate('hello world', 8)).toBe('hello...');
    expect(truncate('hello world', 8).length).toBe(8);
  });
});

describe('capitalize', () => {
  it('uppercases the first letter and lowercases the rest', () => {
    expect(capitalize('hELLO')).toBe('Hello');
  });

  it('handles an empty string without throwing', () => {
    expect(capitalize('')).toBe('');
  });
});

describe('slugify', () => {
  it('lowercases and hyphenates spaces', () => {
    expect(slugify('Hello World')).toBe('hello-world');
  });

  it('strips diacritics (Croatian/Serbian Latin characters)', () => {
    expect(slugify('Čevapčići i Ćevapi')).toBe('cevapcici-i-cevapi');
  });

  it('collapses non-alphanumeric runs into a single hyphen and trims edges', () => {
    expect(slugify('  a!!b??c  ')).toBe('a-b-c');
  });
});

describe('formatQuantity', () => {
  it('formats a whole number with no forced decimals', () => {
    expect(formatQuantity(5)).toBe('5');
  });

  it('formats a fractional quantity up to 3 decimals', () => {
    expect(formatQuantity(1.5)).toBe('1,5');
  });
});
