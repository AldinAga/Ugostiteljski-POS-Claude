import { QUICK_NOTES, toggleQuickNote } from '@/utils/modifierSelection';

interface ItemNoteFieldProps {
  value: string;
  onChange: (value: string) => void;
  disabled?: boolean;
}

/** Quick-note chips plus free text; the chips write into the same text so both stay editable. */
export function ItemNoteField({ value, onChange, disabled }: ItemNoteFieldProps) {
  const active = value.split(',').map((p) => p.trim());
  return (
    <div className="item-note">
      <span className="item-section-title">Napomena za kuhinju</span>
      <div className="item-chips" role="group" aria-label="Brze napomene">
        {QUICK_NOTES.map((chip) => (
          <button
            key={chip}
            type="button"
            className={`item-chip${active.includes(chip) ? ' item-chip--on' : ''}`}
            aria-pressed={active.includes(chip)}
            disabled={disabled}
            onClick={() => onChange(toggleQuickNote(value, chip))}
          >
            {chip}
          </button>
        ))}
      </div>
      <input
        className="item-note-input"
        type="text"
        maxLength={200}
        placeholder="Npr. bez šećera"
        value={value}
        disabled={disabled}
        onChange={(e) => onChange(e.target.value)}
        aria-label="Napomena za kuhinju"
      />
    </div>
  );
}
