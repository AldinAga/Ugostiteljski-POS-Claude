/**
 * Izvodi status `ProductionTicket`-a iz statusa njegovih `ProductionTicketItem`
 * stavki (FAZA 3 §20). Deljeno između `KdsService.bumpItem` (queued → preparing →
 * ready forward flow) i `OrderService` (cancel/quantity delta events posle
 * send-to-kitchen, i recall — see
 * docs/superpowers/specs/2026-08-18-production-ticket-model.md §10) tako da SVA
 * mesta koja pišu `production_tickets.status` koriste tačno istu izvedbenu
 * pravilo — nema rizika da dva mesta pišu blago različitu derivaciju i tako
 * tiho divergiraju.
 *
 * `cancelled`/`completed` grane postoje ovde radi kompletnosti state machine-a
 * (FAZA 3 §21-23 puni graf), i sada SU dostižne (cancel delta event iz
 * `OrderService.voidItem` postavlja item status na 'cancelled', što ova
 * funkcija ispravno agregira).
 */
export function deriveTicketStatus(itemStatuses: string[]): string {
  const active = itemStatuses.filter((s) => s !== 'cancelled');
  if (active.length === 0) return 'cancelled';
  if (active.every((s) => s === 'completed')) return 'completed';
  if (active.some((s) => s === 'preparing')) return 'preparing';
  if (active.every((s) => s === 'ready')) return 'ready';
  if (active.some((s) => s === 'ready')) return 'partially_ready';
  return 'queued';
}
