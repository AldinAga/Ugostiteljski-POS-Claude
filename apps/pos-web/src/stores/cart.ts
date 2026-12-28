import { create } from 'zustand';
import { apiClient } from '@/api/client';
import { gatewayClient } from '@/api/gatewayClient';
import { getActiveTenantId } from '@/utils/tenant';
import { extractErrorMessage } from '@/utils/errors';
import { newIdempotencyKey } from '@/utils/idempotency';
import { licenceLockMessage, licenceLockOf } from '@/utils/licenceLock';
import { cacheLocationId, cachedLocationId } from '@/utils/venueCache';
import { useLicenceLockStore } from './licenceLock';
import { publishCustomerDisplaySnapshot } from '@/utils/customerDisplayChannel';
import type { SelectedModifier } from '@/utils/modifierSelection';
import type { Product } from './catalog';

export interface CartItem {
  id: string;
  productId: string | null;
  productName: string;
  quantity: number;
  unitPriceMinor: number;
  lineTotalMinor: number;
  status: string;
  modifiers: Array<{ name: string; priceDeltaMinor: number }>;
  note: string | null;
}

interface Location {
  id: string;
}

interface OrderResponse {
  id: string;
  revision: number;
  status: string;
  currency: string;
  totalMinor: number;
  items?: Array<{
    id: string;
    productId: string | null;
    productName: string;
    quantity: number;
    unitPriceMinor: number;
    lineTotalMinor: number;
    status: string;
    modifiers?: Array<{ name: string; priceDeltaMinor: number }>;
    note?: string | null;
  }>;
}

type OrderStatus = 'idle' | 'open' | 'sent';

interface CartState {
  locationId: string | null;
  tableId: string | null;
  tableLabel: string | null;
  orderId: string | null;
  revision: number | null;
  status: OrderStatus;
  items: CartItem[];
  totalMinor: number;
  currency: string;

  isResolvingLocation: boolean;
  isLoadingOrder: boolean;
  isCreatingOrder: boolean;
  isAddingItem: boolean;
  isSending: boolean;
  error: string | null;
  /** Every open bill of this table when there is more than one, for the picker (reviews N2/R2). */
  billChoices: BillChoice[];

  resolveLocationId: () => Promise<string>;
  selectTable: (tableId: string, tableLabel: string) => void;
  resumeTableOrder: () => Promise<void>;
  chooseBill: (orderId: string) => Promise<void>;
  ensureOrder: (employeeId: string) => Promise<{ orderId: string; revision: number }>;
  addProduct: (
    product: Product,
    quantity: number,
    employeeId: string,
    options?: { modifiers?: SelectedModifier[]; note?: string }
  ) => Promise<boolean>;
  removeItem: (itemId: string, employeeId: string) => Promise<void>;
  sendToKitchen: (employeeId: string) => Promise<void>;
  reset: () => void;
  clearError: () => void;
}

function mapOrder(order: OrderResponse) {
  return {
    orderId: order.id,
    revision: order.revision,
    status: (order.status === 'sent' ? 'sent' : 'open') as OrderStatus,
    currency: order.currency,
    totalMinor: order.totalMinor,
    items: (order.items ?? [])
      .filter((item) => item.status !== 'voided')
      .map((item) => ({
        id: item.id,
        productId: item.productId,
        productName: item.productName,
        quantity: item.quantity,
        unitPriceMinor: item.unitPriceMinor,
        lineTotalMinor: item.lineTotalMinor,
        status: item.status,
        modifiers: (item.modifiers ?? []).map((m) => ({
          name: m.name,
          priceDeltaMinor: m.priceDeltaMinor,
        })),
        note: item.note ?? null,
      })),
  };
}

/**
 * The gateway answers business refusals as `{ error, code }` (order-routes.ts sendGuardError),
 * which extractErrorMessage -- written for cloud-api's `{ message }` -- would turn into a bare
 * "Greška servera (409)". The codes a removal can meet get a sentence saying what to do.
 */
function removeItemResponse(err: unknown) {
  return (
    err as { response?: { status?: number; data?: { error?: unknown; code?: unknown } } } | null
  )?.response;
}

/** No answer, or a 5xx/504 from the gateway or a proxy in front of it: the answer may be all that was lost. */
function isLostAnswer(err: unknown): boolean {
  const response = removeItemResponse(err);
  return !response || typeof response.status !== 'number' || response.status >= 500;
}

/**
 * Failures after which the till's copy of the bill cannot be trusted, so the cart re-reads it by
 * itself: the removal may have been booked (lost answer), or the line is already gone (the
 * message used to say "osvežite", and this screen has no button for that).
 */
function needsBillReload(err: unknown): boolean {
  return isLostAnswer(err) || removeItemResponse(err)?.data?.code === 'ITEM_NOT_FOUND';
}

function removeItemErrorMessage(err: unknown, reloaded = false): string {
  const response = removeItemResponse(err);
  // The removal may have been booked and only its answer lost. "Neuspešno" would be a claim we
  // cannot make.
  if (isLostAnswer(err)) {
    return reloaded
      ? 'Veza je prekinuta ili je server zakasnio. Račun je ponovo učitan: proverite da li je stavka uklonjena pre nego što pokušate ponovo.'
      : 'Veza je prekinuta ili je server zakasnio: nije sigurno da je stavka uklonjena, a račun nije mogao da se ponovo učita. Vratite se na sto i otvorite račun ponovo.';
  }
  const data = response?.data;
  switch (data?.code) {
    case 'ORDER_CLOSED':
      return 'Račun je već plaćen — stavka se više ne može ukloniti.';
    case 'ITEM_VOID_BELOW_PAID':
      return 'Stavka je već plaćena — prvo stornirajte uplatu u naplati.';
    case 'ITEM_NOT_FOUND':
      return reloaded
        ? 'Stavka nije pronađena; račun je ponovo učitan.'
        : 'Stavka nije pronađena. Vratite se na sto i otvorite račun ponovo.';
  }
  if (typeof data?.error === 'string') return data.error;
  return extractErrorMessage(err, 'Neuspešno uklanjanje artikla.');
}

/**
 * The single in-flight order-creation promise, shared by every concurrent ensureOrder()
 * caller. Deliberately module-scoped rather than part of the store state: it must never
 * trigger a re-render, and it must be readable/writable synchronously inside ensureOrder
 * (a `set()` would not be visible to a caller that already passed the check).
 */
let inFlightOrderCreation: Promise<{ orderId: string; revision: number }> | null = null;

/**
 * Which table the cart currently represents, as a monotonically increasing counter
 * bumped by reset().
 *
 * Every action here awaits the network before writing the store, and a `set()` that
 * resolves after a reset would write the PREVIOUS table's data into the CURRENT table's
 * cart. Nulling `inFlightOrderCreation` cannot prevent that — dropping a reference to a
 * promise does not cancel it, and the `set()` in its `then` still runs. An action
 * therefore captures this counter before its first await and routes every later write
 * through setIfCurrent(), which drops the write if the cart has since been reset.
 *
 * Module-scoped for the same reason `inFlightOrderCreation` is: it is identity, not
 * rendered state, and it must be readable synchronously.
 */
let cartGeneration = 0;

/**
 * Re-opening an occupied table (resumeTableOrder). `tableLookupPending` is true from the
 * moment the cart is asked to resume until the table's open order is known -- found, or
 * confirmed absent. While it is true ensureOrder must NOT create an order: the table already
 * has a bill, and a second POST /orders would split it into two. `tableLookup` is the
 * in-flight lookup, shared so a product tapped mid-lookup waits for it instead of racing it.
 * Both are module-scoped for the same reason as `inFlightOrderCreation`, and reset() clears
 * both for the same reason it clears that.
 */
let tableLookupPending = false;
let tableLookup: Promise<void> | null = null;

/** Cloud order statuses that still mean "this table's bill is open" (owner-live.service.ts). */
const OPEN_ORDER_STATUSES = new Set(['open', 'sent', 'in_progress', 'ready', 'served']);

const TABLE_LOOKUP_ERROR = 'Neuspešno učitavanje otvorenog računa za sto. Pokušajte ponovo.';
const LOCKED_LOOKUP_NOTICE =
  'Račun ovog stola se ne može proveriti dok je licenca zaključana. Ako je sto zauzet, račun koji je gost otvorio preko QR menija se ne vidi.';
const LOCKED_LOCAL_BILL_NOTICE =
  'Prikazan je račun ovog stola sa kase. Dok je licenca zaključana ne vidi se račun koji je gost otvorio preko QR menija.';
const QR_ORDER_OFFLINE_ERROR = 'Račun je otvoren preko QR menija — potrebna je veza sa serverom.';

/** An open bill at the table as cloud-api lists it (GET /orders by table). */
export interface CloudBill {
  id: string;
  status: string;
  orderNumber?: number;
  totalMinor?: number;
  adoptedByDeviceId?: string | null;
}

/** The gateway's OrderResponse, plus whether it is a QR bill it adopted. */
type GatewayOrder = OrderResponse & { adopted?: boolean };

/**
 * One bill of the table in the picker. `order` is set for a bill the gateway holds (it opens
 * directly); a cloud-only bill has none and is adopted when picked.
 */
export interface BillChoice {
  id: string;
  /** „Račun konobara“ (opened at a till) or „QR račun“ (a guest's, adopted or not yet). */
  label: string;
  totalMinor?: number;
  orderNumber?: number;
  order?: GatewayOrder;
}

function localChoice(order: GatewayOrder): BillChoice {
  return {
    id: order.id,
    label: order.adopted ? 'QR račun' : 'Račun konobara',
    totalMinor: order.totalMinor,
    order,
  };
}

function cloudChoice(bill: CloudBill): BillChoice {
  return {
    id: bill.id,
    label: 'QR račun',
    totalMinor: bill.totalMinor,
    orderNumber: bill.orderNumber,
  };
}

/** The table's open cloud bills, newest first (OrderService.list orders by openedAt desc). */
async function openCloudBills(get: () => CartState, tableId: string): Promise<CloudBill[]> {
  const locationId = await get().resolveLocationId();
  const orders = await apiClient.get<CloudBill[]>('/orders', {
    params: { locationId, tableId, limit: 20 },
  });
  return orders.filter((order) => OPEN_ORDER_STATUSES.has(order.status));
}

/**
 * Asks the gateway to take over a cloud-only (QR) bill. Resolves with the bill, or null when the
 * gateway holds it already paid (ORDER_CLOSED_LOCALLY: nothing to resume).
 */
async function adoptOnGateway(orderId: string, tableId: string): Promise<OrderResponse | null> {
  try {
    return await gatewayClient.post<OrderResponse>(`/orders/${orderId}/adopt`, { tableId });
  } catch (err) {
    if (gatewayErrorCode(err) === 'ORDER_CLOSED_LOCALLY') return null;
    throw err;
  }
}

function gatewayErrorCode(err: unknown): unknown {
  return (err as { response?: { data?: { code?: unknown } } } | null)?.response?.data?.code;
}

/**
 * The gateway's own words for a refused adoption (another till took the bill, the bill does not
 * add up, the server is unreachable...), or undefined when the failure was not a gateway answer.
 */
function adoptErrorMessage(err: unknown): string | undefined {
  const data = (err as { response?: { data?: { error?: unknown; code?: unknown } } } | null)
    ?.response?.data;
  if (data?.code === 'CLOUD_UNREACHABLE') return QR_ORDER_OFFLINE_ERROR;
  return typeof data?.error === 'string' && typeof data?.code === 'string' ? data.error : undefined;
}

export const useCartStore = create<CartState>((set, get) => {
  /**
   * `set()` that is a no-op once the cart has moved on to another table.
   * Returns whether the write was applied, so callers can also skip any follow-up.
   */
  const setIfCurrent = (generation: number, partial: Partial<CartState>): boolean => {
    if (generation !== cartGeneration) return false;
    set(partial);
    return true;
  };

  return {
    locationId: null,
    tableId: null,
    tableLabel: null,
    orderId: null,
    revision: null,
    status: 'idle',
    items: [],
    totalMinor: 0,
    currency: 'RSD',

    isResolvingLocation: false,
    isLoadingOrder: false,
    isCreatingOrder: false,
    isAddingItem: false,
    isSending: false,
    error: null,
    billChoices: [],

    // Deliberately NOT generation-guarded: the location is a property of the terminal,
    // not of the table. reset() keeps `locationId` for exactly that reason, so a
    // resolution that lands after a reset is still the right answer for the new table.
    resolveLocationId: async () => {
      const cached = get().locationId;
      if (cached) return cached;

      set({ isResolvingLocation: true, error: null });
      try {
        // No tenantId in params: LocationController reads the authenticated
        // tenant from the request; apiClient's interceptor already sends it
        // as the x-tenant-id header on every call.
        const locations = await apiClient.get<Location[]>('/locations', {
          params: { activeOnly: 'true' },
        });
        const first = locations[0];
        if (!first) {
          throw new Error('Nema aktivne lokacije za ovaj tenant. Obratite se menadžeru.');
        }
        cacheLocationId(first.id);
        set({ locationId: first.id, isResolvingLocation: false });
        return first.id;
      } catch (err) {
        // A locked licence refuses GET /locations (402) although the terminal's location has not
        // changed; the last one it saw keeps the table screen and the open bills reachable.
        const cachedId = licenceLockOf(err) ? cachedLocationId() : null;
        if (cachedId) {
          set({ locationId: cachedId, isResolvingLocation: false });
          return cachedId;
        }
        const message = extractErrorMessage(err, 'Neuspešno učitavanje lokacije.');
        set({ isResolvingLocation: false, error: message });
        throw err instanceof Error ? err : new Error(message);
      }
    },

    // Table-select screen (TablesPage) calls this once a table is tapped, before ever
    // touching /orders. Routes through reset() so a cashier switching tables mid-shift
    // (table 5's cart still on screen, taps table 8) gets a clean cart for the new table
    // instead of table 5's items bleeding into table 8's order — see reset()'s own comment
    // for why a generation bump, not just clearing fields, is required for that to be safe.
    selectTable: (tableId: string, tableLabel: string) => {
      get().reset();
      set({ tableId, tableLabel });
    },

    // Re-opening an OCCUPIED table: its bill was opened earlier (another session, another
    // terminal, before a reload), so the cart has no orderId for it. Without this the cashier
    // could not reach that bill at all -- and had they been let in on an empty cart, the first
    // product would have opened a second order for the same table.
    //
    // Offline-first, in this order:
    //  1. The gateway (GET /orders/open): EVERY open bill it holds for the table, oldest first.
    //     The oldest is opened; when there is more than one bill in total, all of them are listed
    //     in a picker (review R2), so the waiter's bill and an adopted QR bill never hide each
    //     other. Online, the gateway has confirmed each against the cloud itself.
    //  2. Best-effort, the cloud's open bills for the table that the gateway does NOT hold are
    //     added to the picker: QR bills no till has taken, and a bill whose earlier claim landed
    //     but whose response was lost -- picking it adopts it again, idempotently (same device).
    //  3. With no local bill: one cloud bill is adopted (the gateway reads and validates it
    //     itself; nothing about money comes from here); several are not guessed -- the cashier
    //     picks; none leaves the cart empty and the first product opens a bill.
    resumeTableOrder: () => {
      const tableId = get().tableId;
      if (!tableId) return Promise.resolve();
      if (tableLookup) return tableLookup;

      const generation = cartGeneration;
      tableLookupPending = true;
      const lookup = (async () => {
        setIfCurrent(generation, { isLoadingOrder: true, error: null, billChoices: [] });
        // Which message a failure gets depends on how far the lookup got.
        let failure = TABLE_LOOKUP_ERROR;
        try {
          const local = await gatewayClient.get<{
            order: GatewayOrder | null;
            orders?: GatewayOrder[];
          }>('/orders/open', { params: { tableId } });
          const localBills = local.orders ?? (local.order ? [local.order] : []);

          if (localBills.length > 0) {
            setIfCurrent(generation, { ...mapOrder(localBills[0]), isLoadingOrder: false });
            if (generation === cartGeneration) tableLookupPending = false;
            const localIds = new Set(localBills.map((b) => b.id));
            // Offline this simply finds nothing; the local bills are already on screen. A locked
            // licence is different: the cloud REFUSED, so a QR bill may exist that is not shown,
            // and the cashier is told instead of seeing a complete-looking table.
            let cloudRefused = false;
            const cloudOnly = await openCloudBills(get, tableId)
              .then((bills) => bills.filter((b) => !localIds.has(b.id)))
              .catch((err) => {
                cloudRefused = licenceLockOf(err) !== null;
                return [] as CloudBill[];
              });
            const choices = [...localBills.map(localChoice), ...cloudOnly.map(cloudChoice)];
            setIfCurrent(generation, {
              billChoices: choices.length > 1 ? choices : [],
              ...(cloudRefused ? { error: LOCKED_LOCAL_BILL_NOTICE } : {}),
            });
            return;
          }

          // The gateway has no bill for an occupied table: it can only be in the cloud.
          failure = QR_ORDER_OFFLINE_ERROR;
          const open = await openCloudBills(get, tableId);
          // The cashier may have moved on to another table meanwhile: adopting for the old one
          // would be harmless but pointless (review M9).
          if (generation !== cartGeneration) return;
          if (open.length > 1) {
            // tableLookupPending stays true: no new bill until the cashier picked one.
            setIfCurrent(generation, {
              isLoadingOrder: false,
              billChoices: open.map(cloudChoice),
              error: `Za ovaj sto postoji ${open.length} otvorenih računa — izaberite koji preuzimate.`,
            });
            return;
          }
          if (open[0]) {
            failure = TABLE_LOOKUP_ERROR;
            const adopted = await adoptOnGateway(open[0].id, tableId);
            if (adopted) {
              setIfCurrent(generation, { ...mapOrder(adopted), isLoadingOrder: false });
            } else {
              // Paid at this till already; its last payment just has not reached the cloud.
              // Nothing to resume: the table can take a new bill.
              setIfCurrent(generation, { isLoadingOrder: false });
            }
          } else {
            // No open bill (it was closed meanwhile): the cart stays empty and the first
            // product opens a new order, exactly as for a free table.
            setIfCurrent(generation, { isLoadingOrder: false });
          }
          if (generation === cartGeneration) tableLookupPending = false;
        } catch (err) {
          // A locked licence refuses the cloud half of the lookup (402). The lookup is NOT done:
          // tableLookupPending stays true, so once the licence is renewed the first item retries
          // it and finds a QR bill that only the cloud knows, instead of opening a second bill.
          // The cashier is told, because an occupied table whose bill only the cloud holds would
          // otherwise look empty.
          if (licenceLockOf(err)) {
            setIfCurrent(generation, { isLoadingOrder: false, error: LOCKED_LOOKUP_NOTICE });
            return;
          }
          // tableLookupPending deliberately stays true: until the lookup succeeds, ensureOrder
          // retries it rather than opening a second bill for a table that already has one.
          setIfCurrent(generation, {
            isLoadingOrder: false,
            error: adoptErrorMessage(err) ?? failure,
          });
        }
      })();
      tableLookup = lookup;
      void lookup.finally(() => {
        if (tableLookup === lookup) tableLookup = null;
      });
      return lookup;
    },

    // The cashier picked a bill of this table in the picker. A bill the gateway holds opens at
    // once; a cloud bill is adopted first. Either way it is its own bill -- nothing is merged --
    // and every other bill of the table stays in the picker (review R2).
    chooseBill: async (orderId: string) => {
      const { tableId, tableLabel, billChoices } = get();
      if (!tableId || !tableLabel) return;
      const choice = billChoices.find((b) => b.id === orderId);
      if (!choice) return;
      get().selectTable(tableId, tableLabel);
      const generation = cartGeneration;
      if (choice.order) {
        setIfCurrent(generation, { ...mapOrder(choice.order), billChoices });
        return;
      }
      tableLookupPending = true;
      setIfCurrent(generation, { isLoadingOrder: true, billChoices });
      try {
        const adopted = await adoptOnGateway(orderId, tableId);
        if (adopted) {
          setIfCurrent(generation, {
            ...mapOrder(adopted),
            isLoadingOrder: false,
            // Now a bill the gateway holds: it opens directly next time.
            billChoices: billChoices.map((b) =>
              b.id === orderId ? { ...localChoice({ ...adopted, adopted: true }) } : b
            ),
          });
        } else {
          setIfCurrent(generation, {
            isLoadingOrder: false,
            billChoices: billChoices.filter((b) => b.id !== orderId),
          });
        }
        if (generation === cartGeneration) tableLookupPending = false;
      } catch (err) {
        setIfCurrent(generation, {
          isLoadingOrder: false,
          error: adoptErrorMessage(err) ?? TABLE_LOOKUP_ERROR,
        });
      }
    },

    ensureOrder: async (employeeId: string) => {
      const generation = cartGeneration;
      if (tableLookupPending) {
        // Joins the in-flight lookup, or retries one that failed.
        await get().resumeTableOrder();
        if (generation !== cartGeneration) throw new Error('Sto je promenjen u međuvremenu.');
        if (tableLookupPending) throw new Error(get().error ?? TABLE_LOOKUP_ERROR);
      }
      const existing = get().orderId;
      const existingRevision = get().revision;
      if (existing && existingRevision !== null) {
        return { orderId: existing, revision: existingRevision };
      }

      // Check-then-act guard. Without it, two concurrent callers (a rapid double-tap on "Add
      // product", or two UI actions both calling addProduct -> ensureOrder) BOTH observe
      // orderId === null before the first POST resolves, and each generates its own
      // idempotency key — so the gateway's id-based dedup does not catch it and TWO real
      // orders are created for one table, producing a split/duplicate bill. Concurrent callers
      // must await the SAME in-flight creation instead of starting a second one.
      //
      // Safe to share across a reset boundary only because reset() drops the promise: a
      // caller arriving after a reset never adopts the previous table's creation.
      if (inFlightOrderCreation) {
        return inFlightOrderCreation;
      }

      const createOrder = async (): Promise<{ orderId: string; revision: number }> => {
        setIfCurrent(generation, { isCreatingOrder: true, error: null });
        try {
          const locationId = await get().resolveLocationId();
          const tenantId = getActiveTenantId();
          // Order CREATE goes through the Site Gateway's local-first endpoint, not cloud-api
          // directly: the gateway writes the order to local SQLite plus an outbox row in one
          // transaction, so a table can be opened even while WAN is down. `id` is a
          // client-generated UUID that becomes both the order's durable identity and the
          // idempotency key for this write (a retried POST with the same id is a no-op on the
          // gateway) — see docs/superpowers/specs/2026-08-18-offline-order-creation.md.
          // addProduct/sendToKitchen below now also go through the gateway (slice 2 of that doc);
          // payment / cash-shifts / catalog cache still go straight to cloud-api and therefore
          // still require WAN — see that doc's "Deferred" section.
          const order = await gatewayClient.post<OrderResponse>('/orders', {
            id: newIdempotencyKey(),
            tenantId,
            locationId,
            tableId: get().tableId ?? undefined,
            employeeId,
            type: 'dine_in',
            currency: 'RSD',
          });
          const mapped = mapOrder(order);
          // If the cashier switched tables while this POST was in flight, the order is
          // real and belongs to the PREVIOUS table — so it must not be adopted here. The
          // promise still resolves with it, so the caller that asked for it (that table's
          // addProduct) can finish billing to the right order.
          setIfCurrent(generation, {
            orderId: mapped.orderId,
            revision: mapped.revision,
            status: mapped.status,
            items: mapped.items,
            totalMinor: mapped.totalMinor,
            currency: mapped.currency,
            isCreatingOrder: false,
          });
          return { orderId: mapped.orderId, revision: mapped.revision };
        } catch (err) {
          const message = extractErrorMessage(err, 'Neuspešno kreiranje narudžbe.');
          setIfCurrent(generation, { isCreatingOrder: false, error: message });
          throw err instanceof Error ? err : new Error(message);
        }
      };

      const creation = createOrder();
      inFlightOrderCreation = creation;
      try {
        return await creation;
      } finally {
        // Cleared on success AND failure: a failed creation must be retryable.
        // A reset may already have replaced it with a newer table's creation — leave that one.
        if (inFlightOrderCreation === creation) {
          inFlightOrderCreation = null;
        }
      }
    },

    addProduct: async (
      product: Product,
      quantity: number,
      employeeId: string,
      options?: { modifiers?: SelectedModifier[]; note?: string }
    ) => {
      const generation = cartGeneration;
      // A locked licence takes no new items (the gateway would answer 423 anyway). Refusing here
      // keeps the request, and the order ensureOrder would open for it, from being made at all.
      const lock = useLicenceLockStore.getState().lock;
      if (lock) {
        setIfCurrent(generation, { error: licenceLockMessage(lock) });
        return false;
      }
      setIfCurrent(generation, { isAddingItem: true, error: null });
      try {
        const { orderId } = await get().ensureOrder(employeeId);
        // Add-item goes through the Site Gateway too (offline slice 2, see
        // docs/superpowers/specs/2026-08-18-offline-order-creation.md): the gateway is either
        // reachable (normal case, WAN up — it proxies the effect through to cloud-api via the
        // outbox) or serving from local state (WAN down) — pos-web doesn't need to know which,
        // same reasoning as ensureOrder's gateway call above. `id` is a client-generated UUID
        // that becomes both the item's durable identity and the idempotency key for this write.
        const order = await gatewayClient.post<OrderResponse>(`/orders/${orderId}/items`, {
          id: newIdempotencyKey(),
          productId: product.id,
          productName: product.name,
          quantity,
          unitPriceMinor: product.basePriceMinor,
          employeeId,
          // Omitted (not sent empty) for plain items so their request is byte-for-byte unchanged.
          ...(options?.modifiers?.length ? { modifiers: options.modifiers } : {}),
          ...(options?.note ? { note: options.note } : {}),
          // The station code lets the gateway route the item to its own kitchen board while the
          // WAN is down (it holds no catalog to look the product up in). Online, cloud-api would
          // fall back to the product's station anyway; offline nothing else fills it in.
          ...(product.kitchenStation ? { kitchenStation: product.kitchenStation } : {}),
        });
        const mapped = mapOrder(order);
        setIfCurrent(generation, {
          revision: mapped.revision,
          status: mapped.status,
          items: mapped.items,
          totalMinor: mapped.totalMinor,
          currency: mapped.currency,
          isAddingItem: false,
        });
        return true;
      } catch (err) {
        setIfCurrent(generation, {
          isAddingItem: false,
          error: extractErrorMessage(err, 'Neuspešno dodavanje artikla u narudžbu.'),
        });
        // Errors are surfaced via `error`, not thrown; the boolean lets the item dialog stay
        // open on failure so the cashier's modifiers and note are not lost.
        return false;
      }
    },

    removeItem: async (itemId: string, employeeId: string) => {
      const generation = cartGeneration;
      const { orderId, revision } = get();
      if (!orderId || revision === null) return;
      set({ isAddingItem: true, error: null });
      try {
        // The removal goes through the Site Gateway like every other bill change. It used to go
        // to cloud-api only, which left the item in the gateway's own total -- the figure every
        // payment is guarded against and the fiscal receipt is issued for -- so the guest was
        // charged for a line the POS no longer showed. The gateway voids it locally and syncs
        // the void to the cloud through its outbox (order.item_voided.offline).
        const order = await gatewayClient.post<OrderResponse>(
          `/orders/${orderId}/items/${itemId}/void`,
          { employeeId, reason: 'Uklonjeno pre slanja u kuhinju' }
        );
        const mapped = mapOrder(order);
        setIfCurrent(generation, {
          revision: mapped.revision,
          status: mapped.status,
          items: mapped.items,
          totalMinor: mapped.totalMinor,
          currency: mapped.currency,
          isAddingItem: false,
        });
      } catch (err) {
        if (!needsBillReload(err)) {
          setIfCurrent(generation, { isAddingItem: false, error: removeItemErrorMessage(err) });
          return;
        }
        // Show the gateway's own copy of the bill, so the cashier sees whether the line is gone
        // instead of being told to refresh on a screen with no refresh control.
        try {
          const fresh = await gatewayClient.get<OrderResponse>(`/orders/${orderId}/local`);
          // An answer without a line list is not a bill: keep the cart as it is rather than empty it.
          if (!Array.isArray(fresh?.items)) throw new Error('unreadable order response');
          const mapped = mapOrder(fresh);
          setIfCurrent(generation, {
            revision: mapped.revision,
            status: mapped.status,
            items: mapped.items,
            totalMinor: mapped.totalMinor,
            currency: mapped.currency,
            isAddingItem: false,
            error: removeItemErrorMessage(err, true),
          });
        } catch {
          setIfCurrent(generation, { isAddingItem: false, error: removeItemErrorMessage(err) });
        }
      }
    },

    sendToKitchen: async (employeeId: string) => {
      const generation = cartGeneration;
      const { orderId, revision, items } = get();
      if (!orderId || revision === null) {
        set({ error: 'Narudžba nema stavki za slanje.' });
        return;
      }
      const pending = items.filter((item) => item.status === 'pending');
      if (pending.length === 0) {
        set({ error: 'Nema novih stavki za slanje u kuhinju.' });
        return;
      }

      set({ isSending: true, error: null });
      try {
        // Send-to-kitchen also goes through the Site Gateway (offline slice 2) — see addProduct's
        // comment above. The gateway's local send-to-kitchen is itself idempotent (a repeat call
        // with nothing pending is a no-op), so no Idempotency-Key header is needed here.
        const order = await gatewayClient.post<OrderResponse>(
          `/orders/${orderId}/send-to-kitchen`,
          { employeeId }
        );
        const mapped = mapOrder(order);
        setIfCurrent(generation, {
          revision: mapped.revision,
          status: mapped.status,
          items: mapped.items,
          totalMinor: mapped.totalMinor,
          currency: mapped.currency,
          isSending: false,
        });
      } catch (err) {
        setIfCurrent(generation, {
          isSending: false,
          error: extractErrorMessage(err, 'Neuspešno slanje narudžbe u kuhinju.'),
        });
      }
    },

    reset: () => {
      // The cart now stands for a DIFFERENT table. Two separate things have to happen, and
      // the first one alone is not enough:
      //
      // 1. Drop the shared creation promise, so a later ensureOrder() starts a fresh order
      //    for the new table instead of adopting the previous table's.
      // 2. Bump the generation. Nulling the variable above does NOT cancel the promise — the
      //    POST is still in flight and its success path still runs. Without this bump, a slow
      //    POST /orders for table 5 that resolves after the cashier switched to table 8 writes
      //    table 5's orderId into table 8's cart, and the next "Add product" bills table 5.
      //    The bump makes every setIfCurrent() write from work started before this reset a
      //    no-op, so in-flight work can finish (and settle correctly on the server for the
      //    table it belongs to) without ever touching the new table's cart.
      cartGeneration += 1;
      inFlightOrderCreation = null;
      // A lookup for the previous table must neither block nor answer for the new one.
      tableLookupPending = false;
      tableLookup = null;
      set({
        tableId: null,
        tableLabel: null,
        orderId: null,
        revision: null,
        status: 'idle',
        items: [],
        totalMinor: 0,
        error: null,
        billChoices: [],
        // Must be cleared HERE, because the in-flight action that set them will no longer
        // clear them itself — its `setIfCurrent` is now a no-op. Leaving them true would
        // wedge the new table's cart behind a spinner that nothing ever turns off.
        isLoadingOrder: false,
        isCreatingOrder: false,
        isAddingItem: false,
        isSending: false,
      });
    },

    clearError: () => set({ error: null }),
  };
});

// Mirrors every cart change to the customer-display channel (see utils/customerDisplayChannel.ts).
// Subscribing to the store from outside its own body, rather than broadcasting inside each
// action, means every state change reaches the display exactly once regardless of which action
// produced it -- addProduct, removeItem, reset, a future action nobody has written yet -- with
// no risk of a new mutation being added later and silently forgetting to publish.
useCartStore.subscribe((state, previousState) => {
  if (
    state.items === previousState.items &&
    state.totalMinor === previousState.totalMinor &&
    state.tableLabel === previousState.tableLabel
  ) {
    return;
  }
  publishCustomerDisplaySnapshot({
    tableLabel: state.tableLabel,
    items: state.items.map((item) => ({
      id: item.id,
      productName: item.productName,
      quantity: item.quantity,
      lineTotalMinor: item.lineTotalMinor,
    })),
    totalMinor: state.totalMinor,
    currency: state.currency,
  });
});
