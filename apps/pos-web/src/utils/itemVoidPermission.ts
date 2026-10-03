/**
 * Whether the logged-in user may void a bill line in its current state -- the same rule the Site
 * Gateway and cloud-api enforce (they decide; this only hides what they would refuse):
 *  - not yet sent to the kitchen: orders.add_item (whoever may add a line may take it back);
 *  - already sent:                orders.cancel_sent_item.
 * A missing permission list (the /auth/me lookup failed) allows nothing.
 */
export function canVoidItem(permissions: readonly string[] | undefined, status: string): boolean {
  if (!permissions) return false;
  if (status === 'pending') return permissions.includes('orders.add_item');
  if (status === 'sent') return permissions.includes('orders.cancel_sent_item');
  return false;
}
