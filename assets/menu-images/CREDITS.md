# Demo menu photos: credits

Photos for the seeded demo menu (`apps/cloud-api/src/database/menu-images.ts`).
Source of truth for the files served at `/menu/<file>` by pos-web, guest-web and
admin-web (copied per app by `scripts/sync-menu-images.mjs`; the copies are not committed).

All photos are free to use commercially without attribution under the Unsplash License
(https://unsplash.com/license) or the Pexels License (https://www.pexels.com/license/).
Attribution is given here anyway.

Processing: each original was centre-cropped to a square, resized to 480x480 and encoded as
WebP (quality 78, lowered only where a file would exceed ~45 KB) with `sharp` (Node.js).
No logos or trademarks are the subject of any photo.

| File | Product | Photographer | Licence | Source page |
| --- | --- | --- | --- | --- |
| espresso.webp | Espresso | Binit Sharma (@binifty) | Unsplash License | https://unsplash.com/photos/cup-of-coffee-69YqZOU6-Jo |
| kapucino.webp | Kapučino | Shannon Douglas | Unsplash License | https://unsplash.com/photos/cup-of-cappuccino-3q9FzbvWf9w |
| latte.webp | Latte | Karolina Grabowska (Kaboompics) | Pexels License | https://www.pexels.com/photo/coffee-latte-with-frothy-milk-in-tall-glass-6230/ |
| coca-cola.webp | Coca-Cola | David Foodphototasty (@phototastyfood) | Unsplash License | https://unsplash.com/photos/h7a8RsZFzgc |
| mineralna-voda.webp | Mineralna voda | PB's Photography (@pbtheworld) | Pexels License | https://www.pexels.com/photo/spring-pure-water-in-transparent-glass-4056011/ |
| pica-margarita.webp | Pica Margarita | Amit Fulwaria | Pexels License | https://www.pexels.com/photo/top-view-of-a-pizza-margherita-20115306/ |
| pica-kapricoza.webp | Pica Kaprićoza | blackieshoot | Unsplash License | https://unsplash.com/photos/a-pizza-with-pepperoni-olives-and-ham-anCmjb-_g44 |
| cevapi.webp | Ćevapi (10) | Media Lens King (@medialensking) | Pexels License | https://www.pexels.com/photo/fried-meat-with-sliced-lemon-on-white-ceramic-plate-6920656/ |
| piletina-na-zaru.webp | Piletina na žaru | DΛVΞ GΛRCIΛ (@davegarcia) | Pexels License | https://www.pexels.com/photo/grilled-chicken-with-fries-and-fresh-sides-37575753/ |
| tiramisu.webp | Tiramisu | Ali Dashti | Pexels License | https://www.pexels.com/photo/piece-of-tiramisu-cake-20586637/ |

The Coca-Cola photo is a generic glass of cola with ice and lime and shows no brand mark;
the menu item keeps its name.
