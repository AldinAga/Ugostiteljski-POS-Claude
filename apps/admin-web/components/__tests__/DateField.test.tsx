import { useState } from 'react';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import DateField from '../DateField';

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(new Date(2027, 2, 5, 12));
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

function Harness({ onChange, max }: { onChange: (iso: string) => void; max?: string }) {
  const [v, setV] = useState('2026-11-13');
  return (
    <>
      <label htmlFor="d">Od</label>
      <DateField
        id="d"
        value={v}
        max={max}
        onChange={(iso) => {
          setV(iso);
          onChange(iso);
        }}
      />
    </>
  );
}

describe('DateField', () => {
  it('shows the ISO value in the Serbian format, labelled', () => {
    render(<Harness onChange={vi.fn()} />);
    expect((screen.getByLabelText('Od') as HTMLInputElement).value).toBe('13.11.2026.');
  });

  it('reports ISO for valid typed input, with or without the trailing dot', () => {
    const onChange = vi.fn();
    render(<Harness onChange={onChange} />);
    const input = screen.getByLabelText('Od');
    fireEvent.change(input, { target: { value: '5.3.2026' } });
    expect(onChange).toHaveBeenLastCalledWith('2026-03-05');
  });

  it('keeps the last valid value and flags invalid input on blur', () => {
    const onChange = vi.fn();
    render(<Harness onChange={onChange} />);
    const input = screen.getByLabelText('Od');
    fireEvent.change(input, { target: { value: '31.02.2026.' } });
    fireEvent.blur(input);
    expect(onChange).not.toHaveBeenCalled();
    expect(input.getAttribute('aria-invalid')).toBe('true');
    // Expectation is a literal for the frozen day, so a hard-coded example fails here.
    expect(screen.getByRole('alert').textContent).toBe('Unesite datum kao 05.03.2027.');
  });

  it('keeps invalid text editable and exposes the error in the existing message slot', () => {
    render(<Harness onChange={vi.fn()} />);
    const input = screen.getByLabelText<HTMLInputElement>('Od');
    const slot = document.getElementById(`${input.id}-error`);
    expect(slot?.textContent).toBe('');
    fireEvent.change(input, { target: { value: '31.02.2026.' } });
    fireEvent.blur(input);
    const alert = screen.getByRole('alert');
    expect(input.value).toBe('31.02.2026.');
    expect(input.getAttribute('aria-describedby')).toBe(alert.id);
    expect(alert).toBe(slot);
  });

  it('clears the error as soon as the text becomes valid or empty', () => {
    render(<Harness onChange={vi.fn()} />);
    const input = screen.getByLabelText('Od');
    fireEvent.change(input, { target: { value: '31.02.2026.' } });
    fireEvent.blur(input);
    fireEvent.change(input, { target: { value: '30.01.2026.' } });
    expect(screen.queryByRole('alert')).toBeNull();
    expect(input.getAttribute('aria-invalid')).toBeNull();

    fireEvent.change(input, { target: { value: '31.02.2026.' } });
    fireEvent.blur(input);
    expect(screen.getByRole('alert')).toBeTruthy();
    fireEvent.change(input, { target: { value: '' } });
    fireEvent.blur(input);
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('rejects dates above max', () => {
    const onChange = vi.fn();
    render(<Harness onChange={onChange} max="2026-11-13" />);
    fireEvent.change(screen.getByLabelText('Od'), { target: { value: '14.11.2026.' } });
    expect(onChange).not.toHaveBeenCalled();
    expect(screen.getByRole('alert').textContent).toMatch(/izvan/);
  });
});
