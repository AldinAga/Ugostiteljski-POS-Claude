/**
 * DEMO oznaka: čista logika bez React Native-a, da bude proverljiva u vitest-u.
 *
 * Pravilo: oznaka se prikazuje SAMO kad je /auth/me vratio tenant.isDemo === true.
 * Greška, nepoznat odgovor, false ili odjava znače "nema oznake", nikad pogrešnu oznaku.
 */

export const DEMO_LABEL = 'DEMO';
export const DEMO_A11Y_LABEL = 'Demo restoran — podaci nisu stvarni';

/** Čita isDemo iz tela GET /auth/me. Samo striktno `true` računa. */
export function parseIsDemo(me: unknown): boolean {
  if (typeof me !== 'object' || me === null) return false;
  const tenant = (me as { tenant?: unknown }).tenant;
  if (typeof tenant !== 'object' || tenant === null) return false;
  return (tenant as { isDemo?: unknown }).isDemo === true;
}

interface ThemeColors {
  primary: string;
  onPrimary: string;
}

export interface DemoChipPresentation {
  label: string;
  accessibilityLabel: string;
  backgroundColor: string;
  color: string;
}

/** Šta se crta. `null` = ne crta se ništa. Boje su tokeni teme (čitljivo u svetloj i tamnoj). */
export function demoChipPresentation(
  isDemo: boolean,
  colors: ThemeColors
): DemoChipPresentation | null {
  if (!isDemo) return null;
  return {
    label: DEMO_LABEL,
    accessibilityLabel: DEMO_A11Y_LABEL,
    backgroundColor: colors.primary,
    color: colors.onPrimary,
  };
}

export interface DemoProbe {
  /** Pokreće proveru; kasniji odgovor posle reset()/novog start() se ignoriše. */
  start(fetchMe: () => Promise<unknown>): Promise<void>;
  /** Odjava ili promena naloga: odmah gasi oznaku i poništava proveru u letu. */
  reset(): void;
}

export function createDemoProbe(onChange: (isDemo: boolean) => void): DemoProbe {
  let generation = 0;
  return {
    async start(fetchMe) {
      const mine = ++generation;
      let result = false;
      try {
        result = parseIsDemo(await fetchMe());
      } catch {
        result = false;
      }
      if (mine === generation) onChange(result);
    },
    reset() {
      generation++;
      onChange(false);
    },
  };
}
