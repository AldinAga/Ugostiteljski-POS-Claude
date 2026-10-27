import {
  noteHeadingFor,
  quickNotesFor,
  toggleQuickNote,
  type PrepArea,
} from '@/utils/modifierSelection';

interface ItemNoteFieldProps {
  value: string;
  onChange: (value: string) => void;
  disabled?: boolean;
  /** Where the item is made; picks the quick notes and the heading (see prepAreaOf). */
  prepArea: PrepArea;
}

/** Quick-note chips plus free text; the chips write into the same text so both stay editable. */
export function ItemNoteField({ value, onChange, disabled, prepArea }: ItemNoteFieldProps) {
  const active = value.split(',').map((p) => p.trim());
  const heading = noteHeadingFor(prepArea);
  return (
    <div className="item-note">
      <span className="item-section-title">{heading}</span>
      <div className="item-chips" role="group" aria-label="Brze napomene">
        {quickNotesFor(prepArea).map((chip) => (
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
        placeholder="Dodatna napomena"
        value={value}
        disabled={disabled}
        onChange={(e) => onChange(e.target.value)}
        aria-label={heading}
      />
    </div>
  );
}
