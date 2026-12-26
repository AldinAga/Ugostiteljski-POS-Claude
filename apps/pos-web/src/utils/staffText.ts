export type StaffLang = 'sr' | 'en' | 'de';

const sr = {
  panelTitle: 'Zahtevi gostiju',
  taken: 'Preuzeto',
  done: 'Gotovo',
  close: 'Zatvori',
  failed: 'Nije uspelo — pokušajte ponovo',
  callWaiter: 'poziva konobara',
  requestBill: 'traži račun',
  soundLabel: 'Zvuk poziva',
  soundOn: 'Uključeno',
  soundOff: 'Isključeno',
  tapForSound: 'Dodirnite za zvuk',
  live: 'Uživo',
  polling: 'Osvežavanje na 15 s',
};

export type StaffTextKey = keyof typeof sr;

const en: Record<StaffTextKey, string> = {
  panelTitle: 'Guest requests',
  taken: 'Taken',
  done: 'Done',
  close: 'Close',
  failed: 'Failed — try again',
  callWaiter: 'is calling a waiter',
  requestBill: 'is asking for the bill',
  soundLabel: 'Call sound',
  soundOn: 'On',
  soundOff: 'Off',
  tapForSound: 'Tap to enable sound',
  live: 'Live',
  polling: 'Refreshing every 15 s',
};

const de: Record<StaffTextKey, string> = {
  panelTitle: 'Gästeanfragen',
  taken: 'Übernommen',
  done: 'Erledigt',
  close: 'Schließen',
  failed: 'Fehlgeschlagen — bitte erneut versuchen',
  callWaiter: 'ruft den Kellner',
  requestBill: 'möchte zahlen',
  soundLabel: 'Anrufton',
  soundOn: 'An',
  soundOff: 'Aus',
  tapForSound: 'Für Ton tippen',
  live: 'Live',
  polling: 'Aktualisierung alle 15 s',
};

export const STAFF_TEXT: Record<StaffLang, Record<StaffTextKey, string>> = { sr, en, de };

/** Device language: English and German browsers get their own text, everything else Serbian. */
export function staffLang(): StaffLang {
  const code = (typeof navigator === 'undefined' ? '' : navigator.language)
    .slice(0, 2)
    .toLowerCase();
  return code === 'en' || code === 'de' ? code : 'sr';
}

export function staffText(key: StaffTextKey): string {
  return STAFF_TEXT[staffLang()][key];
}

/** BCP 47 tag for time formatting in the device language. */
export function staffLocale(): string {
  const lang = staffLang();
  return lang === 'sr' ? 'sr-Latn-RS' : lang;
}
