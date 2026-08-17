import { useState } from 'react'
import { NumericKeypad } from './NumericKeypad'
import { TouchButton } from './TouchButton'

interface QuantityModalProps {
  productName: string
  onConfirm: (quantity: number) => void
  onCancel: () => void
  isSubmitting?: boolean
}

const MAX_QUANTITY_DIGITS = 3 // caps entry at 999

export function QuantityModal({ productName, onConfirm, onCancel, isSubmitting }: QuantityModalProps) {
  const [digits, setDigits] = useState('')
  const quantity = digits === '' ? 1 : Math.max(1, Number(digits))

  return (
    <div className="modal-overlay" role="dialog" aria-modal="true">
      <div className="modal-card quantity-modal">
        <h2 className="modal-title">{productName}</h2>
        <p className="modal-subtitle">Unesite količinu (podrazumevano 1)</p>
        <div className="quantity-display">{digits === '' ? '1' : digits}</div>

        <NumericKeypad
          disabled={isSubmitting}
          onDigit={(digit) =>
            setDigits((prev) => (prev.length < MAX_QUANTITY_DIGITS ? prev + digit : prev))
          }
          onBackspace={() => setDigits((prev) => prev.slice(0, -1))}
          onClear={() => setDigits('')}
        />

        <div className="modal-actions">
          <TouchButton variant="secondary" size="lg" onClick={onCancel} disabled={isSubmitting}>
            Otkaži
          </TouchButton>
          <TouchButton
            variant="primary"
            size="lg"
            onClick={() => onConfirm(quantity)}
            disabled={isSubmitting}
          >
            {isSubmitting ? 'Dodavanje…' : `Dodaj (${quantity})`}
          </TouchButton>
        </div>
      </div>
    </div>
  )
}
