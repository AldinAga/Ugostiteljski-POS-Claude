import { describe, expect, it } from 'vitest';
import {
  CMD,
  ESC,
  GS,
  alignCommand,
  buildReceipt,
  cutCommand,
  encodeText,
  renderInternalReceipt,
} from './escpos.js';

describe('ESC/POS command bytes', () => {
  it('INIT is ESC @ (0x1B 0x40)', () => {
    expect(CMD.INIT).toEqual(Buffer.from([0x1b, 0x40]));
    expect(ESC).toBe(0x1b);
  });

  it('BOLD_ON / BOLD_OFF are ESC E 1 / ESC E 0', () => {
    expect(CMD.BOLD_ON).toEqual(Buffer.from([0x1b, 0x45, 0x01]));
    expect(CMD.BOLD_OFF).toEqual(Buffer.from([0x1b, 0x45, 0x00]));
  });

  it('alignment commands are ESC a n', () => {
    expect(CMD.ALIGN_LEFT).toEqual(Buffer.from([0x1b, 0x61, 0x00]));
    expect(CMD.ALIGN_CENTER).toEqual(Buffer.from([0x1b, 0x61, 0x01]));
    expect(CMD.ALIGN_RIGHT).toEqual(Buffer.from([0x1b, 0x61, 0x02]));
    expect(alignCommand('left')).toEqual(CMD.ALIGN_LEFT);
    expect(alignCommand('center')).toEqual(CMD.ALIGN_CENTER);
    expect(alignCommand('right')).toEqual(CMD.ALIGN_RIGHT);
  });

  it('character size commands are GS ! n', () => {
    expect(GS).toBe(0x1d);
    expect(CMD.SIZE_NORMAL).toEqual(Buffer.from([0x1d, 0x21, 0x00]));
    expect(CMD.SIZE_DOUBLE_HEIGHT).toEqual(Buffer.from([0x1d, 0x21, 0x01]));
    expect(CMD.SIZE_DOUBLE_WIDTH).toEqual(Buffer.from([0x1d, 0x21, 0x10]));
    expect(CMD.SIZE_DOUBLE).toEqual(Buffer.from([0x1d, 0x21, 0x11]));
  });

  it('cut commands are GS V n (0 = full, 1 = partial)', () => {
    expect(CMD.CUT_FULL).toEqual(Buffer.from([0x1d, 0x56, 0x00]));
    expect(CMD.CUT_PARTIAL).toEqual(Buffer.from([0x1d, 0x56, 0x01]));
    expect(cutCommand('full')).toEqual(CMD.CUT_FULL);
    expect(cutCommand('partial')).toEqual(CMD.CUT_PARTIAL);
  });

  it('cash drawer kick is ESC p 0 25 250', () => {
    expect(CMD.DRAWER_KICK).toEqual(Buffer.from([0x1b, 0x70, 0x00, 0x19, 0xfa]));
  });

  it('LF is a single 0x0A byte', () => {
    expect(CMD.LF).toEqual(Buffer.from([0x0a]));
  });

  it('encodes text as Latin-1 bytes', () => {
    expect(encodeText('AB')).toEqual(Buffer.from([0x41, 0x42]));
    expect(encodeText('')).toEqual(Buffer.alloc(0));
  });
});

describe('buildReceipt', () => {
  it('produces INIT + plain line + LF + default full cut for a single unformatted line', () => {
    const result = buildReceipt({ lines: [{ text: 'HI' }] });

    const expected = Buffer.concat([
      Buffer.from([0x1b, 0x40]), // INIT
      Buffer.from('HI', 'latin1'),
      Buffer.from([0x0a]), // LF after the line
      Buffer.from([0x0a]), // blank feed line before cut
      Buffer.from([0x0a]), // blank feed line before cut
      Buffer.from([0x1d, 0x56, 0x00]), // full cut
    ]);

    expect(result).toEqual(expected);
  });

  it('wraps bold text with ESC E 1 / ESC E 0 around the encoded text', () => {
    const result = buildReceipt({ lines: [{ text: 'X', bold: true }], cut: 'none' });

    const expected = Buffer.concat([
      Buffer.from([0x1b, 0x40]),
      Buffer.from([0x1b, 0x45, 0x01]), // bold on
      Buffer.from('X', 'latin1'),
      Buffer.from([0x1b, 0x45, 0x00]), // bold off
      Buffer.from([0x0a]),
    ]);

    expect(result).toEqual(expected);
  });

  it('emits an alignment change only when alignment differs from the current one', () => {
    const result = buildReceipt({
      lines: [
        { text: 'A', align: 'center' },
        { text: 'B', align: 'center' },
        { text: 'C', align: 'right' },
      ],
      cut: 'none',
    });

    const expected = Buffer.concat([
      Buffer.from([0x1b, 0x40]),
      Buffer.from([0x1b, 0x61, 0x01]), // switch to center (once)
      Buffer.from('A', 'latin1'),
      Buffer.from([0x0a]),
      Buffer.from('B', 'latin1'), // no repeated align command
      Buffer.from([0x0a]),
      Buffer.from([0x1b, 0x61, 0x02]), // switch to right
      Buffer.from('C', 'latin1'),
      Buffer.from([0x0a]),
      Buffer.from([0x1b, 0x61, 0x00]), // reset to left at end since last align != left
    ]);

    expect(result).toEqual(expected);
  });

  it('wraps double-size text with GS ! 17 / GS ! 0 around the encoded text', () => {
    const result = buildReceipt({ lines: [{ text: 'Y', doubleSize: true }], cut: 'none' });

    const expected = Buffer.concat([
      Buffer.from([0x1b, 0x40]),
      Buffer.from([0x1d, 0x21, 0x11]), // double size on
      Buffer.from('Y', 'latin1'),
      Buffer.from([0x1d, 0x21, 0x00]), // size normal
      Buffer.from([0x0a]),
    ]);

    expect(result).toEqual(expected);
  });

  it('appends the cash drawer kick before the cut when openDrawer is set', () => {
    const result = buildReceipt({ lines: [{ text: 'Z' }], openDrawer: true, cut: 'partial' });

    const expected = Buffer.concat([
      Buffer.from([0x1b, 0x40]),
      Buffer.from('Z', 'latin1'),
      Buffer.from([0x0a]),
      Buffer.from([0x1b, 0x70, 0x00, 0x19, 0xfa]), // drawer kick
      Buffer.from([0x0a]),
      Buffer.from([0x0a]),
      Buffer.from([0x1d, 0x56, 0x01]), // partial cut
    ]);

    expect(result).toEqual(expected);
  });

  it('omits the cut sequence entirely when cut is "none"', () => {
    const result = buildReceipt({ lines: [{ text: 'Q' }], cut: 'none' });
    expect(result).toEqual(
      Buffer.concat([Buffer.from([0x1b, 0x40]), Buffer.from('Q', 'latin1'), Buffer.from([0x0a])])
    );
  });
});

describe('renderInternalReceipt', () => {
  it('produces a valid ESC/POS byte stream starting with INIT and ending with a full cut', () => {
    const bytes = renderInternalReceipt({
      title: 'INTERNI RACUN',
      lines: ['Stavka 1', 'Stavka 2'],
      totalLabel: 'UKUPNO',
      totalValue: '1000.00',
      footer: 'Hvala',
    });

    expect(bytes.subarray(0, 2)).toEqual(Buffer.from([0x1b, 0x40]));
    expect(bytes.subarray(bytes.length - 3)).toEqual(Buffer.from([0x1d, 0x56, 0x00]));

    // Title bold + double-size + centered bytes must appear right after INIT.
    const afterInit = bytes.subarray(2);
    expect(afterInit.subarray(0, 3)).toEqual(Buffer.from([0x1b, 0x61, 0x01])); // align center
  });
});
