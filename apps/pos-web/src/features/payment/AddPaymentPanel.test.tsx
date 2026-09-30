import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { AddPaymentPanel, type AddPaymentSubmission } from './AddPaymentPanel';
import { formatMinor } from '@/utils/money';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let host: HTMLDivElement;
let root: Root;

function button(name: string): HTMLButtonElement {
  const match = [...host.querySelectorAll('button')].find((b) => b.textContent?.trim() === name);
  if (!match) throw new Error(`No button "${name}" in: ${host.textContent}`);
  return match as HTMLButtonElement;
}

function dueText(): string {
  return host.querySelector('.amount-field__value--due, .amount-field__value')?.textContent ?? '';
}

async function click(el: HTMLElement) {
  await act(async () => {
    el.click();
  });
}

async function tapDigits(digits: string) {
  for (const d of digits) await click(button(d));
}

interface RenderProps {
  remainingMinor: number;
  paymentsCount: number;
  cashBlocked?: boolean;
  onSubmit: (s: AddPaymentSubmission) => Promise<boolean>;
}

function render(props: RenderProps) {
  act(() =>
    root.render(
      <AddPaymentPanel
        remainingMinor={props.remainingMinor}
        paymentsCount={props.paymentsCount}
        currency="RSD"
        submitting={false}
        cashBlocked={props.cashBlocked ?? false}
        cashNotice={<span>Nema otvorene smene — otvorite kasu</span>}
        onSubmit={props.onSubmit}
      />
    )
  );
}

describe('AddPaymentPanel', () => {
  beforeEach(() => {
    host = document.createElement('div');
    document.body.appendChild(host);
    root = createRoot(host);
  });
  afterEach(() => {
    act(() => root.unmount());
    host.remove();
  });

  it('split into 3 suggests 3334 then 3333 then 3333', async () => {
    const submitted: number[] = [];
    const onSubmit = vi.fn(async (s: AddPaymentSubmission) => {
      submitted.push(s.amountMinor);
      return true;
    });

    render({ remainingMinor: 10000, paymentsCount: 0, onSubmit });
    await click(button('Kartica'));
    await click(button('Podeli na 3'));
    expect(host.textContent).toContain('Deo 1 od 3');
    expect(dueText()).toBe(formatMinor(3334, 'RSD'));
    await click(button('Plaćeno na terminalu'));

    // The gateway answered: one payment captured, 6666 left.
    render({ remainingMinor: 6666, paymentsCount: 1, onSubmit });
    expect(host.textContent).toContain('Deo 2 od 3');
    expect(dueText()).toBe(formatMinor(3333, 'RSD'));
    await click(button('Plaćeno na terminalu'));

    render({ remainingMinor: 3333, paymentsCount: 2, onSubmit });
    expect(host.textContent).toContain('Deo 3 od 3');
    await click(button('Plaćeno na terminalu'));

    expect(submitted).toEqual([3334, 3333, 3333]);
  });

  it('a voided share goes back into the split (paymentsCount drops, parts left grows)', async () => {
    const onSubmit = vi.fn(async () => true);
    render({ remainingMinor: 10000, paymentsCount: 0, onSubmit });
    await click(button('Podeli na 3'));
    render({ remainingMinor: 6666, paymentsCount: 1, onSubmit });
    expect(dueText()).toBe(formatMinor(3333, 'RSD'));
    // The first share was voided: the whole 10000 is owed again by three guests.
    render({ remainingMinor: 10000, paymentsCount: 0, onSubmit });
    expect(host.textContent).toContain('Deo 1 od 3');
    expect(dueText()).toBe(formatMinor(3334, 'RSD'));
  });

  it('cash change shown but only share booked', async () => {
    const onSubmit = vi.fn(async () => true);
    render({ remainingMinor: 10000, paymentsCount: 0, onSubmit });
    await click(button('Podeli na 3'));
    await tapDigits('5000');

    expect(host.textContent).toContain(`Kusur${formatMinor(1666, 'RSD')}`);
    await click(button('Naplati gotovinom'));

    expect(onSubmit).toHaveBeenCalledWith({
      methodType: 'cash',
      amountMinor: 3334,
      tenderedMinor: 5000,
      changeMinor: 1666,
    });
  });

  it('a short cash tender books only what was handed over and says what stays open', async () => {
    const onSubmit = vi.fn(async () => true);
    render({ remainingMinor: 350000, paymentsCount: 0, onSubmit });
    await tapDigits('200000');
    expect(host.textContent).toContain('Delimična uplata');
    await click(button('Naplati gotovinom'));
    expect(onSubmit).toHaveBeenCalledWith({
      methodType: 'cash',
      amountMinor: 200000,
      tenderedMinor: 200000,
      changeMinor: 0,
    });
  });

  it('keeps the cash button disabled until something is tendered', async () => {
    render({ remainingMinor: 12000, paymentsCount: 0, onSubmit: vi.fn(async () => true) });
    expect(button('Naplati gotovinom').disabled).toBe(true);
    await tapDigits('1');
    expect(button('Naplati gotovinom').disabled).toBe(false);
  });

  it('card payment builds its reference from the slip fields', async () => {
    const onSubmit = vi.fn(async () => true);
    render({ remainingMinor: 150000, paymentsCount: 0, onSubmit });
    await click(button('Kartica'));

    const [last4, auth] = [...host.querySelectorAll('input')];
    await act(async () => {
      setInputValue(last4, '4242');
      setInputValue(auth, 'ab12cd');
    });
    await click(button('Plaćeno na terminalu'));

    expect(onSubmit).toHaveBeenCalledWith({
      methodType: 'card',
      amountMinor: 150000,
      reference: 'kartica;last4=4242;auth=AB12CD',
    });
  });

  it('a custom amount above the debt is refused before it reaches the gateway', async () => {
    const onSubmit = vi.fn(async () => true);
    render({ remainingMinor: 5000, paymentsCount: 0, onSubmit });
    await click(button('Kartica'));
    await click(button('Drugi iznos'));
    await tapDigits('6000');
    expect(host.textContent).toContain(
      `Iznos je veći od preostalog duga (preostalo: ${formatMinor(5000, 'RSD')})`
    );
    expect(button('Plaćeno na terminalu').disabled).toBe(true);
  });

  it('blocked cash disables only cash — card stays payable', async () => {
    render({
      remainingMinor: 12000,
      paymentsCount: 0,
      cashBlocked: true,
      onSubmit: vi.fn(async () => true),
    });
    // Opens on card when cash is blocked.
    expect(button('Plaćeno na terminalu').disabled).toBe(false);
    await click(button('Gotovina'));
    await tapDigits('12000');
    expect(host.textContent).toContain('Nema otvorene smene — otvorite kasu');
    expect(button('Naplati gotovinom').disabled).toBe(true);
  });
});

/** React tracks input values itself; set through the native setter so onChange fires. */
function setInputValue(input: HTMLInputElement, value: string) {
  const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!;
  setter.call(input, value);
  input.dispatchEvent(new Event('input', { bubbles: true }));
}
