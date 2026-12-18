import type { JSX, ReactNode } from 'react';
import { t } from '../strings.ts';
import { Icon } from './Icon.tsx';

/**
 * „Mehr dazu“ (T3.3): a paragraph that only some need, folded away. A real `<details>`; its content stays in the DOM,
 * so the browser's search finds it.
 */
export function More(props: { children: ReactNode }): JSX.Element {
  return (
    <details className="more">
      <summary>
        {t.common.moreAbout}
        <Icon name="chevron" size="s" />
      </summary>
      {props.children}
    </details>
  );
}
