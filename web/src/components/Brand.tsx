import { t } from '../strings.ts';
import '../styles/shell.css';

/**
 * The logo and the app name (design A10): 34 px in the top bar, 40 px on the setup and login pages. The logo is
 * decoration, the name says it. `className` adds the spacing of the place it sits in.
 */
export function Brand(props: { className?: string; size?: 34 | 40 }) {
  const className = props.className === undefined ? 'shell-brand' : `shell-brand ${props.className}`;
  const size = props.size ?? 34;
  return (
    <div className={className}>
      <img className="shell-brand-logo" src="/logo-128.png" alt="" width={size} height={size} />
      <span className="shell-brand-name">{t.app.name}</span>
    </div>
  );
}
