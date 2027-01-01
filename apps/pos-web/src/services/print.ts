import { gatewayClient } from '@/api/gatewayClient';
import { formatMinor } from '@/utils/money';

/**
 * Minimal browser-side ESC/POS byte-sequence builder for the customer receipt.
 *
 * pos-web runs in the browser (no Node `Buffer`), so this is NOT a re-export of
 * apps/site-gateway/src/components/print/escpos.ts — that module is internal to the
 * site-gateway service and isn't published as a shared workspace package (no
 * `packages/*` wraps ESC/POS generation either, see repo `packages/` listing). This
 * file re-implements just the receipt subset of the same command set, using the exact
 * same byte values (ESC @ / ESC E n / ESC a n / GS V n / LF) so payloads stay
 * byte-compatible with what the gateway's print queue expects and already knows how
 * to send to a real thermal printer. If ESC/POS generation is ever extracted into a
 * shared `@pos/escpos` package, this file should import from it instead.
 */

const ESC = 0x1b;
const GS = 0x1d;
const LF = 0x0a;

const CMD = {
  /** ESC @ — reset the printer to its power-on default state. */
  INIT: [ESC, 0x40],
  /** ESC t 18 — character code table PC852 (Latin-2), which holds Č Ć Đ Š Ž. INIT resets it. */
  CODE_PAGE_PC852: [ESC, 0x74, 18],
  /** ESC E 1 / ESC E 0 — bold emphasis on/off. */
  BOLD_ON: [ESC, 0x45, 0x01],
  BOLD_OFF: [ESC, 0x45, 0x00],
  /** ESC a n — 0 left, 1 center, 2 right. */
  ALIGN_LEFT: [ESC, 0x61, 0x00],
  ALIGN_CENTER: [ESC, 0x61, 0x01],
  ALIGN_RIGHT: [ESC, 0x61, 0x02],
  LF: [LF],
  /** GS V 0 — full paper cut. */
  CUT_FULL: [GS, 0x56, 0x00],
} as const;

type Align = 'left' | 'center' | 'right';

interface ReceiptLine {
  text: string;
  bold?: boolean;
  align?: Align;
}

function alignCommand(align: Align): readonly number[] {
  switch (align) {
    case 'center':
      return CMD.ALIGN_CENTER;
    case 'right':
      return CMD.ALIGN_RIGHT;
    default:
      return CMD.ALIGN_LEFT;
  }
}

/**
 * PC852 upper half: the character at index i is byte 0x80 + i. Same table, generated from
 * Python's cp852 codec, as encodeText() in the gateway's escpos.ts; keep the two identical.
 */
const PC852_HIGH =
  'ÇüéâäůćçłëŐőîŹÄĆÉĹĺôöĽľŚśÖÜŤťŁ×čáíóúĄąŽžĘę¬źČş«»░▒▓│┤ÁÂĚŞ╣║╗╝Żż┐└┴┬├─┼Ăă╚╔╩╦╠═╬¤đĐĎËďŇÍÎě┘┌█▄ŢŮ▀ÓßÔŃńňŠšŔÚŕŰýÝţ´\u00ad˝˛ˇ˘§÷¸°¨˙űŘř■\u00a0';

const PC852_BYTE = new Map<string, number>(
  Array.from(PC852_HIGH, (ch, i) => [ch, 0x80 + i] as [string, number])
);

/** Characters PC852 lacks, printed as their nearest ASCII instead of a wrong glyph. */
const PRINT_FALLBACK: Record<string, string> = {
  '\u201e': '"',
  '\u201c': '"',
  '\u201d': '"',
  '\u2018': "'",
  '\u2019': "'",
  '\u201a': "'",
  '\u2013': '-',
  '\u2014': '-',
  '\u2212': '-',
  '\u2026': '...',
  '\u20ac': 'EUR',
  '\u202f': ' ',
  '\u2009': ' ',
  '\u2022': '*',
  '\u00b7': '.',
};

/**
 * Encode text for a printer switched to PC852 (see CMD.CODE_PAGE_PC852). Latin-1, used
 * before, has no Č Ć Đ Š Ž, so "Karađorđeva šnicla" printed garbled. Unknown characters
 * become '?'.
 */
export function encodeTextBytes(text: string): number[] {
  const bytes: number[] = [];
  for (const ch of text.normalize('NFC')) {
    const code = ch.codePointAt(0)!;
    if (code < 0x80) {
      bytes.push(code);
      continue;
    }
    const mapped = PC852_BYTE.get(ch);
    if (mapped !== undefined) {
      bytes.push(mapped);
      continue;
    }
    const fallback = PRINT_FALLBACK[ch];
    if (fallback !== undefined) {
      for (const c of fallback) bytes.push(c.charCodeAt(0));
      continue;
    }
    bytes.push(0x3f); // '?'
  }
  return bytes;
}

function buildReceiptBytes(lines: ReceiptLine[]): Uint8Array {
  const bytes: number[] = [...CMD.INIT, ...CMD.CODE_PAGE_PC852];
  let currentAlign: Align = 'left';

  for (const line of lines) {
    const align = line.align ?? 'left';
    if (align !== currentAlign) {
      bytes.push(...alignCommand(align));
      currentAlign = align;
    }
    if (line.bold) bytes.push(...CMD.BOLD_ON);
    bytes.push(...encodeTextBytes(line.text));
    if (line.bold) bytes.push(...CMD.BOLD_OFF);
    bytes.push(...CMD.LF);
  }

  if (currentAlign !== 'left') bytes.push(...CMD.ALIGN_LEFT);

  // Feed a couple of blank lines before cutting so the cut doesn't slice through content
  // (mirrors buildReceipt() in the gateway's escpos.ts).
  bytes.push(...CMD.LF, ...CMD.LF);
  bytes.push(...CMD.CUT_FULL);

  return Uint8Array.from(bytes);
}

/** btoa-based base64 encoding, chunked to avoid call-stack blowups on large byte arrays. */
function base64FromBytes(bytes: Uint8Array): string {
  let binary = '';
  const chunkSize = 0x8000;
  for (let i = 0; i < bytes.length; i += chunkSize) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunkSize));
  }
  return btoa(binary);
}

export interface PrintReceiptItem {
  name: string;
  quantity: number;
  unitPriceMinor: number;
  lineTotalMinor: number;
}

export interface EnqueueReceiptPrintInput {
  tenantId?: string;
  locationId?: string;
  orderId: string;
  items: PrintReceiptItem[];
  totalMinor: number;
  currency: string;
  /** Cash tendered, in minor units — omitted for non-cash tenders. */
  tenderedMinor?: number;
  /** Change given back, in minor units — omitted for non-cash tenders. */
  changeMinor?: number;
  cashier?: string;
  requestedBy?: string;
  /**
   * What the gateway says this document is. 'training' and 'non_fiscal' must say so in plain words
   * at the top and the foot, so they can never pass for the real fiscal receipt. Absent = fiscal.
   */
  receiptKind?: 'fiscal' | 'training' | 'non_fiscal';
}

/** The words a non-fiscal slip must carry: contract wording from the gateway. */
const NOT_FISCAL_BANNER: Record<'training' | 'non_fiscal', string> = {
  training: 'PROBNI RAČUN - NIJE PRAVI FISKALNI',
  non_fiscal: 'Ovo nije fiskalni račun',
};

function buildReceiptLines(input: EnqueueReceiptPrintInput): ReceiptLine[] {
  const notFiscal =
    input.receiptKind === 'training' || input.receiptKind === 'non_fiscal'
      ? NOT_FISCAL_BANNER[input.receiptKind]
      : null;
  const lines: ReceiptLine[] = [{ text: 'RAČUN', bold: true, align: 'center' }];
  if (notFiscal) lines.push({ text: notFiscal.toUpperCase(), bold: true, align: 'center' });

  for (const item of input.items) {
    lines.push({ text: `${item.quantity} x ${item.name}` });
    lines.push({
      text: `  ${formatMinor(item.unitPriceMinor, input.currency)}  =  ${formatMinor(item.lineTotalMinor, input.currency)}`,
      align: 'right',
    });
  }

  lines.push({
    text: `UKUPNO: ${formatMinor(input.totalMinor, input.currency)}`,
    bold: true,
    align: 'right',
  });

  if (input.tenderedMinor !== undefined) {
    lines.push({
      text: `Primljeno: ${formatMinor(input.tenderedMinor, input.currency)}`,
      align: 'right',
    });
  }
  if (input.changeMinor !== undefined) {
    lines.push({
      text: `Kusur: ${formatMinor(Math.max(input.changeMinor, 0), input.currency)}`,
      align: 'right',
    });
  }

  if (notFiscal) lines.push({ text: notFiscal.toUpperCase(), bold: true, align: 'center' });
  lines.push({ text: new Date().toLocaleString('sr-RS'), align: 'center' });

  return lines;
}

export interface EnqueuePreBillPrintInput {
  tenantId?: string;
  locationId?: string;
  orderId: string;
  /** The live lines of the open bill (voided ones are the caller's to leave out). */
  items: PrintReceiptItem[];
  /** The bill's total as the gateway holds it. */
  totalMinor: number;
  /** Captured payments so far, from the gateway's ledger (0 when nothing was paid). */
  paidMinor: number;
  /** What is still owed, from the gateway's ledger: the figure printed as ZA NAPLATU. */
  remainingMinor: number;
  currency: string;
  tableLabel?: string | null;
  requestedBy?: string;
}

/**
 * The pre-bill: what the guest owes so far. It is NOT a fiscal document and says so in its first
 * lines and again at the foot, so it cannot be mistaken for the receipt that follows payment. It
 * carries no tender, no change and no fiscal numbers, and printing it neither pays nor closes the bill.
 */
function buildPreBillLines(input: EnqueuePreBillPrintInput): ReceiptLine[] {
  const lines: ReceiptLine[] = [
    { text: 'PREDRAČUN', bold: true, align: 'center' },
    { text: 'NIJE FISKALNI RAČUN', bold: true, align: 'center' },
  ];
  if (input.tableLabel) lines.push({ text: input.tableLabel, align: 'center' });

  for (const item of input.items) {
    lines.push({ text: `${item.quantity} x ${item.name}` });
    lines.push({
      text: `  ${formatMinor(item.unitPriceMinor, input.currency)}  =  ${formatMinor(item.lineTotalMinor, input.currency)}`,
      align: 'right',
    });
  }

  // A part-paid bill must not ask for the whole amount again: show what was paid and only the rest
  // as owed. Both figures come from the gateway's ledger, never from the cart.
  if (input.paidMinor > 0) {
    lines.push({
      text: `UKUPNO: ${formatMinor(input.totalMinor, input.currency)}`,
      align: 'right',
    });
    lines.push({
      text: `Plaćeno: ${formatMinor(input.paidMinor, input.currency)}`,
      align: 'right',
    });
  }
  lines.push({
    text: `ZA NAPLATU: ${formatMinor(input.remainingMinor, input.currency)}`,
    bold: true,
    align: 'right',
  });
  lines.push({ text: 'Pregled zaduženja. Fiskalni račun sledi uz naplatu.', align: 'center' });
  lines.push({ text: new Date().toLocaleString('sr-RS'), align: 'center' });
  return lines;
}

/** Build the base64-encoded ESC/POS payload for a pre-bill. Exported for testing. */
export function buildPreBillPayloadBase64(input: EnqueuePreBillPrintInput): string {
  return base64FromBytes(buildReceiptBytes(buildPreBillLines(input)));
}

/** Build the base64-encoded ESC/POS payload for a customer receipt. Exported for testing. */
export function buildReceiptPayloadBase64(input: EnqueueReceiptPrintInput): string {
  return base64FromBytes(buildReceiptBytes(buildReceiptLines(input)));
}

export interface Printer {
  id: string;
  name: string;
  location_id: string;
  connection_type: string;
  connection_target: string;
  paper_width: number;
  is_default: number;
  active: number;
}

interface ListPrintersResponse {
  printers: Printer[];
}

// Simplification: pos-web has no printer-selection settings screen yet, so we resolve
// "the printer to print to" as the first active printer flagged is_default for the
// current location (falling back to any active default, then any active printer at
// all) via GET /printers, and cache the result for the life of the terminal session. A
// real multi-printer setup (e.g. separate kitchen/receipt printers, per-station
// selection) needs a proper settings UI — out of scope here.
let cachedDefaultPrinterId: string | null = null;
let inFlightPrintersRequest: Promise<Printer[]> | null = null;

async function fetchPrinters(): Promise<Printer[]> {
  if (!inFlightPrintersRequest) {
    inFlightPrintersRequest = gatewayClient
      .get<ListPrintersResponse>('/printers')
      .then((response) => response.printers)
      .catch((err) => {
        // Don't poison the cache with a failed lookup — allow the next call to retry.
        inFlightPrintersRequest = null;
        throw err;
      });
  }
  return inFlightPrintersRequest;
}

export async function getDefaultPrinterId(locationId: string): Promise<string | null> {
  if (cachedDefaultPrinterId) return cachedDefaultPrinterId;

  const printers = await fetchPrinters();
  const match =
    printers.find((p) => p.is_default && p.active && p.location_id === locationId) ??
    printers.find((p) => p.is_default && p.active) ??
    printers.find((p) => p.active) ??
    null;

  cachedDefaultPrinterId = match?.id ?? null;
  return cachedDefaultPrinterId;
}

/** Test-only escape hatch to reset the module-level printer cache between test cases. */
export function __resetPrinterCacheForTests(): void {
  cachedDefaultPrinterId = null;
  inFlightPrintersRequest = null;
}

export interface PrintJob {
  id: string;
  status: string;
  document_type: string;
  document_id: string;
  printer_id: string;
}

interface EnqueuePrintJobResponse {
  job: PrintJob;
}

/**
 * Enqueues a receipt print job on the local Site Gateway print queue. Fire-and-forget
 * from the terminal's perspective: the gateway's PrintQueueService handles retry/backoff
 * asynchronously and this call must never block or roll back an already-completed
 * payment — callers are responsible for treating it as best-effort, exactly like
 * issueFiscalInvoice() in ./fiscal.ts.
 */
export async function printReceipt(input: EnqueueReceiptPrintInput): Promise<PrintJob> {
  const printerId = await getDefaultPrinterId(input.locationId ?? '');
  if (!printerId) {
    throw new Error('Nema podrazumevanog štampača za ovu lokaciju.');
  }

  const payload = buildReceiptPayloadBase64(input);

  const response = await gatewayClient.post<EnqueuePrintJobResponse>('/print/jobs', {
    tenantId: input.tenantId,
    locationId: input.locationId,
    documentType: 'receipt',
    documentId: input.orderId,
    printerId,
    payload,
    requestedBy: input.requestedBy,
  });
  return response.job;
}

/**
 * Enqueues the non-fiscal pre-bill. Unlike printReceipt it never touches the payment or the
 * bill, and a failure is the caller's to show: a waiter who asked for a pre-bill must be told
 * when none came out. Each press is its own document: the gateway answers a repeated
 * (type, document) pair with the FIRST job, so a fixed id would print the old total again after
 * items were added.
 */
export async function printPreBill(input: EnqueuePreBillPrintInput): Promise<PrintJob> {
  const printerId = await getDefaultPrinterId(input.locationId ?? '');
  if (!printerId) {
    throw new Error('Nema podrazumevanog štampača za ovu lokaciju.');
  }

  const response = await gatewayClient.post<EnqueuePrintJobResponse>('/print/jobs', {
    tenantId: input.tenantId,
    locationId: input.locationId,
    documentType: 'prebill',
    // The route caps documentId at 64 characters: a uuid, ":pb:" and a base-36 time fit.
    documentId: `${input.orderId}:pb:${Date.now().toString(36)}`,
    printerId,
    payload: buildPreBillPayloadBase64(input),
    requestedBy: input.requestedBy,
  });
  return response.job;
}
