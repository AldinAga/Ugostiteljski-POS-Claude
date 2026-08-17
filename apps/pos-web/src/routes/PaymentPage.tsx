import { useState } from 'react'
import { useNavigate } from 'react-router-dom'
import { NumericKeypad, TouchButton } from '@/components'
import { apiClient } from '@/api/client'
import { config } from '@/utils/config'
import { extractErrorMessage } from '@/utils/errors'
import { newIdempotencyKey } from '@/utils/idempotency'
import { formatMinor } from '@/utils/money'
import { useAuthStore, useCartStore } from '@/stores'

const MAX_CASH_DIGITS = 9 // caps entry well above any realistic bill total

export function PaymentPage() {
  const navigate = useNavigate()
  const { user } = useAuthStore()
  const { orderId, locationId, totalMinor, currency, reset } = useCartStore()

  const [digits, setDigits] = useState('')
  const [isSubmitting, setIsSubmitting] = useState(false)
  const [error, setError] = useState<string | null>(null)

  const tenderedMinor = digits === '' ? 0 : Number(digits)
  const changeMinor = tenderedMinor - totalMinor
  const canPay = !isSubmitting && orderId && locationId && tenderedMinor >= totalMinor && totalMinor > 0

  if (!orderId || !locationId) {
    return (
      <div className="payment-page">
        <div className="banner banner--error">Nema aktivne narudžbe za naplatu.</div>
        <TouchButton variant="secondary" size="lg" onClick={() => navigate('/orders')}>
          Nazad na narudžbu
        </TouchButton>
      </div>
    )
  }

  async function handlePay() {
    if (!canPay || !user || !orderId || !locationId) return
    // Disable immediately (isSubmitting flips synchronously before the
    // network call resolves) so a double-tap can never fire two capture
    // requests — the Idempotency-Key header covers the network-retry case,
    // this covers the UI-level double-click case.
    setIsSubmitting(true)
    setError(null)
    try {
      await apiClient.post(
        '/payments',
        {
          tenantId: config.tenant.defaultTenantId,
          locationId,
          orderId,
          methodType: 'cash',
          amountMinor: totalMinor,
          currency,
          employeeId: user.id,
        },
        { headers: { 'Idempotency-Key': newIdempotencyKey() } },
      )
      reset()
      navigate('/orders', { replace: true })
    } catch (err) {
      setError(extractErrorMessage(err, 'Naplata nije uspela. Pokušajte ponovo.'))
      setIsSubmitting(false)
    }
  }

  return (
    <div className="payment-page">
      <header className="pos-header">
        <h1>Naplata</h1>
        <TouchButton variant="secondary" size="sm" onClick={() => navigate('/orders')} disabled={isSubmitting}>
          Nazad
        </TouchButton>
      </header>

      {error && (
        <div className="banner banner--error" role="alert">
          {error}
        </div>
      )}

      <div className="payment-summary">
        <div className="payment-row">
          <span>Za naplatu</span>
          <span>{formatMinor(totalMinor, currency)}</span>
        </div>
        <div className="payment-row payment-row--tendered">
          <span>Primljeno (gotovina)</span>
          <span>{formatMinor(tenderedMinor, currency)}</span>
        </div>
        <div className="payment-row payment-row--change">
          <span>Kusur</span>
          <span>{formatMinor(Math.max(changeMinor, 0), currency)}</span>
        </div>
      </div>

      <NumericKeypad
        disabled={isSubmitting}
        onDigit={(digit) => setDigits((prev) => (prev.length < MAX_CASH_DIGITS ? prev + digit : prev))}
        onBackspace={() => setDigits((prev) => prev.slice(0, -1))}
        onClear={() => setDigits('')}
      />

      <TouchButton
        variant="success"
        size="xl"
        fullWidth
        disabled={!canPay}
        onClick={handlePay}
        className="payment-submit"
      >
        {isSubmitting ? 'Obrada plaćanja…' : 'Naplati gotovinom'}
      </TouchButton>
    </div>
  )
}
