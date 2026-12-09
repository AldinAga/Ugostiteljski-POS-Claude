import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { ProductImage } from './ProductImage';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let host: HTMLDivElement;
let root: Root;

async function render(src: string) {
  await act(async () => {
    root.render(<ProductImage src={src} />);
  });
}

describe('ProductImage', () => {
  beforeEach(() => {
    host = document.createElement('div');
    document.body.appendChild(host);
    root = createRoot(host);
  });

  afterEach(() => {
    act(() => root.unmount());
    host.remove();
    vi.unstubAllEnvs();
  });

  it('requests the photo under /kasa/ in the gateway build', async () => {
    vi.stubEnv('BASE_URL', '/kasa/');
    await render('/menu/omlet.webp');
    expect(host.querySelector('img')?.getAttribute('src')).toBe('/kasa/menu/omlet.webp');
  });

  it('keeps the stored path in the cloud-served build', async () => {
    vi.stubEnv('BASE_URL', '/');
    await render('/menu/omlet.webp');
    expect(host.querySelector('img')?.getAttribute('src')).toBe('/menu/omlet.webp');
  });

  it('keeps an absolute URL in the gateway build', async () => {
    vi.stubEnv('BASE_URL', '/kasa/');
    await render('https://cdn.example.com/omlet.webp');
    expect(host.querySelector('img')?.getAttribute('src')).toBe(
      'https://cdn.example.com/omlet.webp'
    );
  });
});
