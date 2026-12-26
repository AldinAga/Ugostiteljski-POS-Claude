/**
 * Proizvod -> "Ishod robe pri stornu": the real form and apiClient against the catalog DTO
 * (CreateProductDto / UpdateProductDto: refundDisposition = written_off | restocked; POST creates,
 * PUT /catalog/products/:id updates).
 */
import { expect, productRow, test, useTheme, type Theme } from '../fixtures/backend';

for (const theme of ['light', 'dark'] as Theme[]) {
  test(`novi artikl: izabran "Nazad na zalihu" ide u POST kao restocked (${theme} tema)`, async ({
    page,
    backend,
  }) => {
    await useTheme(page, theme);
    await page.goto('/catalog');
    await page.getByRole('button', { name: /Novi proizvod/ }).click();
    await page.getByLabel('Naziv').fill('Čips');
    await page.getByLabel(/^Cena/).fill('3');
    await expect(page.getByRole('radio', { name: /Otpis/ })).toBeChecked();
    await page.getByRole('radio', { name: /Nazad na zalihu/ }).check();
    await page.getByRole('button', { name: 'Sačuvaj' }).click();

    await expect.poll(() => backend.productWrites.length).toBe(1);
    const write = backend.productWrites[0]!;
    expect(write.method).toBe('POST');
    expect(write.body.refundDisposition).toBe('restocked');
  });
}

test('izmena: vrednost iz GET odgovora je izabrana, a promena na written_off ide u PUT', async ({
  page,
  backend,
}) => {
  backend.products.push(productRow('prod-1', { name: 'Čips', refundDisposition: 'restocked' }));
  await page.goto('/catalog');
  await page.getByRole('button', { name: /Uredi/ }).first().click();
  await expect(page.getByRole('radio', { name: /Nazad na zalihu/ })).toBeChecked();

  await page.getByRole('radio', { name: /Otpis/ }).check();
  await page.getByRole('button', { name: 'Sačuvaj' }).click();

  await expect.poll(() => backend.productWrites.length).toBe(1);
  const write = backend.productWrites[0]!;
  expect(write.method).toBe('PUT');
  expect(write.path).toBe('/catalog/products/prod-1');
  expect(write.body.refundDisposition).toBe('written_off');
});
