import type { Page } from '@playwright/test';

// Etappe 11 (T9.3, L11): the settings open only „Ziele“ on a first visit and remember what is open in the browser's
// storage (`ub.settings.open`). The click tests find everything with every band open: `use.storageState` in
// playwright.config.ts presets that for the pages of the fixtures, but only for the origin of the project's own server.
// A page a spec opens itself (`browser.newPage`), or a page on another origin (server B of emergency.spec.ts), calls this
// right after it is made: the script runs before every load, on every origin the page visits.
//
// Etappe 12: the three groups of the overview („Ordner“, „Docker“, „VMs“) are closed on a first visit as well and
// remember their state in `ub.section.<kind>`. The same two places preset them open.

/**
 * Keeps every band of the settings open on `page`, as `{"all":true}` in `ub.settings.open`, and every group of the
 * overview, as `open` in `ub.section.<kind>`.
 */
export async function keepSettingsOpen(page: Page): Promise<void> {
  await page.addInitScript(() => {
    localStorage.setItem('ub.settings.open', '{"all":true}');
    for (const kind of ['folders', 'docker', 'vms']) localStorage.setItem(`ub.section.${kind}`, 'open');
  });
}
