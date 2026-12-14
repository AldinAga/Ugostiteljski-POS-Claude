/**
 * The button appears once the user has scrolled past the first screenful, so
 * it never covers content that is still in view on arrival.
 */
export function shouldShowBackToTop(offsetY: number, viewportHeight: number): boolean {
  if (viewportHeight <= 0) return false;
  return offsetY > viewportHeight;
}
