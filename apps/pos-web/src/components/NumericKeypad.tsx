import { TouchButton } from './TouchButton';

interface NumericKeypadProps {
  /** Called with the digit tapped ('0'-'9'). */
  onDigit: (digit: string) => void;
  onBackspace: () => void;
  onClear: () => void;
  disabled?: boolean;
}

const DIGIT_ROWS = [
  ['1', '2', '3'],
  ['4', '5', '6'],
  ['7', '8', '9'],
];

/**
 * Large-target numeric keypad for quantity/PIN/cash entry — the touchscreen
 * POS flow must never require a physical keyboard for these core inputs.
 */
export function NumericKeypad({ onDigit, onBackspace, onClear, disabled }: NumericKeypadProps) {
  return (
    <div className="numeric-keypad">
      {DIGIT_ROWS.map((row) => (
        <div className="numeric-keypad-row" key={row.join('')}>
          {row.map((digit) => (
            <TouchButton
              key={digit}
              variant="secondary"
              size="xl"
              disabled={disabled}
              onClick={() => onDigit(digit)}
              className="numeric-keypad-key"
            >
              {digit}
            </TouchButton>
          ))}
        </div>
      ))}
      <div className="numeric-keypad-row">
        <TouchButton
          variant="secondary"
          size="xl"
          disabled={disabled}
          onClick={onClear}
          className="numeric-keypad-key"
        >
          C
        </TouchButton>
        <TouchButton
          variant="secondary"
          size="xl"
          disabled={disabled}
          onClick={() => onDigit('0')}
          className="numeric-keypad-key"
        >
          0
        </TouchButton>
        <TouchButton
          variant="secondary"
          size="xl"
          disabled={disabled}
          onClick={onBackspace}
          className="numeric-keypad-key"
        >
          ⌫
        </TouchButton>
      </div>
    </div>
  );
}
