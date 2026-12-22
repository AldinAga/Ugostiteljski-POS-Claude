import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  REPAIR_NOTICE,
  handleDeviceRejection,
  DEVICE_PENDING_MESSAGE,
  isDevicePendingBody,
  isDeviceRejectionBody,
  takePairingNotice,
} from './deviceRejected';
import { readDeviceCredential, saveDeviceCredential } from './deviceCredential';

beforeEach(() => {
  localStorage.clear();
  sessionStorage.clear();
  saveDeviceCredential({ deviceId: 'dev-1', credential: 'c'.repeat(64), tenantId: 't-1' });
  // Already on the code screen, so the rejection does not try to navigate jsdom away.
  window.history.replaceState(null, '', '/login');
});

afterEach(() => {
  window.history.replaceState(null, '', '/');
  localStorage.clear();
});

describe('device rejection', () => {
  it('clears the credential on the codes that mean the screen is dead, by code only', () => {
    for (const body of [
      { error: { code: 'DEVICE_UNAUTHORIZED' } },
      { error: { code: 'TERMINAL_NOT_LINKED' } },
      { code: 'TERMINAL_REFUSED', message: 'Invalid device credential' },
    ]) {
      expect(isDeviceRejectionBody(body)).toBe(true);
    }
  });

  it('keeps the credential for a plain 401, a 503 without a code, or the old message text', () => {
    for (const body of [
      undefined,
      {},
      { message: 'Invalid device credential' },
      { statusCode: 503, message: 'Service Unavailable' },
      { error: { code: 'PIN_LOCKED' } },
    ]) {
      expect(isDeviceRejectionBody(body)).toBe(false);
    }
  });

  it('keeps the credential while an offline-added screen is still being linked (TERMINAL_PENDING)', () => {
    const body = {
      error: {
        code: 'TERMINAL_PENDING',
        message: 'Uređaj se još povezuje sa oblakom. Sačekajte malo.',
      },
    };
    expect(isDeviceRejectionBody(body)).toBe(false);
    expect(isDevicePendingBody(body)).toBe(true);
    expect(isDevicePendingBody({ error: { code: 'TERMINAL_NOT_LINKED' } })).toBe(false);
    expect(DEVICE_PENDING_MESSAGE).toBe('Uređaj se još povezuje sa oblakom. Sačekajte malo.');
  });

  it('also drops the saved boards, and only those', () => {
    localStorage.setItem('kds_board_cache:t-1:l1:s1', '{}');
    localStorage.setItem('till_other', 'keep');
    handleDeviceRejection({ error: { code: 'DEVICE_UNAUTHORIZED' } });
    expect(localStorage.getItem('kds_board_cache:t-1:l1:s1')).toBeNull();
    expect(localStorage.getItem('till_other')).toBe('keep');
  });

  it('drops the credential and leaves a notice for the code screen, once', () => {
    handleDeviceRejection({ error: { code: 'DEVICE_UNAUTHORIZED' } });
    expect(readDeviceCredential()).toBeNull();
    expect(takePairingNotice()).toBe(REPAIR_NOTICE);
    expect(takePairingNotice()).toBeNull();
  });

  it('shows the gateway wording when it has one that names no admin', () => {
    handleDeviceRejection({
      error: { code: 'TERMINAL_NOT_LINKED', message: 'Ovaj ekran nije povezan.' },
    });
    expect(takePairingNotice()).toBe('Ovaj ekran nije povezan.');
    sessionStorage.clear();
    handleDeviceRejection({
      error: { code: 'TERMINAL_NOT_LINKED', message: 'Idite na admin stranicu.' },
    });
    expect(takePairingNotice()).toBe(REPAIR_NOTICE);
  });

  it('sends a screen that is not on the code screen to it', () => {
    window.history.replaceState(null, '', '/dashboard');
    const assign = vi.fn();
    const original = window.location;
    Object.defineProperty(window, 'location', {
      configurable: true,
      value: {
        ...original,
        pathname: '/dashboard',
        set href(v: string) {
          assign(v);
        },
      },
    });
    try {
      handleDeviceRejection({ error: { code: 'DEVICE_UNAUTHORIZED' } });
    } finally {
      Object.defineProperty(window, 'location', { configurable: true, value: original });
    }
    expect(assign).toHaveBeenCalledWith('/login');
  });
});
