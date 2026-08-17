import { useEffect, useRef, useState } from 'react'
import { useNavigate } from 'react-router-dom'
import { NumericKeypad, TouchButton } from '@/components'
import { apiClient } from '@/api/client'
import { config } from '@/utils/config'
import { extractErrorMessage } from '@/utils/errors'
import { newIdempotencyKey } from '@/utils/idempotency'
import { formatMinor } from '@/utils/money'
import { useAuthStore, useCartStore } from '@/stores'
import { issueFiscalInvoice } from '@/services/fiscal'

const MAX_CASH_DIGITS = 9 // caps entry well above any realistic bill total
const FISCAL_RESULT_AUTO_CONTINUE_MS = 8000 // auto-advance so a busy cashier is never stuck here

interface FiscalResultBanner {
  variant: 'success' | 'warning' | 'error'
  message: string
  invoiceNumber?: string | null
  verificationUrl?: string | null
}

export function PaymentPage() {
  const navigate = useNavigate()
  const { user } = useAuthStore()
  const { orderId, locationId, items, totalMinor, currency, reset } = useCartStore()

  const [digits, setDigits] = useState('')
  const [isSubmitting, setIsSubmitting] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [fiscalResult, setFiscalResult] = useState<FiscalResultBanner | null>(null)
  const autoContinueTimer = useRef<ReturnType<typeof setTimeout> | null>(null)

  useEffect(() => {
    return () => {
      if (autoContinueTimer.current) clearTimeout(autoContinueTimer.current)
    }
  }, [])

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

  function handleContinue() {
    if (autoContinueTimer.current) clearTimeout(autoContinueTimer.current)
    reset()
    navigate('/orders', { replace: true })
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
    } catch (err) {
      setError(extractErrorMessage(err, 'Naplata nije uspela. Pokušajte ponovo.'))
      setIsSubmitting(false)
      return
    }

    // Payment is already captured at this point — everything below is
    // best-effort. Fiscal issuance runs in its own try/catch, entirely
    // separate from the payment try/catch above, and must never block or
    // roll back the completed payment. We hold the reset()/navigate() that
    // used to fire immediately after payment just long enough to show the
    // cashier the invoice number (or a clear "will retry later" notice)
    // before moving on to the next order.
    try {
      const document = await issueFiscalInvoice({
        tenantId: config.tenant.defaultTenantId,
        locationId,
        orderId,
        totalAmountMinor: totalMinor,
        items: items.map((item) => ({
          name: item.productName,
          // Placeholder: the catalog has no real per-product tax-category
          // field yet (real Serbian tax-category assignment is done
          // per-business by the tax admin), so every item gets the same
          // configurable default label for now.
          taxLabel: config.fiscal.defaultTaxLabel,
          totalAmountMinor: item.lineTotalMinor,
          unitPriceMinor: item.unitPriceMinor,
          quantity: item.quantity,
        })),
        payments: [{ amountMinor: totalMinor, paymentType: 'Cash' }],
        cashier: user.id,
      })

      if (document.status === 'succeeded') {
        setFiscalResult({
          variant: 'success',
          message: 'Fiskalni račun izdat.',
          invoiceNumber: document.invoice_number,
          verificationUrl: document.verification_url,
        })
      } else {
        setFiscalResult({
          variant: 'warning',
          message: 'Fiskalni račun će biti izdat naknadno.',
        })
      }
    } catch {
      setFiscalResult({
        variant: 'warning',
        message: 'Fiskalizacija trenutno nije uspela, biće ponovljena automatski. Uplata je uspešno evidentirana.',
      })
    }

    autoContinueTimer.current = setTimeout(handleContinue, FISCAL_RESULT_AUTO_CONTINUE_MS)
  }

  return (
    <div className="payment-page">
      <header className="pos-header">
        <h1>Naplata</h1>
        <TouchButton
          variant="secondary"
          size="sm"
          onClick={() => navigate('/orders')}
          disabled={isSubmitting || !!fiscalResult}
        >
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

      {fiscalResult ? (
        <div className="fiscal-result">
          <div
            className={`banner banner--${fiscalResult.variant === 'success' ? 'success' : fiscalResult.variant === 'error' ? 'error' : 'warning'}`}
            role="status"
          >
            <span>
              {fiscalResult.message}
              {fiscalResult.invoiceNumber ? ` Broj računa: ${fiscalResult.invoiceNumber}.` : ''}
            </span>
          </div>
          {fiscalResult.verificationUrl && (
            <div className="fiscal-result__detail">{fiscalResult.verificationUrl}</div>
          )}
          <TouchButton variant="success" size="xl" fullWidth onClick={handleContinue}>
            Nastavi
          </TouchButton>
        </div>
      ) : (
        <>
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
        </>
      )}
    </div>
  )
}
