/**
 * Prag storna po lokaciji (Postavke): "Nije podešeno" -> izmena u din. -> "Čeka kasu" ->
 * "Primenjeno na kasi" (appliedVersion >= version), and back to "Čeka kasu" on the next change.
 * The stand-in moves appliedVersion only when the test says the till pulled it.
 */
import { expect, test, useTheme, type Theme } from '../fixtures/backend';

const POLL_MS = 15_000; // useStornoThreshold refetchInterval while pending

for (const theme of ['light', 'dark'] as Theme[]) {
  test(`prag storna: nije podešeno, čeka kasu, primenjeno na kasi (${theme} tema)`, async ({
    page,
    backend,
  }, testInfo) => {
    await useTheme(page, theme);
    await page.clock.install();
    const shot = async (name: string) => {
      const path = testInfo.outputPath(`${name}-${theme}.png`);
      await page.screenshot({ path, fullPage: true });
      await testInfo.attach(`${name}-${theme}`, { path, contentType: 'image/png' });
    };

    await page.goto('/settings');
    await expect(page.locator('html')).toHaveClass(
      theme === 'dark' ? /\bdark\b/ : /^(?!.*\bdark\b)/
    );
    const section = page.getByRole('region', { name: 'Prag storna' });
    await expect(section.getByText('Nije podešeno: svaki storno traži šefa.')).toBeVisible();
    await expect(section.getByText('Primenjeno na kasi.')).toHaveCount(0);
    await section.scrollIntoViewIfNeeded();
    await shot('prag-nije-podeseno');

    const input = section.getByLabel('Prag u dinarima (din.)');
    await input.fill('1.500,00');
    await section.getByRole('button', { name: 'Sačuvaj prag' }).click();
    await expect(section.getByText('Tražena vrednost: 1.500,00 din.')).toBeVisible();
    await expect(section.getByText(/^Čeka kasu\./)).toBeVisible();
    await expect(section.getByText('Na kasi trenutno: nije podešeno')).toBeVisible();
    await expect(section.getByText('Primenjeno na kasi.')).toHaveCount(0);
    expect(backend.threshold).toMatchObject({ thresholdMinor: 150000, version: 1 });
    expect(backend.threshold?.appliedVersion).toBeNull();
    await section.scrollIntoViewIfNeeded();
    await shot('prag-ceka-kasu');

    // The till pulls version 1; the open page notices on its next 15 s poll, without a reload.
    backend.tillApplies();
    await page.clock.fastForward(POLL_MS + 1000);
    await expect(section.getByText('Primenjeno na kasi.')).toBeVisible();
    await expect(section.getByText(/^Čeka kasu\./)).toHaveCount(0);
    await expect(section.getByText('Na kasi trenutno: 1.500,00 din.')).toBeVisible();
    await section.scrollIntoViewIfNeeded();
    await shot('prag-primenjeno');

    // A new value is a new version the till has not seen: back to waiting.
    await input.fill('2.000,00');
    await section.getByRole('button', { name: 'Sačuvaj prag' }).click();
    await expect(section.getByText('Tražena vrednost: 2.000,00 din.')).toBeVisible();
    await expect(section.getByText(/^Čeka kasu\./)).toBeVisible();
    await expect(section.getByText('Na kasi trenutno: 1.500,00 din.')).toBeVisible();
    await expect(section.getByText('Primenjeno na kasi.')).toHaveCount(0);
    expect(backend.threshold).toMatchObject({
      thresholdMinor: 200000,
      version: 2,
      appliedVersion: 1,
      appliedThresholdMinor: 150000,
    });
  });
}

// "Na kasi trenutno" has four states; the main test above covers "nije podešeno" and a number.
test('prag storna: na kasi je 0 din. i nepoznato (kasa primila verziju bez vrednosti)', async ({
  page,
  backend,
}) => {
  const base = {
    locationId: 'loc-e2e',
    thresholdMinor: 0,
    version: 1,
    appliedAt: null,
    updatedAt: null,
    updatedBy: null,
  };
  backend.threshold = { ...base, appliedVersion: 1, appliedThresholdMinor: 0 };
  await page.goto('/settings');
  const section = page.getByRole('region', { name: 'Prag storna' });
  await expect(section.getByText('Na kasi trenutno: 0,00 din.')).toBeVisible();

  backend.threshold = { ...base, appliedVersion: 1, appliedThresholdMinor: null };
  await page.reload();
  await expect(section.getByText('Na kasi trenutno: nepoznato')).toBeVisible();
});
