import { describe, expect, it } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { useState } from 'react';
import { ConfirmDialog, useConfirm } from '../ConfirmDialog';

function Harness({ onAnswer }: { onAnswer: (a: boolean) => void }) {
  const { ask, dialog } = useConfirm();
  const [, setTick] = useState(0);
  return (
    <div>
      <button
        onClick={async () =>
          onAnswer(await ask({ title: 'Obrisati?', message: 'Stavka X', confirmLabel: 'Obriši' }))
        }
      >
        Otvori
      </button>
      <button onClick={() => setTick((t) => t + 1)}>Prerenderuj</button>
      {dialog}
    </div>
  );
}

describe('useConfirm / ConfirmDialog', () => {
  it('vraća true na potvrdu, false na Odustani i na Escape', async () => {
    const answers: boolean[] = [];
    render(<Harness onAnswer={(a) => answers.push(a)} />);

    fireEvent.click(screen.getByRole('button', { name: 'Otvori' }));
    fireEvent.click(screen.getByRole('button', { name: 'Obriši' }));
    await waitFor(() => expect(answers).toEqual([true]));
    expect(screen.queryByRole('alertdialog')).toBeNull();

    fireEvent.click(screen.getByRole('button', { name: 'Otvori' }));
    fireEvent.click(screen.getByRole('button', { name: 'Odustani' }));
    await waitFor(() => expect(answers).toEqual([true, false]));

    fireEvent.click(screen.getByRole('button', { name: 'Otvori' }));
    fireEvent.keyDown(document, { key: 'Escape' });
    await waitFor(() => expect(answers).toEqual([true, false, false]));
  });

  it('fokus ide na Odustani, prerenderovanje ga ne vraća, a zatvaranje vraća fokus na dugme koje otvara', async () => {
    render(<Harness onAnswer={() => {}} />);
    const opener = screen.getByRole('button', { name: 'Otvori' });
    opener.focus();
    fireEvent.click(opener);

    const cancel = screen.getByRole('button', { name: 'Odustani' });
    expect(document.activeElement).toBe(cancel);

    // Korisnik se prebacio na potvrdno dugme; prerender roditelja ne sme da mu ukrade fokus.
    const confirmBtn = screen.getByRole('button', { name: 'Obriši' });
    confirmBtn.focus();
    fireEvent.click(screen.getByRole('button', { name: 'Prerenderuj', hidden: true }));
    expect(document.activeElement).toBe(confirmBtn);

    fireEvent.click(cancel);
    await waitFor(() => expect(document.activeElement).toBe(opener));
  });

  it('Tab i Shift+Tab kruže unutar dijaloga', () => {
    render(<Harness onAnswer={() => {}} />);
    fireEvent.click(screen.getByRole('button', { name: 'Otvori' }));
    const cancel = screen.getByRole('button', { name: 'Odustani' });
    const confirmBtn = screen.getByRole('button', { name: 'Obriši' });

    confirmBtn.focus();
    fireEvent.keyDown(document, { key: 'Tab' });
    expect(document.activeElement).toBe(cancel);

    fireEvent.keyDown(document, { key: 'Tab', shiftKey: true });
    expect(document.activeElement).toBe(confirmBtn);
  });
});

describe('ConfirmDialog with an expired licence', () => {
  it('disables the confirm button, not the cancel button', async () => {
    const { setLicenceLocked } = await import('@/lib/licenceLock');
    const { act } = await import('@testing-library/react');
    act(() => setLicenceLocked(true));
    render(
      <ConfirmDialog
        title="t"
        message="m"
        confirmLabel="Obriši"
        onConfirm={() => {}}
        onCancel={() => {}}
      />
    );
    const ok = screen.getByRole('button', { name: 'Obriši' });
    expect((ok as HTMLButtonElement).disabled).toBe(true);
    expect(ok.getAttribute('aria-disabled')).toBe('true');
    expect((screen.getByRole('button', { name: 'Odustani' }) as HTMLButtonElement).disabled).toBe(
      false
    );
    act(() => setLicenceLocked(false));
  });
});
