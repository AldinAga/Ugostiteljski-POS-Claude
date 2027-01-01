/** "1 dan", "2 dana", "21 dan", "11 dana": Serbian counts by the last digits. */
export function daysLabel(n: number): string {
  return n % 10 === 1 && n % 100 !== 11 ? `${n} dan` : `${n} dana`;
}
