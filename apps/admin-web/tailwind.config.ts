import type { Config } from 'tailwindcss';

const config: Config = {
  // lib/ holds class strings too (TONE_CLASS in lib/licence.ts); without it `dark:bg-red-950` was
  // never generated and the red licence strip was pink with near-white text in the dark theme.
  content: ['./app/**/*.{ts,tsx}', './components/**/*.{ts,tsx}', './lib/**/*.{ts,tsx}'],
  darkMode: 'class',
  theme: {
    extend: {
      transitionTimingFunction: {
        // Named to match the CSS variables in app/globals.css. Tailwind's own
        // default 'ease' is a mild ease-in-out whose first frame barely moves.
        out: 'cubic-bezier(0.23, 1, 0.32, 1)',
        'in-out': 'cubic-bezier(0.77, 0, 0.175, 1)',
      },
      transitionDuration: {
        press: '120ms',
        fast: '160ms',
        panel: '220ms',
      },
      fontFamily: {
        // Geist ships with the app (app/fonts, wired in globals.css); the rest is the
        // fallback stack while the file loads or if it is blocked.
        sans: [
          'Geist',
          'Segoe UI Variable Text',
          'Segoe UI',
          'system-ui',
          '-apple-system',
          'sans-serif',
        ],
        mono: ['Geist Mono', 'ui-monospace', 'Cascadia Mono', 'Consolas', 'monospace'],
      },
      colors: {
        // Saffron. The ramp is read two ways, so the steps are not a plain tint scale:
        //   fill  -> 500 (#f5a524), always with `text-on-primary` (dark ink, never white)
        //   text  -> 600 on light (#9a5b00, 5.6:1 on white), 400 on dark (#f7b955)
        // Hover on a fill is `primary-hover`.
        primary: {
          50: '#fff7e6',
          100: '#ffecc2',
          200: '#ffdc8f',
          300: '#fbc971',
          400: '#f7b955',
          500: '#f5a524',
          600: '#9a5b00',
          700: '#7a4800',
          800: '#5c3600',
          900: '#3d2400',
          950: '#241500',
        },
        'primary-hover': '#e8961a',
        'on-primary': '#1a1205',
        // Warm neutrals, mapped onto the approved tokens:
        //   dark:  950 bg, 900 surface, 800 raised, 700 border, 400 muted, 300 secondary
        //   light: 50 bg, 100 raised, 200 border, 500 muted, 600 secondary
        gray: {
          50: '#f6f4ef',
          100: '#efebe3',
          200: '#e3dfd6',
          300: '#b4bac3',
          400: '#8a929d',
          500: '#6b7079',
          600: '#5d636b',
          700: '#262b33',
          800: '#1e232b',
          900: '#13161b',
          950: '#0b0d10',
        },
      },
    },
  },
  plugins: [],
};

export default config;
