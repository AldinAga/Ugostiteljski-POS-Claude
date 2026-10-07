/**
 * Minimal ESC/POS byte-sequence generator.
 *
 * This is NOT a full driver for every printer brand — it implements the small, well-documented
 * subset of the Epson ESC/POS command set that essentially every thermal receipt printer (Epson,
 * Star in ESC/POS-emulation mode, generic Chinese 80mm/58mm printers, etc.) understands:
 *
 *   - ESC @        (0x1B 0x40)      initialize printer
 *   - ESC E n      (0x1B 0x45 n)    bold on/off
 *   - ESC a n      (0x1B 0x61 n)    text alignment (left/center/right)
 *   - GS !  n      (0x1D 0x21 n)    character size (normal / double height / double width / double both)
 *   - LF           (0x0A)           line feed
 *   - GS V n       (0x1D 0x56 n)    paper cut (full / partial)
 *   - ESC p m t1 t2(0x1B 0x70 ...)  cash drawer kick pulse
 *
 * Text is encoded in code page PC852 (Latin-2), selected with ESC t 18 right after ESC @ on every
 * job. PC852 is the single-byte table that holds the Serbian/Bosnian/Croatian letters (Č Ć Đ Š Ž);
 * the Latin-1 this used to send has none of them, so a receipt for "Karađorđeva šnicla" came out
 * garbled. Table 18 is PC852 on Epson and on the common ESC/POS clones (Xprinter, Rongta, HPRT).
 * Raster logo printing (GS v 0) is still out of scope.
 */

export const ESC = 0x1b;
export const GS = 0x1d;
export const LF = 0x0a;

/** Text alignment for ESC a n. */
export type Align = 'left' | 'center' | 'right';

/** Paper cut mode for GS V n. */
export type CutMode = 'full' | 'partial';

export const CMD = {
  /** ESC @ — reset the printer to its power-on default state. Always the first bytes of a job. */
  INIT: Buffer.from([ESC, 0x40]),
  /** ESC t 18 — select character code table PC852 (Latin-2). Sent after INIT, which resets it. */
  CODE_PAGE_PC852: Buffer.from([ESC, 0x74, 18]),
  /** ESC E 1 / ESC E 0 — bold emphasis on/off. */
  BOLD_ON: Buffer.from([ESC, 0x45, 0x01]),
  BOLD_OFF: Buffer.from([ESC, 0x45, 0x00]),
  /** ESC a n — 0 left, 1 center, 2 right. */
  ALIGN_LEFT: Buffer.from([ESC, 0x61, 0x00]),
  ALIGN_CENTER: Buffer.from([ESC, 0x61, 0x01]),
  ALIGN_RIGHT: Buffer.from([ESC, 0x61, 0x02]),
  /** GS ! n — character size. Bits 0-3 width magnification, bits 4-7 height magnification. */
  SIZE_NORMAL: Buffer.from([GS, 0x21, 0x00]),
  SIZE_DOUBLE_HEIGHT: Buffer.from([GS, 0x21, 0x01]),
  SIZE_DOUBLE_WIDTH: Buffer.from([GS, 0x21, 0x10]),
  SIZE_DOUBLE: Buffer.from([GS, 0x21, 0x11]),
  /** Line feed. */
  LF: Buffer.from([LF]),
  /** GS V n — 0 = full cut, 1 = partial cut. */
  CUT_FULL: Buffer.from([GS, 0x56, 0x00]),
  CUT_PARTIAL: Buffer.from([GS, 0x56, 0x01]),
  /** ESC p 0 25 250 — kick cash drawer connected to pin 2 (on 50ms, off 500ms, standard defaults). */
  DRAWER_KICK: Buffer.from([ESC, 0x70, 0x00, 0x19, 0xfa]),
} as const;

export function alignCommand(align: Align): Buffer {
  switch (align) {
    case 'center':
      return CMD.ALIGN_CENTER;
    case 'right':
      return CMD.ALIGN_RIGHT;
    default:
      return CMD.ALIGN_LEFT;
  }
}

export function cutCommand(mode: CutMode): Buffer {
  return mode === 'partial' ? CMD.CUT_PARTIAL : CMD.CUT_FULL;
}

/**
 * PC852 upper half: the character at index i is byte 0x80 + i. Generated from Python's cp852
 * codec rather than typed by hand, so a single wrong byte cannot hide in it.
 */
const PC852_HIGH =
  'ÇüéâäůćçłëŐőîŹÄĆÉĹĺôöĽľŚśÖÜŤťŁ×čáíóúĄąŽžĘę¬źČş«»░▒▓│┤ÁÂĚŞ╣║╗╝Żż┐└┴┬├─┼Ăă╚╔╩╦╠═╬¤đĐĎËďŇÍÎě┘┌█▄ŢŮ▀ÓßÔŃńňŠšŔÚŕŰýÝţ´\u00ad˝˛ˇ˘§÷¸°¨˙űŘř■\u00a0';

const PC852_BYTE = new Map<string, number>(
  Array.from(PC852_HIGH, (ch, i) => [ch, 0x80 + i] as [string, number])
);

/**
 * Characters PC852 lacks but that turn up in menu names and formatted amounts. Mapping them to
 * the nearest ASCII keeps the line readable instead of printing a wrong glyph.
 */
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

/** Encode text for a printer switched to PC852; anything unprintable becomes '?'. */
export function encodeText(text: string): Buffer {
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
  return Buffer.from(bytes);
}

export interface ReceiptLine {
  text: string;
  bold?: boolean;
  align?: Align;
  doubleSize?: boolean;
}

export interface ReceiptOptions {
  lines: ReceiptLine[];
  cut?: CutMode | 'none';
  openDrawer?: boolean;
}

/**
 * Compose a full receipt byte stream: INIT, then each line (with its formatting bytes wrapped
 * around the text and a trailing LF), then an optional cash-drawer kick and paper cut.
 */
export function buildReceipt(options: ReceiptOptions): Buffer {
  const parts: Buffer[] = [CMD.INIT, CMD.CODE_PAGE_PC852];
  let currentAlign: Align = 'left';

  for (const line of options.lines) {
    const align = line.align ?? 'left';
    if (align !== currentAlign) {
      parts.push(alignCommand(align));
      currentAlign = align;
    }
    if (line.doubleSize) parts.push(CMD.SIZE_DOUBLE);
    if (line.bold) parts.push(CMD.BOLD_ON);

    parts.push(encodeText(line.text));

    if (line.bold) parts.push(CMD.BOLD_OFF);
    if (line.doubleSize) parts.push(CMD.SIZE_NORMAL);

    parts.push(CMD.LF);
  }

  if (currentAlign !== 'left') {
    parts.push(CMD.ALIGN_LEFT);
  }

  if (options.openDrawer) {
    parts.push(CMD.DRAWER_KICK);
  }

  const cutMode = options.cut ?? 'full';
  if (cutMode !== 'none') {
    // Feed a couple of blank lines before cutting so the cut doesn't slice through content.
    parts.push(CMD.LF, CMD.LF);
    parts.push(cutCommand(cutMode));
  }

  return Buffer.concat(parts);
}

/** Character columns for a given paper width, using the common 12x24 (80mm) / 9x17 (58mm) fonts. */
export function columnsForPaperWidth(paperWidthMm: 58 | 80): number {
  return paperWidthMm === 58 ? 32 : 48;
}

/**
 * Render a simple internal-receipt-style document (title, item lines, total, footer) into a
 * ready-to-send ESC/POS byte stream. This is the "just enough" template for §15/§54 internal
 * receipts — richer layouts (columns, QR/barcode, rasterized logo) are future extensions.
 */
export interface InternalReceiptInput {
  title: string;
  lines: string[];
  totalLabel?: string;
  totalValue?: string;
  footer?: string;
  paperWidthMm?: 58 | 80;
}

export function renderInternalReceipt(input: InternalReceiptInput): Buffer {
  const receiptLines: ReceiptLine[] = [
    { text: input.title, bold: true, align: 'center', doubleSize: true },
  ];

  for (const line of input.lines) {
    receiptLines.push({ text: line, align: 'left' });
  }

  if (input.totalLabel !== undefined || input.totalValue !== undefined) {
    receiptLines.push({
      text: `${input.totalLabel ?? 'TOTAL'}: ${input.totalValue ?? ''}`.trim(),
      bold: true,
      align: 'right',
    });
  }

  if (input.footer) {
    receiptLines.push({ text: input.footer, align: 'center' });
  }

  return buildReceipt({ lines: receiptLines, cut: 'full' });
}
