import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import type { VenueTable } from '@/types';

const updateMutate = vi.fn((_vars: unknown, opts?: { onSettled?: () => void }) =>
  opts?.onSettled?.()
);
const updateMutateAsync = vi.fn().mockResolvedValue({});
let canManage = true;
let tables: VenueTable[] = [];

vi.mock('@/stores/auth-store', () => ({
  useAuthStore: (selector: (s: unknown) => unknown) =>
    selector({ user: { tenantId: 'tenant-1', permissions: ['*'] } }),
}));
vi.mock('@/components/PermissionGate', () => ({ usePermission: () => canManage }));
vi.mock('@/hooks', () => ({
  useLocations: () => ({ isLoading: false, data: [{ id: 'loc-1', name: 'Pazarište' }] }),
  useAreas: () => ({ isLoading: false, data: [{ id: 'area-1', name: 'Sala' }] }),
  useTables: () => ({ isLoading: false, isError: false, data: tables }),
  useCreateTable: () => ({ mutateAsync: vi.fn().mockResolvedValue({}) }),
  useUpdateTable: () => ({ mutate: updateMutate, mutateAsync: updateMutateAsync }),
  useDeactivateTable: () => ({ mutateAsync: vi.fn() }),
}));

import TablesLayoutPage from '../page';

const baseTable = (over: Partial<VenueTable> = {}): VenueTable => ({
  id: 't1',
  areaId: 'area-1',
  number: 5,
  name: 'Terasa',
  capacity: 4,
  status: 'available',
  position: { x: 300, y: 200 },
  settings: { shape: 'rectangle', extra: { keep: true } },
  isActive: true,
  ...over,
});

// The canvas is laid out as 1000 x 620 CSS px at the origin, so a pointer's clientX/Y IS its
// logical canvas coordinate and the tests can talk in canvas units.
beforeEach(() => {
  canManage = true;
  tables = [baseTable()];
  updateMutate.mockClear();
  updateMutateAsync.mockClear();
  vi.spyOn(Element.prototype, 'getBoundingClientRect').mockReturnValue({
    x: 0,
    y: 0,
    left: 0,
    top: 0,
    right: 1000,
    bottom: 620,
    width: 1000,
    height: 620,
    toJSON: () => ({}),
  });
  HTMLElement.prototype.setPointerCapture = vi.fn();
  HTMLElement.prototype.releasePointerCapture = vi.fn();
});
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

function pointer(el: Element, type: string, x: number, y: number) {
  fireEvent(el, new MouseEvent(type, { bubbles: true, clientX: x, clientY: y }));
}

/** A click on the table token: pointer down + up in the same spot opens the edit dialog. */
function openDialog() {
  const token = screen.getByRole('button', { name: /^5/ });
  pointer(token, 'pointerdown', 300, 200);
  pointer(token, 'pointerup', 300, 200);
}

async function submitDialog() {
  await act(async () => {
    fireEvent.click(screen.getByRole('button', { name: 'Sačuvaj' }));
  });
}

describe('table name in the editor', () => {
  it('shows the name under the token, always, with the full name in a title', () => {
    tables = [baseTable({ name: 'Terasa kod fontane' })];
    render(<TablesLayoutPage />);
    const label = screen.getByText('Terasa kod fontane');
    expect(label.getAttribute('title')).toBe('Terasa kod fontane');
    expect(label.className).not.toMatch(/opacity-0|hidden/);
  });

  it('keeps the name inside the canvas: room is capped at twice the distance to the nearer edge', () => {
    tables = [baseTable({ position: { x: 100, y: 200 } })]; // 10% from the left edge
    render(<TablesLayoutPage />);
    expect(screen.getByText('Terasa').style.maxWidth).toBe('max(100%, 20cqw)');
  });

  it('gives a table away from every edge and neighbour the widest room (40% of the canvas)', () => {
    render(<TablesLayoutPage />); // x = 300 of 1000 -> 2 * 30% = 60% > 40%
    expect(screen.getByText('Terasa').style.maxWidth).toBe('max(100%, 40cqw)');
  });

  it('falls back to "Sto N" when the table has no name', () => {
    tables = [baseTable({ name: null })];
    render(<TablesLayoutPage />);
    expect(screen.getByTitle('Sto 5')).toBeTruthy();
  });

  it('sends name: null when the Naziv field is cleared', async () => {
    render(<TablesLayoutPage />);
    openDialog();
    fireEvent.change(screen.getByLabelText(/Naziv/), { target: { value: '' } });
    await submitDialog();

    expect(updateMutateAsync).toHaveBeenCalledTimes(1);
    const { id, data } = updateMutateAsync.mock.calls[0][0];
    expect(id).toBe('t1');
    expect(data.name).toBeNull();
  });

  it('sends a blank-only name as null too', async () => {
    render(<TablesLayoutPage />);
    openDialog();
    fireEvent.change(screen.getByLabelText(/Naziv/), { target: { value: '   ' } });
    await submitDialog();
    expect(updateMutateAsync.mock.calls[0][0].data.name).toBeNull();
  });

  it('still sends a trimmed name when one is typed', async () => {
    render(<TablesLayoutPage />);
    openDialog();
    fireEvent.change(screen.getByLabelText(/Naziv/), { target: { value: ' Bašta ' } });
    await submitDialog();
    expect(updateMutateAsync.mock.calls[0][0].data.name).toBe('Bašta');
  });

  it('caps the name field at 100 characters', () => {
    render(<TablesLayoutPage />);
    openDialog();
    expect(screen.getByLabelText(/Naziv/).getAttribute('maxlength')).toBe('100');
  });
});

describe('table size fields in the dialog', () => {
  it('shows Širina and Visina for a rectangle, prefilled with the default size', () => {
    render(<TablesLayoutPage />);
    openDialog();
    expect((screen.getByLabelText('Širina') as HTMLInputElement).value).toBe('128');
    expect((screen.getByLabelText('Visina') as HTMLInputElement).value).toBe('64');
    expect(screen.queryByLabelText('Prečnik')).toBeNull();
  });

  it('saves settings.size and keeps the table’s other settings keys', async () => {
    render(<TablesLayoutPage />);
    openDialog();
    fireEvent.change(screen.getByLabelText('Širina'), { target: { value: '200' } });
    fireEvent.change(screen.getByLabelText('Visina'), { target: { value: '100' } });
    await submitDialog();

    expect(updateMutateAsync.mock.calls[0][0].data.settings).toEqual({
      shape: 'rectangle',
      extra: { keep: true },
      size: { w: 200, h: 100 },
    });
  });

  it('does not invent a size for a table whose size fields were left alone', async () => {
    render(<TablesLayoutPage />);
    openDialog();
    await submitDialog();
    expect(updateMutateAsync.mock.calls[0][0].data.settings).not.toHaveProperty('size');
  });

  it('shows a single Prečnik field for a round table and saves w === h', async () => {
    tables = [baseTable({ settings: { shape: 'round' } })];
    render(<TablesLayoutPage />);
    openDialog();
    expect(screen.queryByLabelText('Širina')).toBeNull();
    expect(screen.queryByLabelText('Visina')).toBeNull();
    fireEvent.change(screen.getByLabelText('Prečnik'), { target: { value: '120' } });
    await submitDialog();
    expect(updateMutateAsync.mock.calls[0][0].data.settings.size).toEqual({ w: 120, h: 120 });
  });

  it('switches to one Prečnik field when the shape is changed to round', () => {
    render(<TablesLayoutPage />);
    openDialog();
    fireEvent.click(screen.getByRole('button', { name: /Okrugli/ }));
    expect(screen.getByLabelText('Prečnik')).toBeTruthy();
    expect(screen.queryByLabelText('Širina')).toBeNull();
  });

  it('refuses an out-of-range size with a Serbian message and does not call the API', async () => {
    render(<TablesLayoutPage />);
    openDialog();
    fireEvent.change(screen.getByLabelText('Širina'), { target: { value: '9999' } });
    await submitDialog();
    expect(screen.getByRole('alert').textContent).toMatch(/Širina mora biti između/);
    expect(updateMutateAsync).not.toHaveBeenCalled();
  });
});

describe('resize handle', () => {
  const selectTable = () =>
    pointer(screen.getByRole('button', { name: /^5/ }), 'pointerdown', 300, 200);

  it('is only offered to someone allowed to manage tables', () => {
    canManage = false;
    render(<TablesLayoutPage />);
    expect(screen.queryByTestId('resize-handle')).toBeNull();
  });

  it('appears on the selected table only', () => {
    render(<TablesLayoutPage />);
    expect(screen.queryByTestId('resize-handle')).toBeNull();
    selectTable();
    expect(screen.getByTestId('resize-handle')).toBeTruthy();
  });

  it('dragging it changes the size live and saves once on release, without moving the table', () => {
    render(<TablesLayoutPage />);
    selectTable();
    const handle = screen.getByTestId('resize-handle');
    const token = screen.getByRole('button', { name: /^5/ });

    // Table is centred on (300, 200) and 128 x 64 by default: its bottom-right corner is at
    // (364, 232). Dragging that corner to (400, 250) makes it 200 x 100 around the same centre.
    pointer(handle, 'pointerdown', 364, 232);
    pointer(handle, 'pointermove', 400, 250);
    expect(token.parentElement!.style.width).toBe('20%'); // 200 / 1000
    expect(updateMutate).not.toHaveBeenCalled(); // live only, saved on release
    pointer(handle, 'pointerup', 400, 250);

    expect(updateMutate).toHaveBeenCalledTimes(1);
    const { id, data } = updateMutate.mock.calls[0][0] as { id: string; data: Record<string, any> };
    expect(id).toBe('t1');
    expect(data.settings).toEqual({
      shape: 'rectangle',
      extra: { keep: true },
      size: { w: 200, h: 100 },
    });
    // A resize must never double as a move.
    expect(data).not.toHaveProperty('position');
  });

  it('does not open the edit dialog or start a move when released', () => {
    render(<TablesLayoutPage />);
    selectTable();
    const handle = screen.getByTestId('resize-handle');
    pointer(handle, 'pointerdown', 364, 232);
    pointer(handle, 'pointermove', 400, 250);
    pointer(handle, 'pointerup', 400, 250);
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(updateMutate.mock.calls.every(([v]) => !('position' in (v as any).data))).toBe(true);
  });

  it('keeps the drag inside the 0.5x to 3x bounds', () => {
    render(<TablesLayoutPage />);
    selectTable();
    const handle = screen.getByTestId('resize-handle');
    pointer(handle, 'pointerdown', 364, 232);
    pointer(handle, 'pointermove', 900, 600);
    pointer(handle, 'pointerup', 900, 600);
    expect((updateMutate.mock.calls[0][0] as any).data.settings.size).toEqual({ w: 384, h: 192 });
  });

  it('keeps a round table round while dragging', () => {
    tables = [baseTable({ settings: { shape: 'round' } })];
    render(<TablesLayoutPage />);
    selectTable();
    const handle = screen.getByTestId('resize-handle');
    // 84 round => corner of the bounding box at (342, 242).
    pointer(handle, 'pointerdown', 342, 242);
    pointer(handle, 'pointermove', 400, 230);
    pointer(handle, 'pointerup', 400, 230);
    const size = (updateMutate.mock.calls[0][0] as any).data.settings.size;
    expect(size.w).toBe(size.h);
    expect(size.w).toBeGreaterThan(84);
  });

  it('a tap on the handle that changes nothing saves nothing', () => {
    render(<TablesLayoutPage />);
    selectTable();
    const handle = screen.getByTestId('resize-handle');
    pointer(handle, 'pointerdown', 364, 232);
    pointer(handle, 'pointerup', 364, 232);
    expect(updateMutate).not.toHaveBeenCalled();
  });

  it('can be driven from the keyboard: Shift+arrows resize, saving when the key is released', () => {
    render(<TablesLayoutPage />);
    selectTable();
    const handle = screen.getByTestId('resize-handle');
    fireEvent.keyDown(handle, { key: 'ArrowRight', shiftKey: true });
    fireEvent.keyDown(handle, { key: 'ArrowDown', shiftKey: true });
    expect(updateMutate).not.toHaveBeenCalled();
    fireEvent.keyUp(handle, { key: 'ArrowDown', shiftKey: true });
    expect(updateMutate).toHaveBeenCalledTimes(1);
    const data = (updateMutate.mock.calls[0][0] as any).data;
    expect(data.settings.size).toEqual({ w: 144, h: 80 });
    expect(data).not.toHaveProperty('position');
  });

  it('plain arrows on the handle do not resize (they must not fight page scrolling)', () => {
    render(<TablesLayoutPage />);
    selectTable();
    const handle = screen.getByTestId('resize-handle');
    fireEvent.keyDown(handle, { key: 'ArrowRight' });
    fireEvent.keyUp(handle, { key: 'ArrowRight' });
    expect(updateMutate).not.toHaveBeenCalled();
  });

  it('does not jump on the first move: the corner stays under the pointer offset it was grabbed at', () => {
    render(<TablesLayoutPage />);
    selectTable();
    const handle = screen.getByTestId('resize-handle');
    // Grabbed 6px right and 4px below the corner (364, 232); a move of +30/+16 from there
    // must grow the table by exactly 2 x that, not by 2 x (distance from the centre).
    pointer(handle, 'pointerdown', 370, 236);
    pointer(handle, 'pointermove', 400, 252);
    pointer(handle, 'pointerup', 400, 252);
    expect((updateMutate.mock.calls[0][0] as any).data.settings.size).toEqual({
      w: 128 + 60,
      h: 64 + 32,
    });
  });

  it('a move event with no movement leaves the size exactly as it was', () => {
    render(<TablesLayoutPage />);
    selectTable();
    const handle = screen.getByTestId('resize-handle');
    pointer(handle, 'pointerdown', 370, 236);
    pointer(handle, 'pointermove', 370, 236);
    expect(screen.getByRole('button', { name: /^5/ }).parentElement!.style.width).toBe('12.8%');
  });

  it.each(['pointercancel', 'lostpointercapture'])(
    'reverts cleanly and saves nothing when the gesture ends with %s',
    (type) => {
      render(<TablesLayoutPage />);
      selectTable();
      const handle = screen.getByTestId('resize-handle');
      const box = screen.getByRole('button', { name: /^5/ }).parentElement!;
      pointer(handle, 'pointerdown', 364, 232);
      pointer(handle, 'pointermove', 400, 250);
      expect(box.style.width).toBe('20%'); // live size is showing
      fireEvent(handle, new Event(type, { bubbles: true }));
      expect(box.style.width).toBe('12.8%'); // back to the stored size
      expect(updateMutate).not.toHaveBeenCalled();
      // A late pointerup for the dead gesture must not resurrect and save it.
      pointer(handle, 'pointerup', 400, 250);
      expect(updateMutate).not.toHaveBeenCalled();
    }
  );

  it('a normal release is not mistaken for a cancel (lostpointercapture follows pointerup)', () => {
    render(<TablesLayoutPage />);
    selectTable();
    const handle = screen.getByTestId('resize-handle');
    pointer(handle, 'pointerdown', 364, 232);
    pointer(handle, 'pointermove', 400, 250);
    pointer(handle, 'pointerup', 400, 250);
    fireEvent(handle, new Event('lostpointercapture', { bubbles: true }));
    // The save went out; the stray lostpointercapture did not cancel it.
    expect(updateMutate).toHaveBeenCalledTimes(1);
  });

  it('has a 44px hit area on coarse pointers around the 20px drawn handle', () => {
    render(<TablesLayoutPage />);
    selectTable();
    const handle = screen.getByTestId('resize-handle');
    expect(handle.className).toContain('[@media(pointer:coarse)]:h-11');
    expect(handle.className).toContain('[@media(pointer:coarse)]:w-11');
    // The visible square is a child, so the enlarged hit area stays transparent.
    expect(handle.querySelector('span')!.className).toContain('border-primary-500');
  });

  it('keeps the newest live size when an earlier save settles after more keys were pressed', () => {
    let settle: (() => void) | undefined;
    updateMutate.mockImplementationOnce((_vars, opts) => {
      settle = opts?.onSettled;
    });
    render(<TablesLayoutPage />);
    selectTable();
    const handle = screen.getByTestId('resize-handle');
    const box = screen.getByRole('button', { name: /^5/ }).parentElement!;
    fireEvent.keyDown(handle, { key: 'ArrowRight', shiftKey: true });
    fireEvent.keyUp(handle, { key: 'ArrowRight', shiftKey: true }); // saves 144 x 64
    fireEvent.keyDown(handle, { key: 'ArrowRight', shiftKey: true }); // now 160 x 64, unsaved
    expect(box.style.width).toBe('16%');
    act(() => settle!());
    expect(box.style.width).toBe('16%'); // not flicked back to the stale 14.4% / 12.8%
    fireEvent.keyUp(handle, { key: 'ArrowRight', shiftKey: true });
    expect((updateMutate.mock.calls[1][0] as any).data.settings.size).toEqual({ w: 160, h: 64 });
  });

  it('drops the live size once the save settles with nothing newer', () => {
    let settle: (() => void) | undefined;
    updateMutate.mockImplementationOnce((_vars, opts) => {
      settle = opts?.onSettled;
    });
    render(<TablesLayoutPage />);
    selectTable();
    const handle = screen.getByTestId('resize-handle');
    fireEvent.keyDown(handle, { key: 'ArrowRight', shiftKey: true });
    fireEvent.keyUp(handle, { key: 'ArrowRight', shiftKey: true });
    act(() => settle!());
    // The mocked query still returns the old table, so the box is back at the stored width.
    expect(screen.getByRole('button', { name: /^5/ }).parentElement!.style.width).toBe('12.8%');
  });

  it('keeps tokens at least 48px, like the POS', () => {
    render(<TablesLayoutPage />);
    const box = screen.getByRole('button', { name: /^5/ }).parentElement!;
    expect(box.style.minWidth).toBe('48px');
    expect(box.style.minHeight).toBe('48px');
  });

  it('renders each token at its stored size, as a share of the canvas', () => {
    tables = [baseTable({ settings: { shape: 'square', size: { w: 168, h: 124 } } })];
    render(<TablesLayoutPage />);
    const box = screen.getByRole('button', { name: /^5/ }).parentElement!;
    expect(box.style.width).toBe('16.8%');
    expect(box.style.height).toBe('20%'); // 124 / 620
  });
});
