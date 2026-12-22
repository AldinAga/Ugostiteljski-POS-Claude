import { beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';

const api = vi.hoisted(() => ({ post: vi.fn() }));
vi.mock('@/api/client', () => ({ api, default: {} }));

import { ManagerPinDialog } from './ManagerPinDialog';
import { useKDSStore } from '@/stores/kdsStore';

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

  // The gateway's proxy, when the cloud is out of reach: @fastify/reply-from's error, serialised
  // by Fastify as { statusCode, code, error, message } (English).
  it.each([
    [503, 'FST_REPLY_FROM_SERVICE_UNAVAILABLE', 'Service Unavailable'],
    [504, 'FST_REPLY_FROM_GATEWAY_TIMEOUT', 'Gateway Timeout'],
    [502, 'FST_REPLY_FROM_BAD_GATEWAY', 'Bad Gateway'],
  ])(
    'a %i from the proxy says the cloud is out of reach, in Serbian',
    async (status, code, text) => {
      api.post.mockRejectedValue({
        response: { status, data: { statusCode: status, code, error: text, message: text } },
      });
      open();

      enter('1234');

      expect(await screen.findByRole('alert')).toHaveTextContent(
        'Nema veze sa oblakom. Provera PIN-a radi čim se internet vrati.'
      );
    }
  );

  it('a 401 without a code says the gateway is not linked', async () => {
    api.post.mockRejectedValue({
      response: {
        status: 401,
        data: { statusCode: 401, message: 'Invalid device credential', error: 'Unauthorized' },
      },
    });
    open();

    enter('1234');

    expect(await screen.findByRole('alert')).toHaveTextContent(
      'Gateway nije povezan sa oblakom. Obratite se menadžeru.'
    );
  });

  it('says the check could not be made when the request fails otherwise', async () => {
    api.post.mockRejectedValue(new Error('network'));
    open();

    enter('0000');

    expect(await screen.findByRole('alert')).toHaveTextContent('Provera PIN-a nije uspela');
  });

  it('a 402 says the licence is the problem and raises the screen banner, not "PIN check failed"', async () => {
    api.post.mockRejectedValue({
      response: { status: 402, data: { statusCode: 402, code: 'subscription_expired' } },
    });
    useKDSStore.setState({ licenceLocked: null });
    open();

    enter('1234');

    // A dialog cannot know whether the board is served: no promise of reading.
    expect(await screen.findByRole('alert')).toHaveTextContent(
      /^Licenca je istekla\. Obratite se podršci\.$/
    );
    expect(useKDSStore.getState().licenceLocked).toBe('expired');
  });

  it('cancels without sending anything', () => {
    const { onCancel } = open();
    fireEvent.click(screen.getByRole('button', { name: 'Otkaži' }));
    expect(onCancel).toHaveBeenCalled();
    expect(api.post).not.toHaveBeenCalled();
  });

  it('closes on Escape', () => {
    const { onCancel } = open();
    fireEvent.keyDown(screen.getByLabelText('PIN menadžera'), { key: 'Escape' });
    expect(onCancel).toHaveBeenCalledTimes(1);
  });

  it('returns focus to the element that opened it', () => {
    const opener = document.createElement('button');
    document.body.appendChild(opener);
    opener.focus();
    const { unmount } = render(
      <ManagerPinDialog title="Promeni stanicu" onAllowed={vi.fn()} onCancel={vi.fn()} />
    );
    expect(document.activeElement).toBe(screen.getByLabelText('PIN menadžera'));
    unmount();
    expect(document.activeElement).toBe(opener);
    opener.remove();
  });

  it('keeps Tab inside the dialog: last control wraps to first, Shift+Tab from first to last', () => {
    open();
    const first = screen.getByLabelText('PIN menadžera');
    const last = screen.getByRole('button', { name: 'Otkaži' });
    fireEvent.change(first, { target: { value: '1' } });
    const confirm = screen.getByRole('button', { name: 'Potvrdi' });
    confirm.focus();
    fireEvent.keyDown(confirm, { key: 'Tab' });
    expect(first).toHaveFocus();
    fireEvent.keyDown(first, { key: 'Tab', shiftKey: true });
    expect(confirm).toHaveFocus();
    expect(last).toBeInTheDocument();
  });
});
