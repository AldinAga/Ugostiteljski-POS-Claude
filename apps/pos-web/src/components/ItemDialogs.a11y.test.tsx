import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { QuantityModal } from './QuantityModal';
import { TableQrModal } from './TableQrModal';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

vi.mock('@/api/client', () => ({ apiClient: { get: () => new Promise(() => {}) } }));

let host: HTMLDivElement;
let root: Root;

beforeEach(() => {
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
});
afterEach(() => {
  act(() => root.unmount());
  host.remove();
});

const dialog = () => host.querySelector<HTMLElement>('[role="dialog"]');

describe('item and QR dialogs are real modal dialogs', () => {
  it('QuantityModal has an accessible name, takes focus, and closes on Escape', () => {
    const onCancel = vi.fn();
    act(() =>
      root.render(
        <QuantityModal
          productName="Espresso"
          prepArea="bar"
          onConfirm={vi.fn()}
          onCancel={onCancel}
        />
      )
    );
    expect(dialog()?.getAttribute('aria-label')).toBe('Espresso');
    expect(dialog()?.contains(document.activeElement)).toBe(true);
    act(() => {
      dialog()?.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    });
    expect(onCancel).toHaveBeenCalledTimes(1);
  });

  it('QuantityModal ignores Escape while the add is in flight', () => {
    const onCancel = vi.fn();
    act(() =>
      root.render(
        <QuantityModal
          productName="Espresso"
          prepArea="bar"
          isSubmitting
          onConfirm={vi.fn()}
          onCancel={onCancel}
        />
      )
    );
    act(() => {
      dialog()?.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    });
    expect(onCancel).not.toHaveBeenCalled();
  });

  it('TableQrModal has an accessible name and closes on Escape', () => {
    const onClose = vi.fn();
    act(() => root.render(<TableQrModal tableId="t1" tableLabel="Sto 4" onClose={onClose} />));
    expect(dialog()?.getAttribute('aria-label')).toBe('QR kod: Sto 4');
    act(() => {
      dialog()?.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    });
    expect(onClose).toHaveBeenCalledTimes(1);
  });
});
