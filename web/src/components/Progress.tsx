import type { JSX } from 'react';

/**
 * A bar of how much of a whole is done (design A6.13, T2.5): a pill. Hidden from screen readers: the sentence beside it
 * says the numbers („312 GB von 1,2 TB"). Without a total it stays empty; it is never more than full. `striped`: the
 * fill is striped, while a first upload runs (P6).
 */
export function Progress(props: { done: number; total: number | null; striped?: boolean }): JSX.Element {
  const share = props.total === null || props.total <= 0 ? 0 : Math.min(100, Math.max(0, (props.done / props.total) * 100));
  return (
    <div className={props.striped === true ? 'pr pr-striped' : 'pr'} aria-hidden="true">
      <div className="pr-fill" style={{ width: `${share}%` }} />
    </div>
  );
}
