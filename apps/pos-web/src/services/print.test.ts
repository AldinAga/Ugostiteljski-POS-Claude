import { beforeEach, describe, expect, it, vi } from 'vitest';
import { formatMinor } from '@/utils/money';

const getMock = vi.fn();
const postMock = vi.fn();

vi.mock('@/api/gatewayClient', () => ({
  gatewayClient: {
    get: (...args: unknown[]) => getMock(...args),
    post: (...args: unknown[]) => postMock(...args),
  },
}));

const {
  printReceipt,
  printPreBill,
  buildPreBillPayloadBase64,
  buildReceiptPayloadBase64,
  encodeTextBytes,
  getDefaultPrinterId,
  __resetPrinterCacheForTests,
} = await import('./print');

const printers = [
  {
    id: 'printer-kitchen',
    name: 'Kitchen',
    location_id: 'loc-1',
    connection_type: 'network',
    connection_target: '10.0.0.5:9100',
    paper_width: 80,
    is_default: 0,
    active: 1,
  },
  {
    id: 'printer-front',
    name: 'Front counter',
    location_id: 'loc-1',
    connection_type: 'network',
    connection_target: '10.0.0.6:9100',
    paper_width: 80,
    is_default: 1,
    active: 1,
  },
];

describe('print service', () => {
  beforeEach(() => {
    getMock.mockReset();
    postMock.mockReset();
    __resetPrinterCacheForTests();
  });

  describe('buildReceiptPayloadBase64: receipt kind', () => {
    const base = {
      orderId: 'order-1',
      items: [{ name: 'Espresso', quantity: 1, unitPriceMinor: 25000, lineTotalMinor: 25000 }],
      totalMinor: 25000,
      currency: 'RSD',
    };
    const has = (input: Parameters<typeof buildReceiptPayloadBase64>[0], text: string) =>
      Buffer.from(buildReceiptPayloadBase64(input), 'base64').includes(
        Buffer.from(encodeTextBytes(text))
      );

    it.each([
      ['training', 'PROBNI RAČUN - NIJE PRAVI FISKALNI'],
      ['non_fiscal', 'OVO NIJE FISKALNI RAČUN'],
    ] as const)('a %s receipt says so, at the top and at the foot', (receiptKind, words) => {
      const bytes = Buffer.from(buildReceiptPayloadBase64({ ...base, receiptKind }), 'base64');
      const needle = Buffer.from(encodeTextBytes(words));
      const first = bytes.indexOf(needle);
      expect(first).toBeGreaterThan(-1);
      expect(bytes.indexOf(needle, first + needle.length)).toBeGreaterThan(first); // twice
    });

    it('a fiscal or unspecified receipt carries no such banner', () => {
      for (const receiptKind of [undefined, 'fiscal' as const]) {
        expect(has({ ...base, receiptKind }, 'NIJE')).toBe(false);
      }
    });
  });

  describe('buildReceiptPayloadBase64', () => {
    it('encodes a valid base64 ESC/POS payload containing item names, total and timestamp', () => {
      const base64 = buildReceiptPayloadBase64({
        orderId: 'order-1',
        items: [{ name: 'Espresso', quantity: 2, unitPriceMinor: 25000, lineTotalMinor: 50000 }],
        totalMinor: 50000,
        currency: 'RSD',
        tenderedMinor: 60000,
        changeMinor: 10000,
      });

      expect(typeof base64).toBe('string');
      expect(base64.length).toBeGreaterThan(0);

      const decoded = Buffer.from(base64, 'base64');
      // ESC @ (init), then ESC t 18 selecting code table PC852.
      expect(decoded.subarray(0, 5)).toEqual(Buffer.from([0x1b, 0x40, 0x1b, 0x74, 0x12]));
      // GS V 0 (full cut) must be the last three bytes.
      expect(decoded.subarray(decoded.length - 3)).toEqual(Buffer.from([0x1d, 0x56, 0x00]));

      // 0xAC is Č in PC852.
      expect(decoded.includes(Buffer.from([0x52, 0x41, 0xac, 0x55, 0x4e]))).toBe(true);
      const text = decoded.toString('latin1');
      expect(text).toContain('Espresso');
      expect(text).toContain('UKUPNO');
      expect(text).toContain('Kusur');
    });

    it('prints Serbian letters in item names as PC852 bytes, not Latin-1', () => {
      const base64 = buildReceiptPayloadBase64({
        orderId: 'order-3',
        items: [
          {
            name: 'Karađorđeva šnicla',
            quantity: 1,
            unitPriceMinor: 115000,
            lineTotalMinor: 115000,
          },
          {
            name: 'Ćevapi, čorba, žele',
            quantity: 1,
            unitPriceMinor: 69000,
            lineTotalMinor: 69000,
          },
        ],
        totalMinor: 184000,
        currency: 'RSD',
      });
      const decoded = Buffer.from(base64, 'base64');
      expect(decoded.includes(Buffer.from(encodeTextBytes('1 x Karađorđeva šnicla')))).toBe(true);
      expect(encodeTextBytes('đ š Ć č ž')).toEqual([
        0xd0, 0x20, 0xe7, 0x20, 0x8f, 0x20, 0x9f, 0x20, 0xa7,
      ]);
      expect(decoded.includes(Buffer.from([0x8f]))).toBe(true); // Ć
      expect(decoded.includes(Buffer.from([0x9f]))).toBe(true); // č
      expect(decoded.includes(Buffer.from([0xa7]))).toBe(true); // ž
    });

    it('omits tendered/change lines when not provided (e.g. non-cash tender)', () => {
      const base64 = buildReceiptPayloadBase64({
        orderId: 'order-2',
        items: [{ name: 'Cola', quantity: 1, unitPriceMinor: 10000, lineTotalMinor: 10000 }],
        totalMinor: 10000,
        currency: 'RSD',
      });
      const text = Buffer.from(base64, 'base64').toString('latin1');
      expect(text).not.toContain('Primljeno');
      expect(text).not.toContain('Kusur');
    });
  });

  describe('pre-bill (predračun)', () => {
    const billInput = {
      orderId: 'order-1',
      items: [{ name: 'Šljivovica', quantity: 2, unitPriceMinor: 24000, lineTotalMinor: 48000 }],
      totalMinor: 48000,
      paidMinor: 0,
      remainingMinor: 48000,
      currency: 'RSD',
      tableLabel: 'Sto 4',
    };

    it('says in plain words that it is not a fiscal receipt and shows what is owed', () => {
      const decoded = Buffer.from(buildPreBillPayloadBase64(billInput), 'base64');
      // PC852 Č is 0xAC: PREDRAČUN and NIJE FISKALNI RAČUN must be encoded like the receipt's RAČUN.
      expect(decoded.includes(Buffer.from(encodeTextBytes('PREDRAČUN')))).toBe(true);
      expect(decoded.includes(Buffer.from(encodeTextBytes('NIJE FISKALNI RAČUN')))).toBe(true);
      const text = decoded.toString('latin1');
      expect(text).toContain('ZA NAPLATU');
      expect(text).toContain('Sto 4');
      expect(text).toContain('Fiskalni');
      // It is not the receipt: no tender, no change, and not titled "RAČUN" on its own.
      expect(text).not.toContain('Primljeno');
      expect(text).not.toContain('Kusur');
      expect(text).not.toContain('UKUPNO');
    });

    it('asks only for the remainder of a part-paid bill and shows what was paid', () => {
      const decoded = Buffer.from(
        buildPreBillPayloadBase64({ ...billInput, paidMinor: 20000, remainingMinor: 28000 }),
        'base64'
      );
      const has = (t: string) => decoded.includes(Buffer.from(encodeTextBytes(t)));
      expect(has('Plaćeno: ' + formatMinor(20000, 'RSD'))).toBe(true);
      expect(has('UKUPNO: ' + formatMinor(48000, 'RSD'))).toBe(true);
      expect(has('ZA NAPLATU: ' + formatMinor(28000, 'RSD'))).toBe(true);
      // Never the whole amount as owed again.
      expect(has('ZA NAPLATU: ' + formatMinor(48000, 'RSD'))).toBe(false);
    });

    it('prints no paid line when nothing was paid', () => {
      const decoded = Buffer.from(buildPreBillPayloadBase64(billInput), 'base64');
      expect(decoded.includes(Buffer.from(encodeTextBytes('Plaćeno')))).toBe(false);
      expect(
        decoded.includes(Buffer.from(encodeTextBytes('ZA NAPLATU: ' + formatMinor(48000, 'RSD'))))
      ).toBe(true);
    });

    it('posts a prebill job, never a receipt, with an id that fits the gateway cap', async () => {
      getMock.mockResolvedValueOnce({ printers });
      postMock.mockResolvedValue({
        job: {
          id: 'job-1',
          status: 'queued',
          document_type: 'prebill',
          document_id: 'x',
          printer_id: 'printer-front',
        },
      });
      const uuid = '123e4567-e89b-12d3-a456-426614174000';

      await printPreBill({ ...billInput, orderId: uuid, tenantId: 't-1', locationId: 'loc-1' });

      const [url, body] = postMock.mock.calls[0];
      expect(url).toBe('/print/jobs');
      expect(body.documentType).toBe('prebill');
      expect(body.documentType).not.toBe('receipt');
      expect(body.documentId.startsWith(`${uuid}:`)).toBe(true);
      expect(body.documentId.length).toBeLessThanOrEqual(64);
    });

    it('makes each press its own document, so a changed bill is printed again', async () => {
      vi.useFakeTimers();
      try {
        getMock.mockResolvedValueOnce({ printers });
        postMock.mockResolvedValue({ job: { id: 'j' } });
        vi.setSystemTime(new Date('2026-12-28T10:00:00Z'));
        await printPreBill(billInput);
        vi.setSystemTime(new Date('2026-12-28T10:05:00Z'));
        await printPreBill(billInput);
        expect(postMock.mock.calls[0][1].documentId).not.toBe(postMock.mock.calls[1][1].documentId);
      } finally {
        vi.useRealTimers();
      }
    });

    it('fails loudly when there is no printer, instead of pretending it printed', async () => {
      getMock.mockResolvedValueOnce({ printers: [] });
      await expect(printPreBill(billInput)).rejects.toThrow('Nema podrazumevanog štampača');
      expect(postMock).not.toHaveBeenCalled();
    });
  });

  describe('getDefaultPrinterId', () => {
    it('picks the active default printer for the given location', async () => {
      getMock.mockResolvedValueOnce({ printers });
      const printerId = await getDefaultPrinterId('loc-1');
      expect(printerId).toBe('printer-front');
      expect(getMock).toHaveBeenCalledWith('/printers');
    });

    it('caches the lookup so a second call does not re-fetch', async () => {
      getMock.mockResolvedValueOnce({ printers });
      await getDefaultPrinterId('loc-1');
      await getDefaultPrinterId('loc-1');
      expect(getMock).toHaveBeenCalledTimes(1);
    });
  });

  describe('printReceipt', () => {
    it('resolves the default printer and posts the job to /print/jobs', async () => {
      getMock.mockResolvedValueOnce({ printers });
      postMock.mockResolvedValueOnce({
        job: {
          id: 'job-1',
          status: 'queued',
          document_type: 'receipt',
          document_id: 'order-1',
          printer_id: 'printer-front',
        },
      });

      const job = await printReceipt({
        tenantId: 'tenant-1',
        locationId: 'loc-1',
        orderId: 'order-1',
        items: [{ name: 'Espresso', quantity: 1, unitPriceMinor: 25000, lineTotalMinor: 25000 }],
        totalMinor: 25000,
        currency: 'RSD',
        tenderedMinor: 30000,
        changeMinor: 5000,
        cashier: 'employee-1',
        requestedBy: 'employee-1',
      });

      expect(postMock).toHaveBeenCalledTimes(1);
      const [url, body] = postMock.mock.calls[0];
      expect(url).toBe('/print/jobs');
      expect(body).toMatchObject({
        tenantId: 'tenant-1',
        locationId: 'loc-1',
        documentType: 'receipt',
        documentId: 'order-1',
        printerId: 'printer-front',
        requestedBy: 'employee-1',
      });
      expect(typeof body.payload).toBe('string');
      expect(body.payload.length).toBeGreaterThan(0);

      expect(job.id).toBe('job-1');
      expect(job.status).toBe('queued');
    });

    it('throws when no active printer can be resolved for the location', async () => {
      getMock.mockResolvedValueOnce({ printers: [] });

      await expect(
        printReceipt({
          orderId: 'order-3',
          locationId: 'loc-unknown',
          items: [],
          totalMinor: 0,
          currency: 'RSD',
        })
      ).rejects.toThrow('podrazumevanog štampača');

      expect(postMock).not.toHaveBeenCalled();
    });
  });
});
