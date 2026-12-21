import type { Page } from '@playwright/test';

// „Wiederherstellen“ since 21.12.2026: folders, containers and VMs stand on a tab each. The tab „Docker“ lists the
// containers to tick; „Dateien …“ of one leads to its states and files, as „Was“ did before.

/** On „Wiederherstellen“: the tab „Docker“, then „Dateien …“ of the container `name`: its states and files. */
export async function openContainerFiles(page: Page, name: string): Promise<void> {
  await page.getByRole('tab', { name: 'Docker', exact: true }).click();
  await page.getByRole('button', { name: `Einzelne Dateien von ${name} …`, exact: true }).click();
}

/** On „Wiederherstellen“: the tab „VMs“, which shows the states and files of the first VM. */
export async function openVmTab(page: Page): Promise<void> {
  await page.getByRole('tab', { name: 'VMs', exact: true }).click();
}
