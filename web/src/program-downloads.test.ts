import { describe, expect, it } from 'vitest';
import {
  PROGRAM_RELEASE,
  PROGRAM_RELEASES_ADDRESS,
  PROGRAM_RELEASES_URL,
  PROGRAM_SYSTEMS,
  PROJECT_ADDRESS,
  PROJECT_URL,
  programDownloadUrl,
} from './program-downloads.ts';

describe('program downloads', () => {
  it('names the four systems the release has a ZIP for', () => {
    expect([...PROGRAM_SYSTEMS]).toEqual(['windows', 'mac-apple', 'mac-intel', 'linux']);
  });

  it('builds the address of a ZIP from the tag of the release and the name of its file', () => {
    expect(programDownloadUrl('windows', '9.8.7')).toBe(
      `${PROJECT_URL}/releases/download/programm-v9.8.7/Wiederherstellen-9.8.7-windows.zip`,
    );
    expect(programDownloadUrl('mac-apple', '9.8.7')).toBe(
      `${PROJECT_URL}/releases/download/programm-v9.8.7/Wiederherstellen-9.8.7-mac-apple.zip`,
    );
  });

  it('links to the released version when none is named', () => {
    expect(PROGRAM_RELEASE).toMatch(/^[0-9]+\.[0-9]+\.[0-9]+$/);
    for (const system of PROGRAM_SYSTEMS) {
      expect(programDownloadUrl(system)).toBe(programDownloadUrl(system, PROGRAM_RELEASE));
    }
  });

  it('has the page of all releases, as a link and as a reader types it', () => {
    expect(PROJECT_URL).toBe(`https://${PROJECT_ADDRESS}`);
    expect(PROJECT_ADDRESS).toMatch(/^github\.com\/[^/]+\/[^/]+$/);
    expect(PROGRAM_RELEASES_ADDRESS).toBe(`${PROJECT_ADDRESS}/releases`);
    expect(PROGRAM_RELEASES_URL).toBe(`${PROJECT_URL}/releases`);
  });
});
