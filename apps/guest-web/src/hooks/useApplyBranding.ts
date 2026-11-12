import { useEffect } from 'react';
import { useSessionStore } from '@/stores/session';
import { deriveAccentPalette } from '@/utils/color';

const OVERRIDDEN_PROPERTIES = [
  '--color-accent',
  '--color-accent-fill',
  '--color-accent-fill-hover',
  '--color-accent-fill-top',
  '--color-accent-fill-top-submit',
  '--color-accent-soft',
  '--color-accent-text',
  '--color-on-accent',
] as const;

/**
 * Applies the current session's tenant branding (accent colour) as inline custom-property
 * overrides on the root element. Inline styles on :root beat the stylesheet's own :root rule
 * (equal specificity, later/inline wins), so this needs no !important and no build step --
 * an unbranded tenant (no primaryColor, or a value that fails to parse) simply never sets
 * these properties and guest-web keeps its own default saffron palette untouched.
 *
 * Call once, near the app root (App.tsx) -- reacts to session changes so switching tables
 * (a fresh QR redeem) re-applies branding for whichever tenant that table belongs to, and
 * clears overrides on logout/session-clear rather than leaving a stale colour behind.
 */
export function useApplyBranding() {
  const primaryColor = useSessionStore((state) => state.session?.branding?.primaryColor);

  useEffect(() => {
    const root = document.documentElement;
    const palette = primaryColor ? deriveAccentPalette(primaryColor) : null;

    if (!palette) {
      for (const prop of OVERRIDDEN_PROPERTIES) root.style.removeProperty(prop);
      return;
    }

    root.style.setProperty('--color-accent', palette.accent);
    root.style.setProperty('--color-accent-fill', palette.accentFill);
    root.style.setProperty('--color-accent-fill-hover', palette.accentFillHover);
    root.style.setProperty('--color-accent-soft', palette.accentSoft);
    // The palette picks on-accent text with readableTextColor and keeps the fill flat (the
    // gradient's lighter stops equal the fill), so contrast holds over the whole control.
    root.style.setProperty('--color-accent-fill-top', palette.accentFillTop);
    root.style.setProperty('--color-accent-fill-top-submit', palette.accentFillTop);
    root.style.setProperty('--color-accent-text', palette.accentText);
    root.style.setProperty('--color-on-accent', palette.onAccent);

    return () => {
      for (const prop of OVERRIDDEN_PROPERTIES) root.style.removeProperty(prop);
    };
  }, [primaryColor]);
}
