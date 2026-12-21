import { expect, test } from '@playwright/test';
import type { Browser, BrowserContext, Page } from '@playwright/test';
import { de } from '../../web/src/strings.de.ts';
import { en } from '../../web/src/strings.en.ts';
import { finishAssistant } from './first-start.ts';

// Etappe 14: the choice of language with a real browser, on a server of its own (playwright.config.ts: `sprache`).
// A fresh server answers `auto` at /lang.js: the page follows the language of the browser and shows two buttons, and the
// account made in it stores that language for the whole server. From then on the server decides, whatever the browser
// says; „Einstellungen“ switches it. Every text comes from `de` and `en`, none is typed here; what the pages must NOT
// show is checked with the other language's text. The tests share the server and run in this order.

type Texts = typeof de;
type Locale = 'de-DE' | 'en-US';

const USER = 'chef';
const PASSWORD = 'langes-passwort-1';
const BACKUP_PASSWORD = 'anderes-passwort-2';

test.describe.configure({ mode: 'serial' });

/** The time before and after the backup of part 1: the day the log shows (the two differ only across midnight). */
const ran = { before: new Date(), after: new Date() };

/** A browser of its own on the server's address: no cookies, no memory of a language, every band and group open. */
async function visitor(browser: Browser, baseURL: string, locale: Locale): Promise<BrowserContext> {
  return browser.newContext({
    baseURL,
    locale,
    viewport: { width: 1280, height: 800 },
    storageState: {
      cookies: [],
      origins: [
        {
          origin: baseURL,
          localStorage: [
            { name: 'ub.settings.open', value: '{"all":true}' },
            { name: 'ub.section.folders', value: 'open' },
            { name: 'ub.section.docker', value: 'open' },
            { name: 'ub.section.vms', value: 'open' },
          ],
        },
      ],
    },
  });
}

/** Every console error and every error of the page, a violation of the Content-Security-Policy among them. */
function watch(page: Page): string[] {
  const problems: string[] = [];
  page.on('console', (m) => { if (m.type() === 'error' || m.type() === 'warning') problems.push(`${m.type()}: ${m.text()} [${m.location().url}]`); });
  page.on('pageerror', (e) => problems.push(`${e.name}: ${e.message}`));
  return problems;
}

/** The language of the page itself: the words of the document, and what the server named in /lang.js. */
async function expectLanguage(page: Page, lang: 'de' | 'en'): Promise<void> {
  await expect(page.locator('html')).toHaveAttribute('data-ub-lang', lang);
  await expect(page.locator('html')).toHaveAttribute('lang', lang);
}

/** The sign-in page in `texts`, then the sign-in. */
async function signIn(page: Page, texts: Texts, other: Texts): Promise<void> {
  await page.goto('/');
  await expect(page.getByRole('heading', { name: texts.login.title })).toBeVisible();
  await expect(page.getByRole('heading', { name: other.login.title })).toHaveCount(0);
  await page.getByLabel(texts.login.username).fill(USER);
  await page.getByLabel(texts.login.password).fill(PASSWORD);
  await page.getByRole('button', { name: texts.login.submit }).click();
}

/** The menu and the three pages overview, restore and log, in `texts` and not in `other`. */
async function expectPages(page: Page, texts: Texts, other: Texts): Promise<void> {
  const menu = page.getByRole('navigation', { name: texts.nav.label });
  await expect(menu).toBeVisible();
  for (const name of ['overview', 'restore', 'log', 'settings'] as const) {
    await expect(menu.getByRole('link', { name: texts.nav[name], exact: true })).toBeVisible();
    await expect(menu.getByRole('link', { name: other.nav[name], exact: true })).toHaveCount(0);
  }
  await expect(page.getByRole('button', { name: texts.nav.logout, exact: true })).toBeVisible();
  await expect(page.getByRole('button', { name: other.nav.logout, exact: true })).toHaveCount(0);

  await menu.getByRole('link', { name: texts.nav.overview, exact: true }).click();
  await expect(page.getByRole('heading', { name: texts.overview.health.ok })).toBeVisible();
  await expect(page.getByRole('heading', { name: other.overview.health.ok })).toHaveCount(0);
  await expect(page.getByRole('button', { name: texts.overview.backupNow })).toBeVisible();
  await expect(page.getByRole('button', { name: other.overview.backupNow })).toHaveCount(0);

  await menu.getByRole('link', { name: texts.nav.restore, exact: true }).click();
  await expect(page.getByRole('heading', { level: 1, name: texts.restore.title })).toBeVisible();
  await expect(page.getByRole('heading', { level: 1, name: other.restore.title })).toHaveCount(0);

  await menu.getByRole('link', { name: texts.nav.log, exact: true }).click();
  await expect(page.getByRole('heading', { level: 1, name: texts.log.title })).toBeVisible();
  await expect(page.getByRole('heading', { level: 1, name: other.log.title })).toHaveCount(0);
  await expect(page.getByRole('columnheader', { name: texts.log.columns.result })).toBeVisible();
  await expect(page.getByRole('columnheader', { name: other.log.columns.result })).toHaveCount(0);
}

/** In „Einstellungen“ the row `texts.settings.language`: its two buttons, the one of `chosen` pressed. */
async function languageRow(page: Page, texts: Texts, chosen: 'de' | 'en') {
  await page.getByRole('navigation', { name: texts.nav.label }).getByRole('link', { name: texts.nav.settings, exact: true }).click();
  await expect(page.getByRole('heading', { level: 1, name: texts.settings.title })).toBeVisible();
  const row = page.getByRole('group', { name: texts.settings.language.title });
  await expect(row.getByRole('button', { name: 'Deutsch', exact: true })).toHaveAttribute(
    'aria-pressed',
    String(chosen === 'de'),
  );
  await expect(row.getByRole('button', { name: 'English', exact: true })).toHaveAttribute('aria-pressed', String(chosen === 'en'));
  return row;
}

test('sprache, part 1: a fresh server and an English browser: English, two buttons, the account in English', async ({ browser, baseURL }) => {
  // The backup setup and one backup with the real backup program.
  test.setTimeout(240_000);
  const context = await visitor(browser, baseURL!, 'en-US');
  const page = await context.newPage();
  const problems = watch(page);

  // The server leaves the choice to the browser: `auto`, and the browser says English.
  await page.goto('/');
  await expect(page.getByRole('heading', { name: en.setup.title })).toBeVisible();
  await expect(page.locator('html')).toHaveAttribute('data-ub-lang', 'auto');
  await expect(page.getByRole('heading', { name: de.setup.title })).toHaveCount(0);
  const buttons = page.getByRole('group', { name: en.setup.language });
  const deutsch = buttons.getByRole('button', { name: 'Deutsch', exact: true });
  const english = buttons.getByRole('button', { name: 'English', exact: true });
  await expect(deutsch).toHaveAttribute('aria-pressed', 'false');
  await expect(english).toHaveAttribute('aria-pressed', 'true');

  // „Deutsch“: the page is German, with its own button pressed; „English“ brings the English one back.
  await deutsch.click();
  await expect(page.getByRole('heading', { name: de.setup.title })).toBeVisible();
  await expect(page.getByRole('heading', { name: en.setup.title })).toHaveCount(0);
  await expect(page.getByLabel(de.setup.username)).toBeVisible();
  const germanButtons = page.getByRole('group', { name: de.setup.language });
  await expect(germanButtons.getByRole('button', { name: 'Deutsch', exact: true })).toHaveAttribute('aria-pressed', 'true');
  await expect(germanButtons.getByRole('button', { name: 'English', exact: true })).toHaveAttribute('aria-pressed', 'false');
  await germanButtons.getByRole('button', { name: 'English', exact: true }).click();
  await expect(page.getByRole('heading', { name: en.setup.title })).toBeVisible();
  await expect(page.getByRole('heading', { name: de.setup.title })).toHaveCount(0);
  await expect(page.getByRole('group', { name: en.setup.language }).getByRole('button', { name: 'English', exact: true })).toHaveAttribute(
    'aria-pressed',
    'true',
  );

  // The account, in English.
  await page.getByLabel(en.setup.username).fill(USER);
  await page.getByLabel(en.setup.password, { exact: true }).fill(PASSWORD);
  await page.getByLabel(en.setup.passwordRepeat).fill(PASSWORD);
  await page.getByRole('button', { name: en.setup.submit }).click();

  // The backup setup in English: the choice, the backup password, the emergency key, the first destination.
  await page.getByRole('button', { name: en.connect.choiceNew }).click();
  await expect(page.getByText(en.setupBackup.step(1))).toBeVisible();
  await expect(page.getByRole('heading', { name: en.setupBackup.password.title })).toBeVisible();
  await page.getByLabel(en.setupBackup.password.password, { exact: true }).fill(BACKUP_PASSWORD);
  await page.getByLabel(en.setupBackup.password.repeat).fill(BACKUP_PASSWORD);
  await page.getByRole('button', { name: en.setupBackup.password.submit }).click();
  await expect(page.getByText(en.setupBackup.step(2))).toBeVisible();
  await expect(page.getByRole('heading', { name: en.setupBackup.key.title })).toBeVisible();
  await page.getByLabel(en.setupBackup.key.saved).check();
  await page.getByRole('button', { name: en.setupBackup.key.submit }).click();
  await expect(page.getByText(en.setupBackup.step(3))).toBeVisible();
  await expect(page.getByRole('heading', { name: en.setupAssistant.targets.title })).toBeVisible();
  await page.getByRole('button', { name: en.targetForm.choose }).click();
  const picker = page.getByRole('dialog', { name: en.targetForm.choose });
  await picker.getByRole('button', { name: 'user', exact: true }).click();
  await picker.getByRole('button', { name: 'Medien', exact: true }).click();
  await picker.getByRole('button', { name: en.folderPicker.newFolder }).click();
  await picker.getByLabel(en.folderPicker.newFolderName).fill('unraid-backup');
  await picker.getByRole('button', { name: en.folderPicker.create, exact: true }).click();
  await expect(picker.getByText(en.folderPicker.empty)).toBeVisible();
  await picker.getByRole('button', { name: en.folderPicker.take }).click();
  await expect(picker).toHaveCount(0);
  await page.getByRole('button', { name: en.settings.targets.addSubmit }).click();
  // The assistant of the first start in English: on without choosing anything, to the overview.
  await finishAssistant(page, {
    made: en.setupAssistant.targets.made,
    next: en.setupAssistant.next,
    done: en.setupAssistant.schedule.done,
    step: en.setupBackup.step,
  });

  // A folder and its first backup, so that the log and the overview have something to show.
  await expect(page.getByRole('heading', { name: en.overview.health.idle })).toBeVisible({ timeout: 30_000 });
  await expect(page.getByText(en.shell.demoHint)).toBeVisible();
  await page.getByRole('button', { name: en.overview.addFolder.title }).click();
  const adding = page.getByRole('dialog', { name: en.overview.addFolder.title });
  await adding.getByRole('button', { name: 'Dokumente', exact: true }).click();
  await adding.getByRole('button', { name: en.folderPicker.take }).click();
  await expect(adding.getByRole('heading', { name: en.overview.addFolder.addedCount(1) })).toBeVisible({ timeout: 30_000 });
  await adding.getByRole('button', { name: en.overview.addFolder.done, exact: true }).click();
  await expect(adding).toHaveCount(0);
  ran.before = new Date();
  await page.getByRole('button', { name: en.overview.backupNow }).click();
  await expect(page.getByRole('heading', { name: en.overview.health.ok })).toBeVisible({ timeout: 60_000 });
  ran.after = new Date();

  // The server stored the language with the account: after a reload it names `en` itself.
  await page.reload();
  await expectLanguage(page, 'en');
  await expectPages(page, en, de);
  expect(problems).toEqual([]);
  await context.close();
});

test('sprache, part 2: from then on the server decides: a German browser gets the English page', async ({ browser, baseURL }) => {
  const context = await visitor(browser, baseURL!, 'de-DE');
  const page = await context.newPage();
  const problems = watch(page);

  // /lang.js: a script, never a page, and it names the stored language.
  const script = await context.request.get('/lang.js');
  expect(script.status()).toBe(200);
  expect(script.headers()['content-type']).toMatch(/javascript/);

  await signIn(page, en, de);
  await expectLanguage(page, 'en');
  await expect(page.getByRole('heading', { name: de.login.title })).toHaveCount(0);
  await expectPages(page, en, de);

  // No two buttons any more: the browser has no say.
  await page.context().clearCookies();
  await page.goto('/');
  await expect(page.getByRole('heading', { name: en.login.title })).toBeVisible();
  await expect(page.getByRole('group', { name: en.setup.language })).toHaveCount(0);
  await expect(page.getByRole('button', { name: 'Deutsch', exact: true })).toHaveCount(0);

  // The pages loaded without a word of the browser about the Content-Security-Policy (or anything else).
  expect(problems).toEqual([]);
  await context.close();
});

test('sprache, part 3: „Einstellungen“ switches the language of the whole server, and back', async ({ browser, baseURL }) => {
  const context = await visitor(browser, baseURL!, 'de-DE');
  const page = await context.newPage();
  const problems = watch(page);
  await signIn(page, en, de);

  // English to German: the row „Language“ with its two buttons, English pressed.
  const toGerman = await languageRow(page, en, 'en');
  await expect(page.getByText(en.settings.language.text)).toBeVisible();
  await toGerman.getByRole('button', { name: 'Deutsch', exact: true }).click();
  // The page loads again, German.
  await expect(page.getByRole('heading', { level: 1, name: de.settings.title })).toBeVisible();
  await expectLanguage(page, 'de');
  await expect(page.getByRole('heading', { level: 1, name: en.settings.title })).toHaveCount(0);
  await languageRow(page, de, 'de');
  await expectPages(page, de, en);

  // A new browser, saying English, gets the German page: the server remembers.
  const second = await visitor(browser, baseURL!, 'en-US');
  const secondPage = await second.newPage();
  const secondProblems = watch(secondPage);
  await signIn(secondPage, de, en);
  await expectLanguage(secondPage, 'de');
  await expectPages(secondPage, de, en);
  await second.close();

  // German to English again.
  const toEnglish = await languageRow(page, de, 'de');
  await expect(page.getByText(de.settings.language.text)).toBeVisible();
  await toEnglish.getByRole('button', { name: 'English', exact: true }).click();
  await expect(page.getByRole('heading', { level: 1, name: en.settings.title })).toBeVisible();
  await expectLanguage(page, 'en');
  await languageRow(page, en, 'en');
  await expectPages(page, en, de);

  // A new browser, saying German, gets the English page.
  const third = await visitor(browser, baseURL!, 'de-DE');
  const thirdPage = await third.newPage();
  const thirdProblems = watch(thirdPage);
  await signIn(thirdPage, en, de);
  await expectLanguage(thirdPage, 'en');
  await expectPages(thirdPage, en, de);
  await third.close();

  expect(problems).toEqual([]);
  expect(secondProblems).toEqual([]);
  expect(thirdProblems).toEqual([]);
  await context.close();
});

test('sprache, part 4: a number and a date on the English pages have the English shape', async ({ browser, baseURL }) => {
  const context = await visitor(browser, baseURL!, 'de-DE');
  const page = await context.newPage();
  const problems = watch(page);
  // The log shows a day by its date once it is not today (and its year once it is not this year): the browser's clock
  // stands in the next year, so the backup of part 1 is „3 Dec 2026“ in the shape of the language.
  const later = new Date(ran.after.getFullYear() + 1, 5, 15, 12, 0, 0);
  await page.clock.setFixedTime(later);
  await signIn(page, en, de);
  await expectLanguage(page, 'en');

  // The size of the folder on the overview: „0.4 KB“, not „0,4 KB“. The comparison is the page's own `format`.
  await expect(page.getByRole('heading', { name: en.overview.health.ok })).toBeVisible();
  const sizes = page.locator('.it-size');
  await expect.poll(async () => (await sizes.allTextContents()).some((text) => /^\d/.test(text))).toBe(true);
  const size = (await sizes.allTextContents()).find((text) => /^\d/.test(text))!;
  const value = Number.parseFloat(size);
  // The demo's folder is a fraction of a KB: a number whose two writings differ, so that the check can fail.
  expect(Number.isInteger(value)).toBe(false);
  expect(en.format.decimal(value)).not.toBe(de.format.decimal(value));
  expect(size.startsWith(en.format.decimal(value))).toBe(true);
  expect(size).not.toContain(de.format.decimal(value));

  // The date of the run, in the log.
  await page.getByRole('navigation', { name: en.nav.label }).getByRole('link', { name: en.nav.log, exact: true }).click();
  const runs = page.getByRole('table', { name: en.log.title }).locator('tbody');
  const days = [ran.before, ran.after].map((at) => ({
    english: en.format.date(at.getDate(), at.getMonth() + 1, at.getFullYear()),
    german: de.format.date(at.getDate(), at.getMonth() + 1, at.getFullYear()),
  }));
  await expect(runs).toContainText(new RegExp(days.map((day) => day.english).join('|')));
  for (const day of days) await expect(runs).not.toContainText(day.german);

  expect(problems).toEqual([]);
  await context.close();
});
