import { StateIcon } from './StateIcon.tsx';

/** The reason under a field: the error shape, then the sentence; read out when it appears. */
export function FieldError(props: { id: string; text: string | undefined }) {
  if (props.text === undefined) return null;
  return (
    <p className="ov-error ov-field-error" id={props.id} role="alert">
      <StateIcon kind="error" /> {props.text}
    </p>
  );
}

/** The ids a field is described by: its reason when there is one, and its hint. */
export function describedBy(...ids: (string | false)[]): string | undefined {
  const present = ids.filter((id): id is string => id !== false);
  return present.length === 0 ? undefined : present.join(' ');
}
