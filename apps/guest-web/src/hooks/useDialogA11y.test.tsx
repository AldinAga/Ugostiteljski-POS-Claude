/** @author Ald1n <https://ald1n.com> */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, useRef, useState } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { useDialogA11y } from './useDialogA11y';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const onClose = vi.fn();

function Dialog() {
  const ref = useRef<HTMLDivElement>(null);
  useDialogA11y(ref, onClose);
  return (
    <div ref={ref} tabIndex={-1} data-testid="dlg">
      <button id="first">first</button>
      <button id="last">last</button>
    </div>
  );
}

function App() {
  const [open, setOpen] = useState(false);
  return (
    <>
      <button id="opener" onClick={() => setOpen(true)}>
        open
      </button>
      <button id="closer" onClick={() => setOpen(false)}>
        close
      </button>
      {open && <Dialog />}
    </>
  );
}

let host: HTMLDivElement;
let root: Root;

beforeEach(() => {
  onClose.mockClear();
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
  act(() => root.render(<App />));
});
afterEach(() => {
  act(() => root.unmount());
  host.remove();
});

const $ = (id: string) => document.getElementById(id) as HTMLElement;
const key = (k: string, shiftKey = false) =>
  act(() => {
    document.activeElement?.dispatchEvent(
      new KeyboardEvent('keydown', { key: k, shiftKey, bubbles: true, cancelable: true }),
    );
  });

function openDialog() {
  $('opener').focus();
  act(() => $('opener').click());
}

describe('useDialogA11y', () => {
  it('moves focus to the first control on open', () => {
    openDialog();
    expect(document.activeElement).toBe($('first'));
  });

  it('wraps Tab from the last control to the first and Shift+Tab back', () => {
    openDialog();
    $('last').focus();
    key('Tab');
    expect(document.activeElement).toBe($('first'));
    key('Tab', true);
    expect(document.activeElement).toBe($('last'));
  });

  it('calls onClose on Escape', () => {
    openDialog();
    key('Escape');
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('returns focus to the opener when the dialog unmounts', () => {
    openDialog();
    // Close by a path that does not go through focus on the opener.
    $('closer').focus(); // focus is elsewhere, so only the hook can put it back on the opener
    act(() => $('closer').click());
    expect(document.activeElement).toBe($('opener'));
  });
});
