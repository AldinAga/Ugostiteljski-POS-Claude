import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { Product } from './catalog'

const getMock = vi.fn()
const postMock = vi.fn()
const patchMock = vi.fn()
const gatewayPostMock = vi.fn()

vi.mock('@/api/client', () => ({
  apiClient: {
    get: (...args: unknown[]) => getMock(...args),
    post: (...args: unknown[]) => postMock(...args),
    patch: (...args: unknown[]) => patchMock(...args),
  },
}))

vi.mock('@/api/gatewayClient', () => ({
  gatewayClient: {
    post: (...args: unknown[]) => gatewayPostMock(...args),
  },
}))

/**
 * Offline slice 2 (see docs/superpowers/specs/2026-08-18-offline-order-creation.md):
 * addProduct/sendToKitchen now route through the Site Gateway (gatewayPostMock), same as
 * ensureOrder already did in slice 1 — not through cloud-api (postMock) directly.
 */

vi.mock('@/utils/config', () => ({
  config: {
    tenant: { defaultTenantId: 'tenant-1' },
    api: { baseUrl: 'http://localhost', timeout: 1000 },
  },
}))

const { useCartStore } = await import('./cart')

const product: Product = {
  id: 'prod-1',
  categoryId: 'cat-1',
  name: 'Espresso',
  basePriceMinor: 25000,
  currency: 'RSD',
  isActive: true,
  displayOrder: 0,
}

function resetStore() {
  useCartStore.setState({
    locationId: null,
    orderId: null,
    revision: null,
    status: 'idle',
    items: [],
    totalMinor: 0,
    currency: 'RSD',
    isResolvingLocation: false,
    isCreatingOrder: false,
    isAddingItem: false,
    isSending: false,
    error: null,
  })
}

describe('useCartStore', () => {
  beforeEach(() => {
    getMock.mockReset()
    postMock.mockReset()
    patchMock.mockReset()
    gatewayPostMock.mockReset()
    resetStore()
  })

  it('resolves and caches the tenant location id', async () => {
    getMock.mockResolvedValueOnce([{ id: 'loc-1' }])

    const id = await useCartStore.getState().resolveLocationId()
    expect(id).toBe('loc-1')
    expect(useCartStore.getState().locationId).toBe('loc-1')

    // Second call must not re-fetch — the id is cached on the store.
    await useCartStore.getState().resolveLocationId()
    expect(getMock).toHaveBeenCalledTimes(1)
  })

  it('creates the order and adds the item via the Site Gateway (local-first, both slices)', async () => {
    getMock.mockResolvedValueOnce([{ id: 'loc-1' }])
    gatewayPostMock.mockResolvedValueOnce({
      id: 'order-1',
      revision: 1,
      status: 'open',
      currency: 'RSD',
      totalMinor: 0,
      items: [],
    })
    gatewayPostMock.mockResolvedValueOnce({
      id: 'order-1',
      revision: 2,
      status: 'open',
      currency: 'RSD',
      totalMinor: 25000,
      items: [
        {
          id: 'item-1',
          productId: 'prod-1',
          productName: 'Espresso',
          quantity: 1,
          unitPriceMinor: 25000,
          lineTotalMinor: 25000,
          status: 'pending',
        },
      ],
    })

    await useCartStore.getState().addProduct(product, 1, 'emp-1')

    // Order CREATE goes to the Site Gateway (local-first, slice 1).
    expect(gatewayPostMock).toHaveBeenCalledTimes(2)
    expect(gatewayPostMock).toHaveBeenNthCalledWith(
      1,
      '/orders',
      expect.objectContaining({
        id: expect.any(String),
        tenantId: 'tenant-1',
        locationId: 'loc-1',
        employeeId: 'emp-1',
      }),
    )
    // Adding the item also goes through the Site Gateway now (slice 2), not cloud-api directly.
    expect(gatewayPostMock).toHaveBeenNthCalledWith(
      2,
      '/orders/order-1/items',
      expect.objectContaining({ id: expect.any(String), productId: 'prod-1', quantity: 1 }),
    )
    expect(postMock).not.toHaveBeenCalled()

    const state = useCartStore.getState()
    expect(state.orderId).toBe('order-1')
    expect(state.revision).toBe(2)
    expect(state.items).toHaveLength(1)
    expect(state.totalMinor).toBe(25000)
    expect(state.error).toBeNull()
  })

  it('reuses the existing order on a second addProduct call (no duplicate order-create)', async () => {
    useCartStore.setState({ locationId: 'loc-1', orderId: 'order-1', revision: 3, status: 'open' })
    gatewayPostMock.mockResolvedValueOnce({
      id: 'order-1',
      revision: 4,
      status: 'open',
      currency: 'RSD',
      totalMinor: 50000,
      items: [
        {
          id: 'item-2',
          productId: 'prod-1',
          productName: 'Espresso',
          quantity: 2,
          unitPriceMinor: 25000,
          lineTotalMinor: 50000,
          status: 'pending',
        },
      ],
    })

    await useCartStore.getState().addProduct(product, 2, 'emp-1')

    expect(gatewayPostMock).toHaveBeenCalledTimes(1)
    expect(gatewayPostMock).toHaveBeenCalledWith(
      '/orders/order-1/items',
      expect.objectContaining({ quantity: 2 }),
    )
  })

  it('surfaces an error and does not hang when adding an item fails', async () => {
    useCartStore.setState({ locationId: 'loc-1', orderId: 'order-1', revision: 3, status: 'open' })
    gatewayPostMock.mockRejectedValueOnce(new Error('boom'))

    await useCartStore.getState().addProduct(product, 1, 'emp-1')

    const state = useCartStore.getState()
    expect(state.isAddingItem).toBe(false)
    expect(state.error).toBeTruthy()
  })

  it('sends only pending items to the kitchen and refuses to send with nothing pending', async () => {
    useCartStore.setState({
      locationId: 'loc-1',
      orderId: 'order-1',
      revision: 2,
      status: 'open',
      items: [],
    })

    await useCartStore.getState().sendToKitchen('emp-1')
    expect(gatewayPostMock).not.toHaveBeenCalled()
    expect(useCartStore.getState().error).toMatch(/nema/i)

    useCartStore.setState({
      items: [
        {
          id: 'item-1',
          productId: 'prod-1',
          productName: 'Espresso',
          quantity: 1,
          unitPriceMinor: 25000,
          lineTotalMinor: 25000,
          status: 'pending',
        },
      ],
      error: null,
    })
    gatewayPostMock.mockResolvedValueOnce({
      id: 'order-1',
      revision: 3,
      status: 'sent',
      currency: 'RSD',
      totalMinor: 25000,
      items: [
        {
          id: 'item-1',
          productId: 'prod-1',
          productName: 'Espresso',
          quantity: 1,
          unitPriceMinor: 25000,
          lineTotalMinor: 25000,
          status: 'sent',
        },
      ],
    })

    await useCartStore.getState().sendToKitchen('emp-1')

    // Send-to-kitchen also goes through the Site Gateway now (slice 2) — no Idempotency-Key
    // header needed, the gateway's local send-to-kitchen is itself idempotent.
    expect(gatewayPostMock).toHaveBeenCalledWith('/orders/order-1/send-to-kitchen', { employeeId: 'emp-1' })
    expect(postMock).not.toHaveBeenCalled()
    expect(useCartStore.getState().status).toBe('sent')
  })

  it('reset() clears the order but not the cached location', () => {
    useCartStore.setState({
      locationId: 'loc-1',
      orderId: 'order-1',
      revision: 5,
      status: 'sent',
      items: [
        {
          id: 'item-1',
          productId: 'prod-1',
          productName: 'Espresso',
          quantity: 1,
          unitPriceMinor: 25000,
          lineTotalMinor: 25000,
          status: 'sent',
        },
      ],
      totalMinor: 25000,
    })

    useCartStore.getState().reset()

    const state = useCartStore.getState()
    expect(state.orderId).toBeNull()
    expect(state.revision).toBeNull()
    expect(state.items).toEqual([])
    expect(state.status).toBe('idle')
    expect(state.locationId).toBe('loc-1')
  })
})
