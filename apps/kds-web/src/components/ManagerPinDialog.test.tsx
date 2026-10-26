import { beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';

const api = vi.hoisted(() => ({ post: vi.fn() }));
vi.mock('@/api/client', () => ({ api, default: {} }));

import { ManagerPinDialog } from './ManagerPinDialog';

beforeEach(() => {
  api.post.mockReset();
});

function open(onAllowed = vi.fn(), onCancel = vi.fn()) {
  render(<ManagerPinDialog title="Promeni stanicu" onAllowed={onAllowed} onCancel={onCancel} />);
  return { onAllowed, onCancel };
}

function enter(pin: string) {
  fireEvent.change(screen.getByLabelText('PIN menadžera'), { target: { value: pin } });
  fireEvent.click(screen.getByRole('button', { name: 'Potvrdi' }));
}

describe('ManagerPinDialog', () => {
  it('manager PIN posts to verify-manager-pin, and a refusal shows the Serbian copy', async () => {
    api.post.mockResolvedValue({ allowed: false });
    const { onAllowed } = open();

    enter('1234');

    await waitFor(() =>
      expect(api.post).toHaveBeenCalledWith('/employees/verify-manager-pin', { pin: '1234' })
    );
    expect(await screen.findByRole('alert')).toHaveTextContent(
      'Ovaj PIN nema dozvolu za ovu radnju.'
    );
    expect(onAllowed).not.toHaveBeenCalled();
  });

  it('lets the action through when the PIN is allowed', async () => {
    api.post.mockResolvedValue({ allowed: true });
    const { onAllowed } = open();

    enter('4321');

    await waitFor(() => expect(onAllowed).toHaveBeenCalledTimes(1));
    expect(api.post).toHaveBeenCalledTimes(1);
  });

  it('shows the server wording when the terminal is locked after wrong PINs', async () => {
    api.post.mockRejectedValue({
      response: { status: 429, data: { code: 'PIN_LOCKED', message: 'Sačekajte 2 minuta.' } },
    });
    open();

    enter('0000');

    expect(await screen.findByRole('alert')).toHaveTextContent('Sačekajte 2 minuta.');
  });

  it('says the check could not be made when the request fails otherwise', async () => {
    api.post.mockRejectedValue(new Error('network'));
    open();

    enter('0000');

    expect(await screen.findByRole('alert')).toHaveTextContent('Provera PIN-a nije uspela');
  });

  it('cancels without sending anything', () => {
    const { onCancel } = open();
    fireEvent.click(screen.getByRole('button', { name: 'Otkaži' }));
    expect(onCancel).toHaveBeenCalled();
    expect(api.post).not.toHaveBeenCalled();
  });
});
