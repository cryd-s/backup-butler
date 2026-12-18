import { render } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import { FolderPath } from './FolderPath.tsx';

function piecesOf(path: string) {
  const { container } = render(
    <p>
      <FolderPath path={path} />
    </p>,
  );
  const box = container.querySelector('p')!;
  return { box, pieces: [...box.querySelectorAll('.path-piece')].map((piece) => piece.textContent) };
}

describe('FolderPath', () => {
  it('shows the path exactly, one piece per folder, each ending with its separator', () => {
    const path = '/mnt/disk2/Backups/Server-Sicherung/unraid';
    const { box, pieces } = piecesOf(path);
    expect(box.textContent).toBe(path);
    // „Server-Sicherung/" is one piece: it moves to the next line whole, the hyphen does not split it.
    expect(pieces).toEqual(['/', 'mnt/', 'disk2/', 'Backups/', 'Server-Sicherung/', 'unraid']);
  });

  it('offers a break chance after each separator and nowhere else', () => {
    const { box } = piecesOf('/mnt/disk2/Backups/Server-Sicherung/unraid');
    const breaks = box.querySelectorAll('wbr');
    expect(breaks).toHaveLength(5);
    for (const place of breaks) expect(place.previousSibling?.textContent?.endsWith('/')).toBe(true);
  });

  it('splits a Windows path at its backslashes', () => {
    expect(piecesOf('C:\\Temp\\ub-demo\\mnt\\ziel').pieces).toEqual(['C:\\', 'Temp\\', 'ub-demo\\', 'mnt\\', 'ziel']);
  });

  it('keeps spaces in a folder name as they are', () => {
    const path = '/mnt/user/Meine  Fotos /alt';
    const { box, pieces } = piecesOf(path);
    expect(box.textContent).toBe(path);
    expect(pieces).toEqual(['/', 'mnt/', 'user/', 'Meine  Fotos /', 'alt']);
  });
});
