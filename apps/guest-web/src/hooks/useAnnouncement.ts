import { useEffect, useState } from 'react';
import { useLangStore } from '@/i18n';

/**
 * Text for a screen-reader live region. It is cleared when the language changes, otherwise the
 * region keeps the previous language's sentence (e.g. "Dodato: Pivo") on a page now in English.
 */
export function useAnnouncement(): [string, (text: string) => void] {
  const lang = useLangStore((s) => s.lang);
  const [announcement, setAnnouncement] = useState('');
  useEffect(() => {
    setAnnouncement('');
  }, [lang]);
  return [announcement, setAnnouncement];
}
