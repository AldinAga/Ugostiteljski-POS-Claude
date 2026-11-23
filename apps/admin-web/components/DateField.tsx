'use client';

import { useEffect, useId, useRef, useState } from 'react';
import { CalendarDays } from 'lucide-react';
import { formatSerbianDate, parseSerbianDate } from '@/lib/date-input';

interface DateFieldProps {
  /** ISO "yyyy-mm-dd". Pass for a controlled field. */
  value?: string;
  /** ISO initial value for an uncontrolled field (e.g. inside a FormData form). */
  defaultValue?: string;
  /** Called only with a valid ISO date (or '' when `optional` and the field was cleared). */
  onChange?: (iso: string) => void;
  /** Submitted as ISO "yyyy-mm-dd" through a hidden input, so FormData keeps working. */
  name?: string;
  id?: string;
  'aria-label'?: string;
  min?: string;
  max?: string;
  /** Allows clearing the field; otherwise an empty text keeps the last valid value. */
  optional?: boolean;
  className?: string;
}

const FORMAT_ERROR = 'Unesite datum kao 13.11.2026.';
const RANGE_ERROR = 'Datum je izvan dozvoljenog opsega.';

export default function DateField({
  value,
  defaultValue = '',
  onChange,
  name,
  id,
  'aria-label': ariaLabel,
  min,
  max,
  optional = false,
  className = '',
}: DateFieldProps) {
  const autoId = useId();
  const inputId = id ?? autoId;
  const errorId = `${inputId}-error`;
  const pickerRef = useRef<HTMLInputElement>(null);
  const isControlled = value !== undefined;

  const [iso, setIso] = useState(value ?? defaultValue);
  const [text, setText] = useState(formatSerbianDate(value ?? defaultValue));
  const [error, setError] = useState<string | null>(null);

  // Follow the parent (range reset, automatic range) unless the user is mid-edit on the same value.
  useEffect(() => {
    if (!isControlled || value === iso) return;
    setIso(value);
    setText(formatSerbianDate(value));
    setError(null);
  }, [value, isControlled, iso]);

  function check(candidate: string): string | null {
    if (min && candidate < min) return RANGE_ERROR;
    if (max && candidate > max) return RANGE_ERROR;
    return null;
  }

  function commit(next: string) {
    setIso(next);
    onChange?.(next);
  }

  function onType(raw: string) {
    setText(raw);
    if (raw.trim() === '' && optional) {
      setError(null);
      commit('');
      return;
    }
    const parsed = parseSerbianDate(raw);
    if (parsed === null) return; // the error is shown on blur, not while typing
    const rangeError = check(parsed);
    setError(rangeError);
    if (!rangeError) commit(parsed);
  }

  function onBlur() {
    if (text.trim() === '' && optional) return;
    const parsed = parseSerbianDate(text);
    if (parsed === null) {
      setError(FORMAT_ERROR);
      return;
    }
    const rangeError = check(parsed);
    setError(rangeError);
    if (!rangeError) setText(formatSerbianDate(parsed));
  }

  function onPick(picked: string) {
    if (!picked) return;
    setText(formatSerbianDate(picked));
    setError(null);
    commit(picked);
  }

  function openPicker() {
    const el = pickerRef.current;
    if (!el) return;
    if (typeof el.showPicker === 'function') {
      try {
        el.showPicker();
        return;
      } catch {
        // showPicker throws when not user-activated or unsupported; fall through to click().
      }
    }
    el.click();
  }

  return (
    <div className="flex flex-col">
      <div className="relative">
        <input
          id={inputId}
          type="text"
          inputMode="numeric"
          autoComplete="off"
          placeholder="dd.mm.gggg."
          aria-label={ariaLabel}
          aria-invalid={error ? true : undefined}
          aria-describedby={error ? errorId : undefined}
          value={text}
          onChange={(e) => onType(e.target.value)}
          onBlur={onBlur}
          className={`w-full rounded border py-2 pl-3 pr-10 text-sm focus:outline-none focus-visible:ring-2 focus-visible:ring-primary-600 dark:border-gray-600 dark:bg-gray-900 dark:focus-visible:ring-primary-500 ${
            error ? 'border-red-500' : ''
          } ${className}`}
        />
        <button
          type="button"
          onClick={openPicker}
          aria-label="Otvori kalendar"
          className="absolute inset-y-0 right-0 flex w-9 items-center justify-center rounded text-gray-500 hover:text-gray-900 focus:outline-none focus-visible:ring-2 focus-visible:ring-primary-600 dark:text-gray-400 dark:hover:text-white dark:focus-visible:ring-primary-500"
        >
          <CalendarDays className="h-4 w-4" aria-hidden />
        </button>
        {/* Native picker only; the visible text above is always Serbian-formatted. */}
        <input
          ref={pickerRef}
          type="date"
          tabIndex={-1}
          aria-hidden
          value={iso}
          min={min}
          max={max}
          onChange={(e) => onPick(e.target.value)}
          className="pointer-events-none absolute bottom-0 right-0 h-0 w-0 opacity-0"
        />
        {name && <input type="hidden" name={name} value={iso} />}
      </div>
      {error && (
        <p id={errorId} role="alert" className="mt-1 text-xs text-red-600">
          {error}
        </p>
      )}
    </div>
  );
}
