/**
 * Status-bar inset is applied exactly once above a screen without a navigator header.
 * With a licence banner the layout pads above the banner and the screen must not pad again;
 * without one the screen pads itself and the layout adds nothing.
 */
export function layoutTopInset(hasHeader: boolean, bannerVisible: boolean, safeAreaTop: number) {
  return !hasHeader && bannerVisible ? safeAreaTop : 0;
}

export function screenTopInset(hasHeader: boolean, bannerVisible: boolean, safeAreaTop: number) {
  return hasHeader || bannerVisible ? 0 : safeAreaTop;
}
