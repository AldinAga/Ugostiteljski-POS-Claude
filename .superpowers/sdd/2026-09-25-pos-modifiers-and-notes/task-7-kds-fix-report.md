# Task 7 — KDS card clipping fix

Status: DONE

## Cause
Cards were flex columns with `overflow: hidden`; flex children could shrink, and the
item row was a non-wrapping flex line, so the actions block (badge/timer/Start, flex-shrink 0)
squeezed the title column to near-zero width — "Espresso"/"Coca-Cola" wrapped under the
actions and the note/last lines were cut by the card overflow.

## Changes (CSS only, no behaviour/data change)
- `apps/kds-web/src/routes/Station.module.css`: board `align-items: start`, `grid-auto-rows: max-content`.
- `apps/kds-web/src/components/OrderCard.module.css`: card `overflow: clip`, children `flex-shrink: 0`;
  header and header groups wrap; item row `flex-wrap: wrap`, `.itemMain` `flex: 1 1 14rem`,
  actions `margin-left: auto` (drop onto their own line when tight); qty + name on one line,
  name/modifier/note `overflow-wrap: anywhere`. Touch targets (64px buttons), tokens,
  reduced-motion rules unchanged.

## Verification
- `npx vitest run`: 9 files, 96 tests passed. `tsc --noEmit`: exit 0. `npm run build`: OK.
- Rebuilt `kds-web` container; recaptured `materijali/screenshots/kds-modifiers.png` (1600x900):
  full note "Bez leda, bez šećera", all names visible, KASNI no longer overlaps.
- 1024x768: `materijali/screenshots/kds-modifiers-1024.png`; no horizontal overflow, 0 clipped
  elements inside cards (DOM check).

## Concerns
- The capture script clicks "Start" on the first item after the shot, so demo KDS data gets bumped on each run.
