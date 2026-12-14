/**
 * Banner text for a board that is still showing orders but can no longer refresh them.
 * Shows the time of the last good sync so the kitchen can judge how far to trust the screen.
 */
export function staleLabel(lastUpdatedAt: number): string {
  const at = new Date(lastUpdatedAt).toLocaleTimeString('hr-HR', {
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
  });
  return `Podaci su zastarjeli — zadnje osvježeno u ${at}`;
}
