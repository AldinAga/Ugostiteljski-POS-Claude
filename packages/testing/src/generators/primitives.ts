/**
 * Miscellaneous primitive generators for test fixtures.
 */

/**
 * Generates a random email address.
 */
export function genEmail(prefix = 'user'): string {
  const suffix = Math.random().toString(36).substring(2, 8);
  return `${prefix}-${suffix}@example.com`;
}

/**
 * Generates a random phone number in Serbian format (+381 XX XXXXXXX).
 */
export function genPhone(): string {
  const prefixes = ['60', '61', '62', '63', '64', '65', '66', '67', '68', '69'];
  const prefix = prefixes[Math.floor(Math.random() * prefixes.length)];
  const body = Math.floor(1_000_000 + Math.random() * 9_000_000);
  return `+381${prefix}${body}`;
}

/**
 * Generates a random name from a small realistic pool.
 */
export function genName(): { firstName: string; lastName: string } {
  const firstNames = [
    'Ana',
    'Marko',
    'Jovana',
    'Nikola',
    'Milica',
    'Stefan',
    'Katarina',
    'Aleksandar',
    'Tamara',
    'Vladimir',
    'Jelena',
    'Dejan',
  ];
  const lastNames = [
    'Petrovic',
    'Jovanovic',
    'Nikolic',
    'Popovic',
    'Djordjevic',
    'Stojanovic',
    'Ilic',
    'Radovanovic',
    'Mihailovic',
    'Vukovic',
  ];
  return {
    firstName: firstNames[Math.floor(Math.random() * firstNames.length)],
    lastName: lastNames[Math.floor(Math.random() * lastNames.length)],
  };
}

/**
 * Generates a random address string.
 */
export function genAddress(): string {
  const streets = [
    'Bulevar Mihajla Pupina',
    'Knez Mihailova',
    'Cara Dusana',
    'Takovska',
    'Kralja Milana',
    'Vojvode Stepe',
    'Bulevar Oslobodjenja',
    'Maksima Gorkog',
    'Patrijaha Pavla',
    'Jurija Gagarina',
  ];
  const street = streets[Math.floor(Math.random() * streets.length)];
  const number = Math.floor(1 + Math.random() * 200);
  return `${street} ${number}`;
}

/**
 * Generates a random integer in [min, max].
 */
export function genInt(min: number, max: number): number {
  return Math.floor(Math.random() * (max - min + 1)) + min;
}

/**
 * Generates a random float in [min, max] with `decimals` precision.
 */
export function genFloat(min: number, max: number, decimals = 2): number {
  const factor = Math.pow(10, decimals);
  return Math.floor(Math.random() * (max - min) * factor) / factor + min;
}

/**
 * Returns a random element from `arr`.
 */
export function pickOne<T>(arr: readonly T[]): T {
  return arr[Math.floor(Math.random() * arr.length)];
}

/**
 * Returns `count` random unique elements from `arr`.
 */
export function pickMany<T>(arr: readonly T[], count: number): T[] {
  const shuffled = [...arr].sort(() => Math.random() - 0.5);
  return shuffled.slice(0, Math.min(count, arr.length));
}

/**
 * Generates a random alphanumeric string of length `len`.
 */
export function genString(len = 10): string {
  const chars = 'abcdefghijklmnopqrstuvwxyz0123456789'.split('');
  return Array.from({ length: len }, () => pickOne(chars)).join('');
}

/**
 * Generates a slug from a string (lowercase, hyphens, no diacritics).
 */
export function slugify(str: string): string {
  return str
    .toLowerCase()
    .replace(/[đđ]/g, 'dj')
    .replace(/[ćč]/g, 'c')
    .replace(/[š]/g, 's')
    .replace(/[ž]/g, 'z')
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
}
