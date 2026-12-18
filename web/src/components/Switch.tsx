import { useId } from 'react';

/**
 * On/off switch. A native button, so click, Space and Enter all toggle it. `showLabel`: the label stands beside it
 * (design A6.9) and names it; without it the label is only read out.
 */
export function Switch(props: {
  checked: boolean;
  onChange(next: boolean): void;
  label: string;
  disabled?: boolean;
  /** The ids of what explains the switch, its error among them. */
  describedBy?: string;
  showLabel?: boolean;
}) {
  const id = useId();
  const shown = props.showLabel === true;
  const button = (
    <button
      type="button"
      role="switch"
      id={shown ? id : undefined}
      className="ov-switch"
      aria-checked={props.checked}
      aria-label={shown ? undefined : props.label}
      aria-describedby={props.describedBy}
      disabled={props.disabled}
      onClick={() => props.onChange(!props.checked)}
    />
  );
  if (!shown) return button;
  return (
    <div className="sw-row">
      {button}
      <label className="sw-label" htmlFor={id}>
        {props.label}
      </label>
    </div>
  );
}
