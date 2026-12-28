/**
 * Serbian text for an HTTP failure whose server message is empty or a generic English
 * placeholder ("Forbidden resource", "Internal server error", "API Error"). A specific server
 * message is kept as it is. 402 is handled earlier by licenceErrorMessage.
 */
const GENERIC =
  /^(forbidden( resource)?|unauthorized|not found|internal server error|bad gateway|service unavailable|gateway timeout|api error|http \d{3}|request failed with status code \d{3})\.?$/i;

export function httpErrorText(status: number, message?: string | null): string {
  const text = typeof message === 'string' ? message.trim() : '';
  if (text && !GENERIC.test(text)) return text;
  if (status === 403) return 'Nemate dozvolu za ovu radnju.';
  if (status === 404) return 'Traženi podatak nije pronađen.';
  if (status >= 500) return 'Server trenutno ne odgovara. Pokušajte ponovo za nekoliko minuta.';
  return 'Zahtev nije uspeo. Pokušajte ponovo.';
}
