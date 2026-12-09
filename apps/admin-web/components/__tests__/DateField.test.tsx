import { useState } from 'react';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import DateField from '../DateField';

afterEach(cleanup);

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
    expect(screen.getByRole('alert').textContent).toBe('Unesite datum kao 13.11.2026.');
  });

  it('rejects dates above max', () => {
    const onChange = vi.fn();
    render(<Harness onChange={onChange} max="2026-11-13" />);
    fireEvent.change(screen.getByLabelText('Od'), { target: { value: '14.11.2026.' } });
    expect(onChange).not.toHaveBeenCalled();
    expect(screen.getByRole('alert').textContent).toMatch(/izvan/);
  });
});
