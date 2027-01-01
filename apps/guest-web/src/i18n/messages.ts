export type Lang = 'sr' | 'en' | 'de';
export const LANGS: readonly Lang[] = ['sr', 'en', 'de'];

/**
 * UI strings only. Dish, category and modifier names come from the restaurant's catalog and
 * are never translated here. Plural keys use the Intl.PluralRules categories as suffixes
 * (`_one`, `_few`, `_other`); `{name}` placeholders are filled by t().
 */
const sr = {
  'lang.label': 'Jezik',
  'lang.sr': 'Srpski',
  'lang.en': 'English',
  'lang.de': 'Deutsch',

  'landing.scan': 'Skenirajte QR kod na stolu da biste videli meni.',

  'redeem.invalid':
    'Ovaj QR kod nije važeći ili je star. Skenirajte kod na stolu ponovo ili pozovite osoblje.',
  'redeem.tableUnavailable': 'Ovaj sto trenutno nije dostupan. Pozovite osoblje.',
  'redeem.failed': 'Skeniranje nije uspelo. Pokušajte ponovo ili pozovite osoblje.',
  'redeem.connecting': 'Povezivanje…',

  'confirm.title': 'Poslato u kuhinju!',
  'confirm.body': '{table} — vaša narudžbina stiže uskoro.',
  'confirm.orderMore': 'Naruči još',

  'orderStatus.title': 'Status narudžbine',
  'orderStatus.step.received': 'Primljeno',
  'orderStatus.step.preparing': 'U pripremi',
  'orderStatus.step.ready': 'Spremno',
  'orderStatus.announce.received': 'Narudžbina je primljena u kuhinji.',
  'orderStatus.announce.preparing': 'Vaša narudžbina je u pripremi.',
  'orderStatus.announce.ready': 'Spremno je! Konobar je donosi.',
  'orderStatus.announce.cancelled': 'Narudžbina je otkazana. Pozovite konobara za pomoć.',

  'menu.categories': 'Kategorije menija',
  'menu.loading': 'Učitavanje menija…',
  'menu.loadFailed': 'Neuspešno učitavanje menija.',
  'menu.empty': 'Nema artikala u ovoj kategoriji.',
  'menu.retry': 'Pokušaj ponovo',
  'menu.ok': 'U redu',
  'menu.add': 'Dodaj {name}',
  'menu.increase': 'Uvećaj {name}',
  'menu.decrease': 'Umanji {name}',

  'cart.pill': 'Vaša korpa',
  'cart.pillCount': '{count} stavki u korpi',
  'cart.pillCount_one': '{count} stavka u korpi',
  'cart.pillCount_few': '{count} stavke u korpi',
  'cart.pillCount_other': '{count} stavki u korpi',
  'cart.dialog': 'Korpa',
  'cart.added': 'Dodato u korpu: {name}',
  'cart.title': 'Vaša narudžbina',
  'cart.notePlaceholder': 'Napomena (opciono)',
  'cart.noteFor': 'Napomena za {name}',
  'cart.sending': 'Slanje…',
  'cart.submit': 'Pošalji narudžbinu ({count}) · {total}',
  'cart.submitFailed': 'Slanje narudžbine nije uspelo.',
  'offline.banner': 'Nema internet veze. Meni možete da pregledate, a korpa ostaje sačuvana.',
  'order.retry.network':
    'Nema veze sa serverom. Korpa je sačuvana. Pokušajte ponovo; narudžbina se neće duplirati.',
  'order.earlierClosedWaiter':
    'Porudžbina za ovaj sto je zatvorena. Stavke koje su već upisane nismo slali ponovo; obratite se konobaru.',
  'order.earlierClosed':
    'Prethodna porudžbina je zatvorena ili otkazana. Proverite korpu i pošaljite ponovo.',
  'order.pending': 'Ranija porudžbina je možda već stigla u kuhinju, ali nismo dobili potvrdu.',
  'order.pending.check': 'Proveri porudžbinu',
  'order.earlierSent':
    'Prethodna porudžbina je već poslata u kuhinju. Izmena na njoj nije primenjena; ako je potrebna, pozovite konobara.',
  'order.retry.server':
    'Server trenutno ne odgovara. Korpa je sačuvana. Pokušajte ponovo; narudžbina se neće duplirati.',
  'order.retry.rateLimited':
    'Previše zahteva, sačekajte trenutak i pokušajte ponovo. Korpa je sačuvana, narudžbina se neće duplirati.',

  'options.pickOne': 'Izaberite jedno',
  'options.optional': 'Opciono',
  'options.unlimited': 'Bez ograničenja',
  'options.upTo': 'Do {max}',
  'options.atLeast': 'najmanje {min}',
  'options.note': 'Napomena',
  'options.notePlaceholder': 'npr. bez luka, alergija na orahe',
  'options.required': 'Izaberite obavezne opcije.',
  'options.add': 'Dodaj · {price}',

  'allergen.gluten': 'Gluten (žitarice)',
  'allergen.crustaceans': 'Rakovi',
  'allergen.eggs': 'Jaja',
  'allergen.fish': 'Riba',
  'allergen.peanuts': 'Kikiriki',
  'allergen.soy': 'Soja',
  'allergen.milk': 'Mleko (laktoza)',
  'allergen.tree_nuts': 'Orašasti plodovi',
  'allergen.celery': 'Celer',
  'allergen.mustard': 'Senf',
  'allergen.sesame': 'Susam',
  'allergen.sulphites': 'Sumpor-dioksid i sulfiti',
  'allergen.lupin': 'Lupina',
  'allergen.molluscs': 'Mekušci',
  'allergen.contains': 'Sadrži',
  'allergen.traces': 'Može da sadrži tragove',
  'allergen.unknown': 'Alergeni: nepoznato. Pitajte osoblje.',
  'allergen.noneDeclared':
    'Prema podacima koje je uneo ugostitelj, ovo jelo ne sadrži nijedan od 14 označenih alergena.',
  'allergen.disclaimer':
    'Podatke o alergenima unosi ugostitelj. Jela se pripremaju u kuhinji u kojoj se koriste svi alergeni, pa tragovi su mogući. Ako imate alergiju ili preosetljivost, obavezno pitajte osoblje pre naručivanja.',
  'allergen.filter': 'Sakrij jela koja sadrže',

  'request.group': 'Pozovite osoblje',
  'request.sending': 'Šaljem…',
  'request.waiterCalled': 'Konobar je pozvan',
  'request.billRequested': 'Račun je zatražen',
  'request.waiterComing': 'Konobar dolazi',
  'request.callWaiter': 'Pozovi konobara',
  'request.requestBill': 'Zatraži račun',
  'request.error': 'Nije uspelo — pokušajte ponovo',
  'request.offline': 'Nema veze sa internetom, konobar nije pozvan',
  'request.cooldown': 'Konobar je već obavešten. Pokušajte ponovo za {seconds} s',
  'request.closed': 'Zahtev je zatvoren',

  'unavailable.title': 'Meni trenutno nije dostupan',
  'unavailable.body':
    'Naručivanje preko telefona trenutno nije uključeno u ovom lokalu. Obratite se osoblju, rado će vam pomoći.',
  'unavailable.order': 'Naručivanje preko telefona trenutno nije dostupno. Obratite se osoblju.',
  'unavailable.callWaiter': 'Poziv konobara trenutno nije dostupan. Obratite se osoblju.',
  'unavailable.requestBill': 'Traženje računa trenutno nije dostupno. Obratite se osoblju.',
  'unavailable.status': 'Status narudžbine trenutno ne možemo da prikažemo. Obratite se osoblju.',
  'orderStatus.stale':
    'Status trenutno ne možemo da osvežimo. Prikazano je poslednje poznato stanje. Ako dugo traje, obratite se osoblju.',

  backToTop: 'Nazad na vrh',
  'footer.developedBy': 'Izrada:',
  'meta.title': 'Meni',
  'meta.description': 'Meni i samostalno naručivanje',
  'demo.label': 'Demo restoran — podaci nisu stvarni',
  'logo.alt': 'Logo restorana',
  'logo.altNamed': 'Logo: {name}',
} as const;

export type MessageKey = keyof typeof sr;

const en: Record<MessageKey, string> = {
  'lang.label': 'Language',
  'lang.sr': 'Srpski',
  'lang.en': 'English',
  'lang.de': 'Deutsch',

  'landing.scan': 'Scan the QR code on your table to see the menu.',

  'redeem.invalid':
    'This QR code is not valid or is out of date. Scan the code on your table again or call the staff.',
  'redeem.tableUnavailable': 'This table is not available right now. Please call the staff.',
  'redeem.failed': 'Scanning failed. Please try again or call the staff.',
  'redeem.connecting': 'Connecting…',

  'confirm.title': 'Sent to the kitchen!',
  'confirm.body': '{table} — your order will arrive soon.',
  'confirm.orderMore': 'Order more',

  'orderStatus.title': 'Order status',
  'orderStatus.step.received': 'Received',
  'orderStatus.step.preparing': 'Preparing',
  'orderStatus.step.ready': 'Ready',
  'orderStatus.announce.received': 'Your order has been received in the kitchen.',
  'orderStatus.announce.preparing': 'Your order is being prepared.',
  'orderStatus.announce.ready': 'It is ready! The waiter is bringing it.',
  'orderStatus.announce.cancelled': 'The order was cancelled. Please call the waiter for help.',

  'menu.categories': 'Menu categories',
  'menu.loading': 'Loading menu…',
  'menu.loadFailed': 'Could not load the menu.',
  'menu.empty': 'No items in this category.',
  'menu.retry': 'Try again',
  'menu.ok': 'OK',
  'menu.add': 'Add {name}',
  'menu.increase': 'Increase {name}',
  'menu.decrease': 'Decrease {name}',

  'cart.pill': 'Your cart',
  'cart.pillCount': '{count} items in cart',
  'cart.pillCount_one': '{count} item in cart',
  'cart.pillCount_few': '{count} items in cart',
  'cart.pillCount_other': '{count} items in cart',
  'cart.dialog': 'Cart',
  'cart.added': 'Added to cart: {name}',
  'cart.title': 'Your order',
  'cart.notePlaceholder': 'Note (optional)',
  'cart.noteFor': 'Note for {name}',
  'cart.sending': 'Sending…',
  'cart.submit': 'Send order ({count}) · {total}',
  'cart.submitFailed': 'Could not send the order.',
  'offline.banner':
    'No internet connection. You can keep browsing the menu and your cart stays saved.',
  'order.retry.network':
    'Could not reach the server. Your cart is saved. Try again; the order will not be duplicated.',
  'order.earlierClosedWaiter':
    'The order for this table is closed. Items already entered were not sent again; please ask the waiter.',
  'order.earlierClosed':
    'The earlier order is closed or cancelled. Check your cart and send it again.',
  'order.pending':
    'Your earlier order may already be in the kitchen, but we did not get a confirmation.',
  'order.pending.check': 'Check my order',
  'order.earlierSent':
    'Your previous order was already sent to the kitchen. The change was not applied to it; if you need it, please call the waiter.',
  'order.retry.server':
    'The server is not responding right now. Your cart is saved. Try again; the order will not be duplicated.',
  'order.retry.rateLimited':
    'Too many requests, please wait a moment and try again. Your cart is saved and the order will not be duplicated.',

  'options.pickOne': 'Choose one',
  'options.optional': 'Optional',
  'options.unlimited': 'No limit',
  'options.upTo': 'Up to {max}',
  'options.atLeast': 'at least {min}',
  'options.note': 'Note',
  'options.notePlaceholder': 'e.g. no onions, nut allergy',
  'options.required': 'Please choose the required options.',
  'options.add': 'Add · {price}',

  'allergen.gluten': 'Gluten (cereals)',
  'allergen.crustaceans': 'Crustaceans',
  'allergen.eggs': 'Eggs',
  'allergen.fish': 'Fish',
  'allergen.peanuts': 'Peanuts',
  'allergen.soy': 'Soy',
  'allergen.milk': 'Milk (lactose)',
  'allergen.tree_nuts': 'Tree nuts',
  'allergen.celery': 'Celery',
  'allergen.mustard': 'Mustard',
  'allergen.sesame': 'Sesame',
  'allergen.sulphites': 'Sulphur dioxide and sulphites',
  'allergen.lupin': 'Lupin',
  'allergen.molluscs': 'Molluscs',
  'allergen.contains': 'Contains',
  'allergen.traces': 'May contain traces of',
  'allergen.unknown': 'Allergens: unknown. Please ask our staff.',
  'allergen.noneDeclared':
    'According to the restaurant, this dish contains none of the 14 listed allergens.',
  'allergen.disclaimer':
    'Allergen information is entered by the restaurant. Dishes are prepared in a kitchen that handles all allergens, so traces are possible. If you have an allergy or intolerance, please ask our staff before you order.',
  'allergen.filter': 'Hide dishes containing',

  'request.group': 'Call the staff',
  'request.sending': 'Sending…',
  'request.waiterCalled': 'Waiter called',
  'request.billRequested': 'Bill requested',
  'request.waiterComing': 'Waiter is coming',
  'request.callWaiter': 'Call waiter',
  'request.requestBill': 'Request bill',
  'request.error': 'Failed — please try again',
  'request.offline': 'No internet connection, the waiter was not called',
  'request.cooldown': 'The waiter was already notified. Try again in {seconds} s',
  'request.closed': 'Request closed',

  'unavailable.title': 'The menu is not available right now',
  'unavailable.body':
    'Ordering from your phone is not switched on at this venue at the moment. Please ask a member of staff, they will gladly help.',
  'unavailable.order': 'Ordering from your phone is not available right now. Please ask the staff.',
  'unavailable.callWaiter': 'Calling the waiter is not available right now. Please ask the staff.',
  'unavailable.requestBill':
    'Requesting the bill is not available right now. Please ask the staff.',
  'unavailable.status': 'We cannot show your order status right now. Please ask a member of staff.',
  'orderStatus.stale':
    'We cannot refresh the status right now. The last known state is shown. If this lasts, please ask a member of staff.',

  backToTop: 'Back to top',
  'footer.developedBy': 'Developed by:',
  'meta.title': 'Menu',
  'meta.description': 'Menu and self-service ordering',
  'demo.label': 'Demo restaurant — data is not real',
  'logo.alt': 'Restaurant logo',
  'logo.altNamed': '{name} logo',
};

const de: Record<MessageKey, string> = {
  'lang.label': 'Sprache',
  'lang.sr': 'Srpski',
  'lang.en': 'English',
  'lang.de': 'Deutsch',

  'landing.scan': 'Scannen Sie den QR-Code auf Ihrem Tisch, um die Speisekarte zu sehen.',

  'redeem.invalid':
    'Dieser QR-Code ist ungültig oder veraltet. Scannen Sie den Code auf Ihrem Tisch erneut oder rufen Sie das Personal.',
  'redeem.tableUnavailable':
    'Dieser Tisch ist gerade nicht verfügbar. Bitte rufen Sie das Personal.',
  'redeem.failed':
    'Scannen fehlgeschlagen. Bitte versuchen Sie es erneut oder rufen Sie das Personal.',
  'redeem.connecting': 'Verbindung wird hergestellt…',

  'confirm.title': 'An die Küche gesendet!',
  'confirm.body': '{table} — Ihre Bestellung kommt gleich.',
  'confirm.orderMore': 'Mehr bestellen',

  'orderStatus.title': 'Bestellstatus',
  'orderStatus.step.received': 'Erhalten',
  'orderStatus.step.preparing': 'In Zubereitung',
  'orderStatus.step.ready': 'Fertig',
  'orderStatus.announce.received': 'Ihre Bestellung ist in der Küche eingegangen.',
  'orderStatus.announce.preparing': 'Ihre Bestellung wird zubereitet.',
  'orderStatus.announce.ready': 'Fertig! Der Kellner bringt sie.',
  'orderStatus.announce.cancelled':
    'Die Bestellung wurde storniert. Bitte rufen Sie den Kellner zu Hilfe.',

  'menu.categories': 'Kategorien der Speisekarte',
  'menu.loading': 'Speisekarte wird geladen…',
  'menu.loadFailed': 'Die Speisekarte konnte nicht geladen werden.',
  'menu.empty': 'Keine Artikel in dieser Kategorie.',
  'menu.retry': 'Erneut versuchen',
  'menu.ok': 'OK',
  'menu.add': '{name} hinzufügen',
  'menu.increase': '{name} erhöhen',
  'menu.decrease': '{name} verringern',

  'cart.pill': 'Ihr Warenkorb',
  'cart.pillCount': '{count} Artikel im Warenkorb',
  'cart.pillCount_one': '{count} Artikel im Warenkorb',
  'cart.pillCount_few': '{count} Artikel im Warenkorb',
  'cart.pillCount_other': '{count} Artikel im Warenkorb',
  'cart.dialog': 'Warenkorb',
  'cart.added': 'Zum Warenkorb hinzugefügt: {name}',
  'cart.title': 'Ihre Bestellung',
  'cart.notePlaceholder': 'Notiz (optional)',
  'cart.noteFor': 'Notiz für {name}',
  'cart.sending': 'Wird gesendet…',
  'cart.submit': 'Bestellung senden ({count}) · {total}',
  'cart.submitFailed': 'Die Bestellung konnte nicht gesendet werden.',
  'offline.banner':
    'Keine Internetverbindung. Sie können die Speisekarte weiter ansehen, der Warenkorb bleibt gespeichert.',
  'order.retry.network':
    'Server nicht erreichbar. Ihr Warenkorb ist gespeichert. Bitte erneut versuchen; die Bestellung wird nicht doppelt aufgegeben.',
  'order.earlierClosedWaiter':
    'Die Bestellung für diesen Tisch ist geschlossen. Bereits erfasste Positionen wurden nicht erneut gesendet; bitte wenden Sie sich an das Servicepersonal.',
  'order.earlierClosed':
    'Die frühere Bestellung ist geschlossen oder storniert. Prüfen Sie den Warenkorb und senden Sie ihn erneut.',
  'order.pending':
    'Ihre frühere Bestellung ist möglicherweise schon in der Küche, aber wir haben keine Bestätigung erhalten.',
  'order.pending.check': 'Bestellung prüfen',
  'order.earlierSent':
    'Ihre vorherige Bestellung wurde bereits an die Küche gesendet. Die Änderung wurde dort nicht übernommen; falls nötig, rufen Sie bitte den Kellner.',
  'order.retry.server':
    'Der Server antwortet derzeit nicht. Ihr Warenkorb ist gespeichert. Bitte erneut versuchen; die Bestellung wird nicht doppelt aufgegeben.',
  'order.retry.rateLimited':
    'Zu viele Anfragen, bitte warten Sie einen Moment und versuchen Sie es erneut. Ihr Warenkorb ist gespeichert, die Bestellung wird nicht doppelt aufgegeben.',

  'options.pickOne': 'Eine Option wählen',
  'options.optional': 'Optional',
  'options.unlimited': 'Unbegrenzt',
  'options.upTo': 'Bis zu {max}',
  'options.atLeast': 'mindestens {min}',
  'options.note': 'Notiz',
  'options.notePlaceholder': 'z. B. ohne Zwiebeln, Nussallergie',
  'options.required': 'Bitte wählen Sie die erforderlichen Optionen.',
  'options.add': 'Hinzufügen · {price}',

  'allergen.gluten': 'Gluten (Getreide)',
  'allergen.crustaceans': 'Krebstiere',
  'allergen.eggs': 'Eier',
  'allergen.fish': 'Fisch',
  'allergen.peanuts': 'Erdnüsse',
  'allergen.soy': 'Soja',
  'allergen.milk': 'Milch (Laktose)',
  'allergen.tree_nuts': 'Schalenfrüchte',
  'allergen.celery': 'Sellerie',
  'allergen.mustard': 'Senf',
  'allergen.sesame': 'Sesam',
  'allergen.sulphites': 'Schwefeldioxid und Sulfite',
  'allergen.lupin': 'Lupinen',
  'allergen.molluscs': 'Weichtiere',
  'allergen.contains': 'Enthält',
  'allergen.traces': 'Kann Spuren enthalten von',
  'allergen.unknown': 'Allergene: unbekannt. Bitte fragen Sie unser Personal.',
  'allergen.noneDeclared':
    'Laut Angaben des Lokals enthält dieses Gericht keines der 14 gekennzeichneten Allergene.',
  'allergen.disclaimer':
    'Die Allergenangaben werden vom Lokal erfasst. Die Speisen werden in einer Küche zubereitet, in der alle Allergene verwendet werden, Spuren sind daher möglich. Bei Allergien oder Unverträglichkeiten fragen Sie bitte vor der Bestellung unser Personal.',
  'allergen.filter': 'Gerichte ausblenden mit',

  'request.group': 'Personal rufen',
  'request.sending': 'Wird gesendet…',
  'request.waiterCalled': 'Kellner wurde gerufen',
  'request.billRequested': 'Rechnung angefordert',
  'request.waiterComing': 'Kellner kommt',
  'request.callWaiter': 'Kellner rufen',
  'request.requestBill': 'Rechnung anfordern',
  'request.error': 'Fehlgeschlagen — bitte erneut versuchen',
  'request.offline': 'Keine Internetverbindung, der Kellner wurde nicht gerufen',
  'request.cooldown': 'Der Kellner wurde bereits benachrichtigt. Erneut versuchen in {seconds} s',
  'request.closed': 'Anfrage abgeschlossen',

  'unavailable.title': 'Die Speisekarte ist derzeit nicht verfügbar',
  'unavailable.body':
    'Das Bestellen per Smartphone ist in diesem Lokal im Moment nicht freigeschaltet. Bitte wenden Sie sich an das Personal, es hilft Ihnen gern.',
  'unavailable.order':
    'Das Bestellen per Smartphone ist derzeit nicht möglich. Bitte wenden Sie sich an das Personal.',
  'unavailable.callWaiter':
    'Den Kellner zu rufen ist derzeit nicht möglich. Bitte wenden Sie sich an das Personal.',
  'unavailable.requestBill':
    'Die Rechnung anzufordern ist derzeit nicht möglich. Bitte wenden Sie sich an das Personal.',
  'unavailable.status':
    'Den Bestellstatus können wir derzeit nicht anzeigen. Bitte wenden Sie sich an das Personal.',
  'orderStatus.stale':
    'Den Status können wir gerade nicht aktualisieren. Angezeigt wird der zuletzt bekannte Stand. Wenn das länger dauert, wenden Sie sich bitte an das Personal.',

  backToTop: 'Nach oben',
  'footer.developedBy': 'Entwickelt von:',
  'meta.title': 'Speisekarte',
  'meta.description': 'Speisekarte und Selbstbestellung',
  'demo.label': 'Demo-Restaurant — Daten sind nicht echt',
  'logo.alt': 'Restaurant-Logo',
  'logo.altNamed': '{name} Logo',
};

export const MESSAGES: Record<Lang, Record<MessageKey, string>> = { sr, en, de };
