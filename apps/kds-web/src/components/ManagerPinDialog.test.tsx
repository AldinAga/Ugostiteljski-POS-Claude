import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, renderHook, screen, waitFor } from '@testing-library/react';

const api = vi.hoisted(() => ({ post: vi.fn(), get: vi.fn() }));
vi.mock('@/api/client', () => ({ api, default: {} }));

import { ManagerPinDialog, PIN_LICENCE_EXPIRED_MESSAGE } from './ManagerPinDialog';
import { useKDSStore } from '@/stores/kdsStore';
import { useLicenceStatus } from '@/hooks/useLicenceStatus';
import {
  LICENCE_RECHECK_MIN_INTERVAL_MS,
  licenceLockMessage,
  licenceLockOf,
  type LicenceLock,
} from '@/utils/licenceLock';

beforeEach(() => {
  api.post.mockReset();
  api.get.mockReset();
});

// Only the performance.now spy; api's own mocks are reset above.
afterEach(() => vi.restoreAllMocks());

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

    // The PIN guards station change and unpairing, never finishing: it says so, and that reading
    // and finishing keep working, so the banner behind the dialog does not seem to contradict it.
    expect(await screen.findByRole('alert')).toHaveTextContent(
      /^Licenca je istekla, ova radnja nije moguća\. Pregled i završavanje postojećih narudžbi i dalje rade\.$/
    );
    expect(useKDSStore.getState().licenceLocked).toBe('expired');
  });

  it.each([
    [{ statusCode: 423, code: 'KDS_LICENCE_LOCKED', reasonCode: 'ENTITLEMENT_EXPIRED' }, 'blocked'],
    [{ statusCode: 423, error: 'Locked', reasonCode: 'ENTITLEMENT_EXPIRED' }, 'expired'],
    [{ statusCode: 423, error: 'Locked', reasonCode: 'ENTITLEMENT_MISSING' }, 'none'],
    [{ statusCode: 423, error: 'Locked', reasonCode: 'CLOCK_ROLLBACK' }, 'blocked'],
  ])(
    "a gateway 423 %j locks as %s like a board read, as the cloud's (no board read lifts it), and the status read lifts it",
    async (data, lock) => {
      const err = { response: { status: 423, data } };
      expect(licenceLockOf(err)).toBe(lock);
      api.post.mockRejectedValue(err);
      api.get.mockResolvedValue({ state: 'VALID', reason: null });
      useKDSStore.setState({
        licenceLocked: null,
        licenceLockFromGateway: false,
        licenceRecheckSeq: 0,
        licenceLockSeq: 0,
      });
      const { rerender } = renderHook(({ now }) => useLicenceStatus(now), {
        initialProps: { now: Date.now() },
      });
      await waitFor(() => expect(api.get).toHaveBeenCalledTimes(1)); // the mount read
      open();

      enter('1234');

      expect(await screen.findByRole('alert')).toHaveTextContent(
        lock === 'expired'
          ? PIN_LICENCE_EXPIRED_MESSAGE
          : licenceLockMessage(lock as LicenceLock, false)
      );
      const st = useKDSStore.getState();
      expect(st.licenceLocked).toBe(lock);
      // verify-manager-pin is not on the gateway's allowlist: its 423 is not the board's verdict.
      expect(st.licenceLockFromGateway).toBe(false);
      expect(st.licenceRecheckSeq).toBe(1);
      expect(st.licenceLockSeq).toBe(1);
      // Within 60 s of the mount read the recheck is debounced away...
      expect(api.get).toHaveBeenCalledTimes(1);
      // ...and past it the same 423 asks for exactly one more read.
      const later = performance.now() + LICENCE_RECHECK_MIN_INTERVAL_MS + 1;
      vi.spyOn(performance, 'now').mockReturnValue(later);
      enter('1234');
      await waitFor(() => expect(api.get).toHaveBeenCalledTimes(2));
      rerender({ now: Date.now() });
      // The cloud's VALID lifts it: nothing else would on a screen without a board read.
      await waitFor(() => expect(useKDSStore.getState().licenceLocked).toBeNull());
    }
  );

  it("a 423 under a gateway lock keeps the gateway's mark (only the board read lifts that one)", async () => {
    api.post.mockRejectedValue({
      response: { status: 423, data: { statusCode: 423, error: 'Locked' } },
    });
    useKDSStore.setState({ licenceLocked: 'blocked', licenceLockFromGateway: true });
    open();

    enter('1234');

    await screen.findByRole('alert');
    expect(useKDSStore.getState().licenceLocked).toBe('blocked');
    expect(useKDSStore.getState().licenceLockFromGateway).toBe(true);
  });

  it('a cloud 402 saying expired does not soften a gateway block (only a read lifts it)', async () => {
    api.post.mockRejectedValue({
      response: { status: 402, data: { statusCode: 402, code: 'subscription_expired' } },
    });
    useKDSStore.setState({ licenceLocked: 'blocked', licenceLockFromGateway: true });
    open();

    enter('1234');

    await screen.findByRole('alert');
    expect(useKDSStore.getState().licenceLocked).toBe('blocked');
    expect(useKDSStore.getState().licenceLockFromGateway).toBe(true);
  });

  it("a cloud 402 that blocks under a gateway lock takes the gateway's mark off", async () => {
    api.post.mockRejectedValue({
      response: { status: 402, data: { statusCode: 402, code: 'licence_blocked' } },
    });
    useKDSStore.setState({ licenceLocked: 'blocked', licenceLockFromGateway: true });
    open();

    enter('1234');

    await screen.findByRole('alert');
    expect(useKDSStore.getState().licenceLocked).toBe('blocked');
    expect(useKDSStore.getState().licenceLockFromGateway).toBe(false);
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
