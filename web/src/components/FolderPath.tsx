import { Fragment } from 'react';
import '../styles/folder-path.css';

/**
 * A folder path as one text that wraps only between folders: one piece per
 * folder, each with its separator, and a break chance after it. A piece
 * moves to the next line whole, so a hyphen or a space in a name does not
 * split it; only a piece longer than the whole line breaks inside. The text
 * is exactly the path.
 */
export function FolderPath(props: { path: string }): React.JSX.Element {
  const parts = props.path.split(/(?<=[\\/])/);
  return (
    <>
      {parts.map((part, index) => (
        <Fragment key={index}>
          <span className="path-piece">{part}</span>
          {index < parts.length - 1 && <wbr />}
        </Fragment>
      ))}
    </>
  );
}
