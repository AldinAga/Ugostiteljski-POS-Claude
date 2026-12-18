/** @author Ald1n <https://ald1n.com> */
import { describe, expect, it } from 'vitest';
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { setLang } from '@/i18n';
import { useAnnouncement } from './useAnnouncement';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let announce: (text: string) => void = () => {};
function Probe() {
  const [text, set] = useAnnouncement();
  announce = set;
  return <div role="status">{text}</div>;
}

describe('useAnnouncement', () => {
  it('keeps the text until the language changes, then clears it', () => {
    setLang('sr');
    const host = document.createElement('div');
    const root = createRoot(host);
    act(() => root.render(<Probe />));
    act(() => announce('Dodato: Pivo'));
    expect(host.textContent).toBe('Dodato: Pivo');
    act(() => setLang('en'));
    expect(host.textContent).toBe('');
    act(() => root.unmount());
  });
});
