/**
 * A real checkbox with its label; the whole label is the click area. Native and green (accent-color, controls.css)
 * like the switch that is on, because it says the same: this is backed up. A hint stands under the name, inside the
 * label, so it is read out with it.
 */
export function Checkbox(props: {
  checked: boolean;
  onChange(next: boolean): void;
  label: string;
  /** Quiet words under the label (the rhythm of a target), read out with it. */
  hint?: string;
  disabled?: boolean;
}) {
  return (
    <label className={props.disabled === true ? 'cb cb-off' : 'cb'}>
      <input
        type="checkbox"
        className="cb-input"
        checked={props.checked}
        disabled={props.disabled}
        onChange={(event) => props.onChange(event.currentTarget.checked)}
      />
      <span className="cb-text">
        <span className="cb-label">{props.label}</span>
        {/* The space keeps label and hint apart where they are read out together; the column does not show it. */}
        {props.hint !== undefined && <> <span className="cb-hint">{props.hint}</span></>}
      </span>
    </label>
  );
}
