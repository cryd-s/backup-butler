import { useEffect } from 'react';
import { ProgramDownloads } from '../components/ProgramDownloads.tsx';
import { t } from '../strings.ts';
import '../styles/shell.css';
import '../styles/help.css';

/** The sections in the order of Design 7.2. */
const ORDER = [
  'emergencyServer',
  'emergencyPc',
  'damaged',
  'cleanUp',
  'password',
  'update',
  'internet',
  'whoReads',
  'takenOver',
] as const;

/**
 * The page „Hilfe": nine sections, each a heading and its paragraphs, all from `t.help`. It asks the server for
 * nothing, so it opens in every state of the app; the band „Hilfe" of „Einstellungen" leads to it and to three of its
 * sections, each by its anchor (`/hilfe#password`): the page scrolls to that section when it loads.
 */
export function Help(): React.JSX.Element {
  useEffect(() => {
    let key: string;
    try {
      key = decodeURIComponent(window.location.hash.replace(/^#/, ''));
    } catch {
      // A malformed anchor (#50%) names no section.
      return;
    }
    if (key === '') return;
    const section = document.getElementById(key);
    // jsdom has no scrollIntoView.
    if (section !== null && typeof section.scrollIntoView === 'function') section.scrollIntoView({ block: 'start' });
  }, []);

  return (
    <div className="hp">
      <h1 className="shell-title">{t.help.title}</h1>
      {ORDER.map((key) => {
        const section = t.help.sections[key];
        return (
          <section key={key} id={key} className="hp-section" data-section={key}>
            <h2 className="hp-heading">{section.title}</h2>
            {section.paragraphs.map((paragraph, index) => (
              <p key={index} className="hp-text">
                {paragraph}
              </p>
            ))}
            {/* Etappe 19: the section on the program for the PC ends with its downloads. */}
            {key === 'emergencyPc' && <ProgramDownloads />}
          </section>
        );
      })}
      {/* Etappe 14, R23: the naming policy of Unraid wants its statement on the mark in the app as well. */}
      <p className="hp-note">{t.help.trademark}</p>
    </div>
  );
}
