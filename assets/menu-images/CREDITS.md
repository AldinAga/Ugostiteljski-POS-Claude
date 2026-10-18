# Demo menu photos: credits

Photos for the demo menu (`apps/cloud-api/src/database/demo-catalog.ts`, used by both the
seeded `demo` tenant and the sales-demo scenario). Source of truth for the files served at
`/menu/<file>` by pos-web, guest-web and admin-web (copied per app by
`scripts/sync-menu-images.mjs`; the copies are not committed).

All photos are free to use commercially without attribution under the Unsplash License
(https://unsplash.com/license) or the Pexels License (https://www.pexels.com/license/).
Attribution is given here anyway. Pexels names the photographer by display name; where the
page only showed a handle it is given as written (for example `borishamer`).

Processing: each original was centre-cropped to a square, resized to 480x480 and encoded as
WebP (quality 78, lowered only where a file would exceed ~45 KB) with `sharp` (Node.js).
No logos or trademarks are the subject of any photo; the cola, beer and rakija are generic.

The table is machine-checked: `src/database/menu-images.spec.ts` requires one row per menu
item with the exact product name, a photographer, a licence and a source page.

| File | Product | Photographer | Licence | Source page |
| --- | --- | --- | --- | --- |
| espresso.webp | Espresso | Binit Sharma (@binifty) | Unsplash License | https://unsplash.com/photos/cup-of-coffee-69YqZOU6-Jo |
| kapucino.webp | Kapučino | Shannon Douglas | Unsplash License | https://unsplash.com/photos/cup-of-cappuccino-3q9FzbvWf9w |
| latte.webp | Latte | joao-socola | Pexels License | https://www.pexels.com/photo/coffee-in-glass-6763217/ |
| coca-cola.webp | Coca-Cola | David Foodphototasty (@phototastyfood) | Unsplash License | https://unsplash.com/photos/h7a8RsZFzgc |
| mineralna-voda.webp | Mineralna voda | PB's Photography (@pbtheworld) | Pexels License | https://www.pexels.com/photo/spring-pure-water-in-transparent-glass-4056011/ |
| pica-margarita.webp | Pica Margarita | Amit Fulwaria | Pexels License | https://www.pexels.com/photo/top-view-of-a-pizza-margherita-20115306/ |
| pica-kapricoza.webp | Pica Kaprićoza | aksakal-15878786 | Pexels License | https://www.pexels.com/photo/capricciosa-pizza-with-cheese-bacon-tomatoes-mushrooms-and-basil-italian-meal-baked-neapolitan-pizza-with-artichokes-served-on-wooden-board-15878786/ |
| cevapi.webp | Ćevapi (10) | Media Lens King (@medialensking) | Pexels License | https://www.pexels.com/photo/fried-meat-with-sliced-lemon-on-white-ceramic-plate-6920656/ |
| piletina-na-zaru.webp | Piletina na žaru | DΛVΞ GΛRCIΛ (@davegarcia) | Pexels License | https://www.pexels.com/photo/grilled-chicken-with-fries-and-fresh-sides-37575753/ |
| tiramisu.webp | Tiramisu | Ali Dashti | Pexels License | https://www.pexels.com/photo/piece-of-tiramisu-cake-20586637/ |
| omlet.webp | Omlet sa sirom i šunkom | borishamer | Pexels License | https://www.pexels.com/photo/a-ham-omelet-on-the-plate-23884199/ |
| proja.webp | Proja sa kajmakom i ajvarom | merve-gulhan-2150623335 | Pexels License | https://www.pexels.com/photo/delicious-cornbread-with-cream-and-salsa-spread-36863862/ |
| meze.webp | Srpska meze plata | Angel Ayala (@angel-ayala-321556) | Pexels License | https://www.pexels.com/photo/elegant-cheese-and-meat-platter-for-events-28976234/ |
| teleca-corba.webp | Teleća čorba | ariefsetiawan-10066714 | Pexels License | https://www.pexels.com/photo/soup-with-meat-and-vegetables-10066714/ |
| pileca-supa.webp | Pileća supa sa rezancima | anhelina-vasylyk | Pexels License | https://www.pexels.com/photo/delicious-chicken-noodle-soup-in-natural-light-34326230/ |
| pljeskavica.webp | Pljeskavica | nadin-sh | Pexels License | https://www.pexels.com/photo/grilled-hamburger-patty-on-spatula-11713753/ |
| gurmanska-pljeskavica.webp | Gurmanska pljeskavica | mohamed9380 | Pexels License | https://www.pexels.com/photo/mixed-grilled-meats-platter-with-vegetables-36734922/ |
| mesano-meso.webp | Mešano meso | borishamer | Pexels License | https://www.pexels.com/photo/meal-on-tray-16014227/ |
| sarma.webp | Sarma | vadim-malitskii-427061603 | Pexels License | https://www.pexels.com/photo/delicious-homemade-stuffed-cabbage-rolls-31550873/ |
| punjene-paprike.webp | Punjene paprike | ana-palade | Pexels License | https://www.pexels.com/photo/soup-with-pepper-in-bowl-15820587/ |
| pastrmka.webp | Pastrmka sa žara | magda-ehlers-pexels | Pexels License | https://www.pexels.com/photo/delicious-grilled-fish-with-side-salad-and-fries-31948451/ |
| sopska-salata.webp | Šopska salata | christina99999-36929171 | Pexels License | https://www.pexels.com/photo/fresh-mixed-salad-with-feta-cheese-36929171/ |
| srpska-salata.webp | Srpska salata | angela-khebou-259135285 | Pexels License | https://www.pexels.com/photo/delicious-fresh-salad-12959398/ |
| pomfrit.webp | Pomfrit | Anthony Rahayel | Pexels License | https://www.pexels.com/photo/crispy-golden-french-fries-on-a-plate-38504214/ |
| lepinja.webp | Lepinja | unaizat97 | Pexels License | https://www.pexels.com/photo/stack-of-homemade-flatbreads-in-sunlit-kitchen-37179564/ |
| palacinke.webp | Palačinke sa džemom | nadin-sh-78971847 | Pexels License | https://www.pexels.com/photo/delicious-crepes-on-vintage-porcelain-plate-30877810/ |
| baklava.webp | Baklava | jacobyavin-5323489 | Pexels License | https://www.pexels.com/photo/a-close-up-shot-of-delicious-baklava-5323489/ |
| domaca-kafa.webp | Domaća kafa | mutecevvil | Pexels License | https://www.pexels.com/photo/close-up-of-a-cup-of-rich-turkish-coffee-30146001/ |
| cedjena-pomorandza.webp | Ceđena pomorandža | anna-pyshniuk | Pexels License | https://www.pexels.com/photo/orange-juice-in-a-glass-6414118/ |
| limunada.webp | Domaća limunada | beyza-sukran-demi-rbas-730252876 | Pexels License | https://www.pexels.com/photo/refreshing-glass-of-lemonade-with-fresh-lemons-33107433/ |
| pivo-tocono.webp | Točeno pivo 0,4 l | olianayda-10818336 | Pexels License | https://www.pexels.com/photo/close-up-photo-of-beer-in-a-drinking-glass-10818336/ |
| vino-belo.webp | Belo vino (čaša) | nadin-sh-78971847 | Pexels License | https://www.pexels.com/photo/a-glass-of-white-wine-on-a-table-in-a-restaurant-16260573/ |
| sljivovica.webp | Šljivovica 0,03 l | marceloverfe | Pexels License | https://www.pexels.com/photo/pouring-alcohol-from-a-crystal-decanter-into-a-grappa-glass-20832401/ |

Stand-ins, said plainly: the pljeskavica photo shows a grilled patty on lepinja-style flatbread,
and the gurmanska pljeskavica photo shows round grilled patties on a mixed plate; neither is
captioned "pljeskavica" by its photographer. The sarma is a pot of stuffed cabbage rolls.
