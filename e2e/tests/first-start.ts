import { expect, type Page } from '@playwright/test';

// The assistant of the first start (20.12.2026): after the backup password and the emergency key come the steps „Ziele
// anlegen" (3), „Was wird wohin gesichert?" (4) and „Zeitplan je Ziel" (5), and only „Fertig" brings the overview. The
// specs that are about something else make their first target in step 3 as before and call `finishAssistant`; the
// assistant itself is walked in assistant.spec.ts.

/** The words of the assistant the walk reads; German unless a spec reads another language. */
export interface AssistantWords {
  /** The heading above the targets made, in step 3. */
  made: string;
  next: string;
  done: string;
  step(step: number): string;
}

const german: AssistantWords = {
  made: 'Angelegte Ziele',
  next: 'Weiter',
  done: 'Fertig',
  step: (step) => `Schritt ${step} von 5`,
};

/**
 * From step 3, once its first target is made, to the end of the assistant: on without choosing anything in step 4 and
 * without changing a schedule in step 5, so the installation stands as it did when the first target alone ended the
 * setup. The caller waits for the overview. Making a target takes a while: the list of step 3 gets 30 seconds.
 */
export async function finishAssistant(page: Page, words: AssistantWords = german): Promise<void> {
  await expect(page.getByRole('heading', { name: words.made, exact: true })).toBeVisible({ timeout: 30_000 });
  await page.getByRole('button', { name: words.next, exact: true }).click();
  await expect(page.getByText(words.step(4))).toBeVisible();
  await page.getByRole('button', { name: words.next, exact: true }).click();
  await expect(page.getByText(words.step(5))).toBeVisible();
  await page.getByRole('button', { name: words.done, exact: true }).click();
}
