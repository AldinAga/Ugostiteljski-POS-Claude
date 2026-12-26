import { memo } from 'react';
import { sameData } from './OrderCardEqual';
import { BoardItem, BoardOrder, BumpTarget, ReadyBoardItem } from '@/types/kds';
import { hostsOnlyHeldItems, isHeldItem, useKDSStore } from '@/stores/kdsStore';
import { formatElapsedClock } from '@/utils/format';
import styles from './OrderCard.module.css';

interface OrderCardProps {
  order: BoardOrder;
}

function nextBump(status: BoardItem['status']): BumpTarget | null {
  if (status === 'sent') return 'preparing';
  if (status === 'preparing') return 'ready';
  return null;
}

function bumpLabel(status: BoardItem['status']): string {
  if (status === 'sent') return 'Start';
  if (status === 'preparing') return 'Gotovo';
  return 'Done';
}

/**
 * A local bump the cloud has not confirmed. Every bump carries it for a second or two while the
 * net works (V4): quiet text, no live region, no animation.
 */
function SyncPending() {
  return (
    <span
      className={styles.syncPending}
      title="Promena je sačuvana na gateway-u i čeka slanje u oblak"
    >
      <span aria-hidden="true">⏱ </span>čeka oblak
    </span>
  );
}

/**
 * The gateway's raw reason (outbox last_error, English, may hold JSON) as short Serbian text. Matched
 * on the contract's reason names (docs/superpowers/specs/2026-12-22-kds-offline-sync-cloud-contract.md
 * section 5) and the gateway's quarantine prefix; anything else is "unknown", never the raw text.
 */
export function syncFailedText(reason: string | null | undefined, offBoard = false): string {
  const r = (reason ?? '').toLowerCase();
  if (offBoard) {
    // The gateway's fixed codes for a held item (#442); the cloud's "ignored" covers a cancelled
    // item and a closed order alike, so transition_not_allowed cannot say more than that.
    if (r === 'item_cancelled') return 'Stavka je otkazana u oblaku';
    // Voided at the till on the gateway, with the cloud possibly unreachable.
    if (r === 'item_cancelled_at_till') return 'Stavka je otkazana na kasi';
    if (r === 'transition_not_allowed') return 'Stavka je otkazana ili je narudžba zatvorena';
    if (r === 'order_not_found') return 'Oblak ne poznaje ovu narudžbu';
    if (r === 'no_kitchen_ticket') return 'Oblak nema kuhinjski nalog';
    if (r === 'invalid_payload') return 'Oblak nije razumeo promenu';
    return 'Oblak nije prihvatio promenu';
  }
  if (r.includes('item_cancelled')) return 'stavka je otkazana';
  if (r.includes('not_found')) return 'oblak ne zna za narudžbu';
  // Codes a bump of a mirrored item can end with (site-gateway #420); the gateway sends no text.
  if (r.includes('transition_not_allowed')) return 'oblak ne dozvoljava ovu promenu';
  if (r.includes('no_kitchen_ticket')) return 'oblak nema kuhinjski nalog';
  if (r.includes('invalid_payload')) return 'oblak nije razumeo promenu';
  if (r.startsWith('quarantine')) return 'nejasan odgovor oblaka';
  return 'razlog nije poznat';
}

/**
 * The cloud refused this item's latest bump: what the kitchen sees is its own state, not the
 * cloud's. Noticeable text in amber, no live region and no animation (it is not an emergency). It
 * stays until the gateway clears it: a new bump of the item or an operator requeue.
 */
function SyncFailed({ reason }: { reason: string | null | undefined }) {
  return (
    <span
      className={styles.syncFailed}
      title="Oblak nije prihvatio poslednju promenu ove stavke. Proverite je sa šankom ili menadžerom."
    >
      <span aria-hidden="true">⚠ </span>Oblak je odbio: {syncFailedText(reason)}
    </span>
  );
}

function SyncMark({ item }: { item: BoardItem | ReadyBoardItem }) {
  if (item.syncFailed) return <SyncFailed reason={item.syncFailedReason} />;
  return item.pendingSync ? <SyncPending /> : null;
}

/** Sent without a station: the gateway puts it on every station's board. */
function Unrouted() {
  return (
    <span
      className={styles.unrouted}
      title="Stavka nema dodeljenu stanicu i vidi se na svim stanicama"
    >
      Bez stanice
    </span>
  );
}

/**
 * An item the cloud cancelled that the gateway keeps on the board (#442). No button of any kind (a
 * greyed "Done" read as finished): the struck name, "Stornirano" and the reason as plain text.
 */
function HeldItemRow({ item }: { item: BoardItem }) {
  return (
    <div
      className={`${styles.item} ${styles.item_cancelled}`}
      data-status="cancelled"
      data-off-board="true"
    >
      <div className={styles.itemMain}>
        <div className={styles.itemTitle}>
          <span className={styles.struck} data-struck="true">
            <span className={styles.qty}>{item.quantity}×</span>{' '}
            <span className={styles.name}>{item.productName}</span>
            {item.variantName && <span className={styles.variant}> {item.variantName}</span>}
          </span>
          <span className={styles.cancelledBadge}>Stornirano</span>
        </div>
        {/* Seat, modifiers and note tell two of the same dish apart: which one was voided. */}
        {(item.modifiers.length > 0 || item.note || item.seatNumber != null) && (
          <div className={styles.itemMeta}>
            {item.seatNumber != null && <span className={styles.seat}>Stol {item.seatNumber}</span>}
            {item.modifiers.map((m) => (
              <span key={m.id} className={styles.modifier}>
                {m.quantity > 1 ? `${m.quantity}× ` : ''}
                {m.name}
              </span>
            ))}
            {item.note && <span className={styles.note}>„{item.note}”</span>}
          </div>
        )}
      </div>
      <div className={styles.itemActions}>
        <span className={styles.syncFailed}>
          <span aria-hidden="true">⚠ </span>
          {syncFailedText(item.syncFailedReason, true)}
        </span>
      </div>
    </div>
  );
}

const ItemRow = memo(
  function ItemRow({ item, orderId }: { item: BoardItem; orderId: string }) {
    const bumpItem = useKDSStore((s) => s.bumpItem);
    // Boolean selector: a bump re-renders only the row it concerns, not every row.
    const isBumping = useKDSStore((s) => s.bumpingIds.includes(item.id));
    if (isHeldItem(item)) return <HeldItemRow item={item} />;
    const target = nextBump(item.status);
    const ready = item.status === 'ready';

    // A mirrored item on the local board is bumped like any other: the gateway queues it (202).
    const onBump = () => {
      if (!target || isBumping) return;
      void bumpItem(orderId, item.id, target);
    };

    return (
      <div
        className={`${styles.item} ${styles[`item_${item.status}`]} ${styles[`sla_${item.slaState}`] ?? ''}`}
        data-status={item.status}
        data-sla={item.slaState}
      >
        <div className={styles.itemMain}>
          <div className={styles.itemTitle}>
            <span className={styles.qty}>{item.quantity}×</span>
            <span className={styles.name}>{item.productName}</span>
            {item.variantName && <span className={styles.variant}>{item.variantName}</span>}
            {item.unrouted && <Unrouted />}
          </div>

          {(item.modifiers.length > 0 || item.note || item.seatNumber != null) && (
            <div className={styles.itemMeta}>
              {item.seatNumber != null && (
                <span className={styles.seat}>Stol {item.seatNumber}</span>
              )}
              {item.modifiers.map((m) => (
                <span key={m.id} className={styles.modifier}>
                  {m.quantity > 1 ? `${m.quantity}× ` : ''}
                  {m.name}
                </span>
              ))}
              {item.note && <span className={styles.note}>„{item.note}”</span>}
            </div>
          )}
        </div>

        <div className={styles.itemActions}>
          {item.slaState !== 'ok' && (
            <span
              className={`${styles.slaBadge} ${styles[`slaBadge_${item.slaState}`]}`}
              role="status"
            >
              {item.slaState === 'critical' ? 'KASNI' : 'Sporo'}
            </span>
          )}
          <SyncMark item={item} />
          <span className={styles.itemElapsed}>{formatElapsedClock(item.elapsedSeconds)}</span>
          <button
            className={`${styles.bumpButton} ${ready ? styles.done : ''}`}
            onClick={onBump}
            disabled={!target || isBumping}
            aria-label={
              ready
                ? `Stavka gotova: ${item.productName}`
                : `${bumpLabel(item.status)} stavku ${item.productName}`
            }
          >
            {isBumping ? '…' : ready ? '✓' : bumpLabel(item.status)}
          </button>
        </div>
      </div>
    );
  },
  (a, b) => a.orderId === b.orderId && sameData(a.item, b.item)
);

/**
 * Recall lane (FAZA 3 §27): a ready item is NOT part of the active
 * queued/preparing queue (`OrderCard`'s main `.items` list above), but stays
 * visible here for a short server-side grace window
 * (`RECALL_WINDOW_SECONDS`, see kds.service.ts) so a cook can undo a
 * mis-tapped bump. Deliberately a separate, visually distinct row group
 * rather than mixed into `.items` — a ready item is "done", recall is the
 * exception, not the normal flow.
 */
const ReadyItemRow = memo(
  function ReadyItemRow({ item, orderId }: { item: ReadyBoardItem; orderId: string }) {
    const recallItem = useKDSStore((s) => s.recallItem);
    const isRecalling = useKDSStore((s) => s.bumpingIds.includes(item.id));

    const onRecall = () => {
      if (isRecalling) return;
      void recallItem(orderId, item.id);
    };

    return (
      <div
        // A ready item the cloud refused is not shown as a green "done" (it is the kitchen's state only).
        className={`${styles.item} ${item.syncFailed ? styles.item_sync_failed : styles.item_ready_lane}`}
        data-status="ready"
        data-recallable="true"
        data-sync-failed={item.syncFailed || undefined}
      >
        <div className={styles.itemMain}>
          <div className={styles.itemTitle}>
            <span className={styles.qty}>{item.quantity}×</span>
            <span className={styles.name}>{item.productName}</span>
            {item.variantName && <span className={styles.variant}>{item.variantName}</span>}
            {item.unrouted && <Unrouted />}
          </div>
          {(item.modifiers.length > 0 || item.note) && (
            <div className={styles.itemMeta}>
              {item.modifiers.map((m) => (
                <span key={m.id} className={styles.modifier}>
                  {m.quantity > 1 ? `${m.quantity}× ` : ''}
                  {m.name}
                </span>
              ))}
              {item.note && <span className={styles.note}>„{item.note}”</span>}
            </div>
          )}
        </div>

        <div className={styles.itemActions}>
          <SyncMark item={item} />
          <span className={styles.itemElapsed}>{formatElapsedClock(item.elapsedSeconds)}</span>
          <button
            className={`${styles.bumpButton} ${styles.recallButton}`}
            onClick={onRecall}
            disabled={isRecalling}
            aria-label={`Recall stavku ${item.productName}`}
            title="Vrati stavku na pripremu (pogrešan bump)"
          >
            {isRecalling ? '…' : 'Recall'}
          </button>
        </div>
      </div>
    );
  },
  (a, b) => a.orderId === b.orderId && sameData(a.item, b.item)
);

export const OrderCard = memo(
  function OrderCard({ order }: OrderCardProps) {
    const urgent = order.type === 'urgent';
    const elapsedMin = Math.floor(order.elapsedSeconds / 60);
    const preparing = order.items.some((item) => item.status === 'preparing');
    // Only cancelled items left: the order's age and SLA are the last known ones, not a late order.
    const heldOnly = hostsOnlyHeldItems(order);

    return (
      <article
        className={`${styles.card} ${urgent ? styles.urgent : ''} ${preparing ? styles.card_preparing : ''} ${heldOnly ? '' : (styles[`card_sla_${order.slaState}`] ?? '')}`}
        data-urgent={urgent || undefined}
        data-sla={heldOnly ? undefined : order.slaState}
      >
        <header className={styles.header}>
          <div className={styles.headerLeft}>
            {heldOnly && order.orderNumberPending ? (
              // Only cancelled items left: no work waits for the cloud, so the gateway's stale local
              // number and "čeka oblak" are not shown; the cloud number is not known here.
              <span className={styles.orderNumber}>Otkazano</span>
            ) : order.orderNumberPending ? (
              // Local number until the cloud's arrives; the card is keyed by orderId, so the swap
              // changes this text in place.
              <span className={styles.orderNumber}>
                {order.orderNumber}
                <span className={styles.numberPending}> · čeka oblak</span>
              </span>
            ) : (
              <span className={styles.orderNumber}>#{order.orderNumber}</span>
            )}
            {/* Only the table the board names: the guest count is no table number. */}
            {order.tableName && <span className={styles.table}>{order.tableName}</span>}
          </div>
          <div className={styles.headerRight}>
            {urgent && <span className={styles.urgentBadge}>URGENTNO</span>}
            <span className={styles.elapsed}>{formatElapsedClock(order.elapsedSeconds)}</span>
            {elapsedMin >= 10 && !heldOnly && <span className={styles.lateBadge}>Dugo čeka</span>}
          </div>
        </header>

        {order.areaName && <div className={styles.area}>{order.areaName}</div>}
        {order.note && <div className={styles.orderNote}>Napomena: {order.note}</div>}

        <div className={styles.items}>
          {order.items.map((item) => (
            <ItemRow key={item.id} item={item} orderId={order.orderId} />
          ))}
        </div>

        {order.readyItems.length > 0 && (
          <div className={styles.readyLane}>
            <div className={styles.readyLaneLabel}>Gotovo — dostupno za recall</div>
            {order.readyItems.map((item) => (
              <ReadyItemRow key={item.id} item={item} orderId={order.orderId} />
            ))}
          </div>
        )}
      </article>
    );
  },
  (a, b) => sameData(a.order, b.order)
);
