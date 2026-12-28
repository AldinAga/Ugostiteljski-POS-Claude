import { beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import StockCountScreen from '../StockCountScreen';
import { apiClient } from '@/api/client';
import type { StockCount } from '@/types';

// Errors that are NOT a licence refusal (402): each action shows its own Serbian sentence and
// never the raw server text. The 402 matrix lives in StockCount402.test.tsx.
vi.mock('@/api/client', () => ({
  apiClient: { get: vi.fn(), post: vi.fn(), put: vi.fn(), patch: vi.fn(), delete: vi.fn() },
}));

const get = apiClient.get as ReturnType<typeof vi.fn>;
const patch = apiClient.patch as ReturnType<typeof vi.fn>;
const post = apiClient.post as ReturnType<typeof vi.fn>;
const fail = (status: number, message: string) => Object.assign(new Error(message), { status });

const LINE = {
  id: 'l1',
  inventoryProductId: 'p1',
  systemQuantity: '5.000000',
  countedQuantity: '4.000000',
};

function setup(status: StockCount['status'], lines: unknown[] = [], readsFail = false) {
  if (readsFail) get.mockRejectedValue(fail(500, 'Internal Server Error'));
  else
    get.mockImplementation(async (url: string) =>
      url.startsWith('/inventory/stock-counts/')
        ? { id: 'c1', status, lines }
        : [
            {
              inventoryProductId: 'p1',
              name: 'Kafa',
              onHand: '5.000000', // equals the line's systemQuantity, else posting is blocked
            },
          ]
    );
  render(
    <QueryClientProvider
      client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}
    >
      <StockCountScreen
        tenantId="t1"
        count={{ id: 'c1', warehouseId: 'w1', status } as StockCount}
        warehouseName="Glavno"
        canEdit
        onBack={() => {}}
      />
    </QueryClientProvider>
  );
}

const alertText = async () => (await screen.findByRole('alert')).textContent ?? '';

beforeEach(() => {
  vi.clearAllMocks();
});

describe('stock count screen, errors that are not 402', () => {
  it.each([
    [400, 'Bad Request', /Količina nije ispravna/],
    [404, 'Not Found', /Popis nije pronađen/],
    [404, 'Product not found', /Artikal nije pronađen/],
    [409, 'Conflict', /Popis nije u toku/],
  ])('saving a line, %i %s', async (status, message, text) => {
    patch.mockRejectedValue(fail(status, message));
    setup('in_progress');
    const input = await screen.findByLabelText('Izbrojano: Kafa');
    fireEvent.change(input, { target: { value: '4' } });
    fireEvent.blur(input);
    const shown = await alertText();
    expect(shown).toMatch(text);
    expect(shown).not.toContain(message === 'Product not found' ? 'Product' : message);
  });

  it('saving a line, an unexplained 500 gives the retry sentence, not a bare status', async () => {
    patch.mockRejectedValue(new Error(''));
    setup('in_progress');
    const input = await screen.findByLabelText('Izbrojano: Kafa');
    fireEvent.change(input, { target: { value: '4' } });
    fireEvent.blur(input);
    expect(await alertText()).toBe('Radnja nije uspela. Pokušajte ponovo.');
  });

  it('finishing the count, 404 says the count is gone and the button stays usable', async () => {
    patch.mockRejectedValue(fail(404, 'Not Found'));
    setup('in_progress', [LINE]);
    const input = (await screen.findByLabelText('Izbrojano: Kafa')) as HTMLInputElement;
    await vi.waitFor(() => expect(input.value).toBe('4')); // the button is off until a line is saved
    fireEvent.click(screen.getByRole('button', { name: 'Završi popis' }));
    expect(await alertText()).toMatch(/Popis nije pronađen ili više nije u stanju/);
    const again = screen.getByRole('button', { name: 'Završi popis' }) as HTMLButtonElement;
    expect(again.disabled).toBe(false);
    expect(screen.getByText(/Status: U toku/)).toBeTruthy();
  });

  it('posting, a failure keeps the status "Završen" and shows the error once', async () => {
    post.mockRejectedValue(fail(409, 'Conflict'));
    patch.mockRejectedValue(fail(409, 'Conflict'));
    setup('completed', [LINE]);
    const input = (await screen.findByLabelText('Izbrojano: Kafa')) as HTMLInputElement;
    await vi.waitFor(() => expect(input.value).toBe('4'));
    fireEvent.click(screen.getByRole('button', { name: 'Proknjiži razliku' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Proknjiži' }));
    expect(await alertText()).toMatch(/Popis nije u toku/);
    expect(screen.getAllByRole('alert')).toHaveLength(1);
    expect(screen.queryByText(/Status: Proknjižen/)).toBeNull();
  });

  it('both reads failing show their own sentences and the table stays away', async () => {
    setup('in_progress', [], true);
    await vi.waitFor(() => expect(screen.getAllByRole('alert')).toHaveLength(2));
    const texts = screen.getAllByRole('alert').map((a) => a.textContent);
    expect(texts.join(' ')).toMatch(/Nije moguće učitati već unete količine/);
    expect(texts.join(' ')).toMatch(/Nije moguće učitati stanje zaliha/);
    expect(texts.join(' ')).not.toContain('Internal Server Error');
    expect(screen.queryByLabelText('Izbrojano: Kafa')).toBeNull();
  });
});
