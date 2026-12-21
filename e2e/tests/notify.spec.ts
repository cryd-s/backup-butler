import fs from 'node:fs';
import type { AddressInfo } from 'node:net';
import path from 'node:path';
import { expect, test } from '@playwright/test';
import type { Browser, Page } from '@playwright/test';
import { finishAssistant } from './first-start.ts';
import { SMTPServer } from 'smtp-server';
import { startHaStandIn } from '../../server/src/notify/ha-standin.test-helper.ts';
import type { HaCall, HaStandIn } from '../../server/src/notify/ha-standin.test-helper.ts';
import { notifyTexts } from '../../server/src/notify/texts.ts';
import { TEST_TLS } from '../../server/src/notify/tls-fixtures.test-helper.ts';
import { t } from '../../web/src/strings.ts';
import { keepSettingsOpen } from './settings-open.ts';

// Benachrichtigungen in the demo mode (server `notify`, Design „Schnitt", Etappe 6): the spec starts a mail server
// (smtp-server with STARTTLS and the test certificate, a test user) and the stand-in for Home Assistant on 127.0.0.1,
// both on ports the system gives, and clicks through: the part „Benachrichtigungen" after „Ziele", e-mail set up with
// its certificate trusted and a test message (no sign-in before the trust), Home Assistant set up with its list and a
// test message, „Test senden" on both saved cards, a backup that fails (the target lacks its config file for the run)
// told once to both, „Wieder in Ordnung" after the next run, and two reasons in the box. No message and no answer of
// the app holds a secret or a path. Nothing waits a fixed time: a message has arrived when the counterpart's list
// holds it.

const PASSWORD = 'langes-passwort-1';
const MAIL_USER = 'test-benutzer@example.org';
const MAIL_PASSWORD = 'test-passwort-123';
const MAIL_FROM = 'backup@example.org';
const MAIL_TO = 'besitzer@example.org';
const HA_TOKEN = 'test-schluessel-abc';
const HA_SERVICE = 'mobile_app_testhandy';
const TARGET = 'Lokale Platte';
const SUBJECT = (rest: string) => `${notifyTexts.subject.prefix('unraid')}${rest}`;

/** Escapes `text` for a regular expression. */
const escape = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** A regular expression for the sentence `make` builds from the placeholders `holes`: each hole matches any text. */
function sentence(make: (...holes: string[]) => string, count: number): RegExp {
  const holes = Array.from({ length: count }, (_, i) => `\u0001${i}\u0001`);
  let source = escape(make(...holes));
  for (const hole of holes) source = source.replace(escape(hole), '.+');
  return new RegExp(source);
}

/** One message as the mail server took it: the envelope, the decoded subject and body. */
interface Mail { from: string; to: string[]; subject: string; body: string; raw: string }

/** RFC 2047 encoded words (B encoding, UTF-8); white space between two of them falls away. */
function decodeWords(value: string): string {
  return value
    .replace(/(\?=)\s+(=\?)/g, '$1$2')
    .replace(/=\?UTF-8\?B\?([A-Za-z0-9+/=]*)\?=/gi, (_all, data: string) => Buffer.from(data, 'base64').toString('utf8'));
}

/** Head and body of a message: the subject decoded, the body decoded from base64 where the head says so. */
function readMail(raw: string, from: string, to: string[]): Mail {
  const split = raw.indexOf('\r\n\r\n');
  const head = new Map<string, string>();
  for (const line of raw.slice(0, split).replace(/\r\n[ \t]/g, ' ').split('\r\n')) {
    const colon = line.indexOf(':');
    head.set(line.slice(0, colon).toLowerCase(), line.slice(colon + 1).trim());
  }
  const rawBody = raw.slice(split + 4);
  const body = (head.get('content-transfer-encoding') ?? '').toLowerCase() === 'base64'
    ? Buffer.from(rawBody.replace(/\r\n/g, ''), 'base64').toString('utf8')
    : rawBody;
  return { from, to, subject: decodeWords(head.get('subject') ?? ''), body, raw };
}

let page: Page;
let mailServer: SMTPServer;
let mailPort = 0;
const mails: Mail[] = [];
/** Every sign-in the mail server was asked for (right or wrong): the password never goes to a server not judged yet. */
let logins = 0;
let ha: HaStandIn;
/** The answers of the app that hold a secret and the requests whose address does; filled while the page runs, read by
 *  the third test and at the end of the spec. */
const leaks: string[] = [];
const pending: Promise<void>[] = [];

/** The demo folder of this project's server (playwright.config.ts: DEMO_DIR = <UB_E2E_CONFIG_DIR>/<name>). */
const demoDir = () => path.join(process.env.UB_E2E_CONFIG_DIR!, 'notify');

/** A path of the server or of this machine. */
const A_PATH = /\/mnt\/|[A-Za-z]:\\/;

/** A text of a message never holds the password, the key (neither also in base64), the demo folder or a path. */
function expectClean(what: string, text: string): void {
  for (const secret of [MAIL_PASSWORD, HA_TOKEN]) {
    expect(text, what).not.toContain(secret);
    expect(text, what).not.toContain(Buffer.from(secret).toString('base64'));
  }
  expect(text, what).not.toContain(demoDir());
  expect(text, what).not.toMatch(A_PATH);
}

/** Every message both counterparts hold so far: the decoded subject and body of a mail (and its raw text, which may
 *  hold base64 anywhere, against the secrets in plain), the title and the short body for Home Assistant. */
function expectMessagesClean(): void {
  for (const mail of mails) {
    expectClean(`Betreff der Mail „${mail.subject}“`, mail.subject);
    expectClean(`Text der Mail „${mail.subject}“`, mail.body);
    expect(mail.raw, `Mail „${mail.subject}“`).not.toContain(MAIL_PASSWORD);
    expect(mail.raw, `Mail „${mail.subject}“`).not.toContain(HA_TOKEN);
  }
  for (const call of haMessages()) {
    const { title, message } = haText(call);
    expectClean(`Titel der Nachricht „${title}“`, title);
    expectClean(`Text der Nachricht „${title}“`, message);
    expect(JSON.stringify(call.body), `Nachricht „${title}“`).not.toContain(MAIL_PASSWORD);
    expect(JSON.stringify(call.body), `Nachricht „${title}“`).not.toContain(HA_TOKEN);
  }
}
/** The config file of the target „Lokale Platte" in <demo>/mnt/ziel: without it a run there fails. */
const targetConfig = () => path.join(demoDir(), 'mnt', 'ziel', 'config');

/** The calls of the stand-in that sent a message to the phone. */
const haMessages = (): HaCall[] => ha.calls.filter((call) => call.method === 'POST' && call.path === `/api/services/notify/${HA_SERVICE}`);
const haText = (call: HaCall): { title: string; message: string } => call.body as { title: string; message: string };

/** Account, backup password, key and the first target „Lokale Platte“ in `ziel`, as in s3.spec.ts. */
async function signInWithTarget(): Promise<void> {
  await page.goto('/');
  await page.getByLabel('Benutzername').fill('chef');
  await page.getByLabel('Passwort', { exact: true }).fill(PASSWORD);
  await page.getByLabel('Passwort wiederholen').fill(PASSWORD);
  await page.getByRole('button', { name: 'Konto anlegen' }).click();
  await page.getByRole('button', { name: 'Neu einrichten' }).click();
  await expect(page.getByText('Schritt 1 von 5')).toBeVisible();
  await page.getByLabel('Backup-Passwort', { exact: true }).fill('anderes-passwort-2');
  await page.getByLabel('Backup-Passwort wiederholen').fill('anderes-passwort-2');
  await page.getByRole('button', { name: 'Weiter' }).click();
  await expect(page.getByText('Schritt 2 von 5')).toBeVisible();
  await page.getByLabel('Ich habe den Schlüssel gesichert.').check();
  await page.getByRole('button', { name: 'Weiter' }).click();
  await expect(page.getByText('Schritt 3 von 5')).toBeVisible();
  await page.getByRole('button', { name: 'Ordner wählen' }).click();
  const picker = page.getByRole('dialog', { name: 'Ordner wählen' });
  await picker.getByRole('button', { name: 'ziel', exact: true }).click();
  await expect(picker.getByText('Keine Unterordner.')).toBeVisible();
  await picker.getByRole('button', { name: 'Diesen Ordner nehmen' }).click();
  await expect(picker).toHaveCount(0);
  await page.getByRole('button', { name: 'Ziel anlegen' }).click();
  await finishAssistant(page);
  await expect(page.getByRole('heading', { name: t.overview.health.idle })).toBeVisible({ timeout: 30_000 });
}

/** The folders' area of the overview: the section that holds „Ordner hinzufügen". */
const folders = () => page.locator('section', { has: page.getByRole('button', { name: 'Ordner hinzufügen' }) });

async function toOverview(): Promise<void> {
  await page.getByRole('navigation').getByRole('link', { name: 'Übersicht' }).click();
  await expect(folders()).toBeVisible({ timeout: 30_000 });
}

async function toSettings(): Promise<void> {
  await page.getByRole('navigation').getByRole('link', { name: 'Einstellungen' }).click();
  await expect(page.getByRole('heading', { name: t.settings.notify.title, level: 2 })).toBeVisible({ timeout: 30_000 });
}

/** „Ordner hinzufügen" with the share `name` of the demo and all its subfolders (its target ticked by itself). */
async function addFolder(name: string): Promise<void> {
  await folders().getByRole('button', { name: 'Ordner hinzufügen' }).click();
  const adding = page.getByRole('dialog', { name: 'Ordner hinzufügen' });
  await adding.getByRole('button', { name, exact: true }).click();
  // „Diesen Ordner nehmen" adds it at once; „Fertig" only closes.
  await adding.getByRole('button', { name: 'Diesen Ordner nehmen' }).click();
  await expect(adding.getByRole('heading', { name: '1 Ordner hinzugefügt' })).toBeVisible({ timeout: 30_000 });
  await adding.getByRole('button', { name: 'Fertig', exact: true }).click();
  await expect(adding).toHaveCount(0, { timeout: 30_000 });
}

/** „Jetzt sichern" in the box on top; the box's heading names the end. */
async function backUp(end: string): Promise<void> {
  await toOverview();
  await page.getByRole('button', { name: t.overview.backupNow }).first().click();
  await expect(page.getByRole('heading', { name: end, exact: true })).toBeVisible({ timeout: 120_000 });
}

test.describe('notify', () => {
  test.setTimeout(180_000);
  test.describe.configure({ mode: 'serial' });

  test.beforeAll(async ({ browser }: { browser: Browser }, testInfo) => {
    // The mail server: STARTTLS with the test certificate (signed by the test authority the app does not know), a sign-in
    // with the test user, every message into `mails`. No look-up of names (it would ask DNS).
    mailServer = new SMTPServer({
      key: TEST_TLS.server.key,
      cert: TEST_TLS.server.cert,
      name: 'localhost',
      logger: false,
      disableReverseLookup: true,
      closeTimeout: 1_000,
      onAuth(auth, _session, callback) {
        logins += 1;
        if (auth.username === MAIL_USER && auth.password === MAIL_PASSWORD) callback(null, { user: MAIL_USER });
        else callback(Object.assign(new Error('Abgelehnt'), { responseCode: 535 }));
      },
      onData(stream, session, callback) {
        const chunks: Buffer[] = [];
        stream.on('data', (chunk: Buffer) => chunks.push(chunk));
        stream.on('end', () => {
          const from = session.envelope.mailFrom === false ? '' : session.envelope.mailFrom.address;
          mails.push(readMail(Buffer.concat(chunks).toString('utf8'), from, session.envelope.rcptTo.map((rcpt) => rcpt.address)));
          callback();
        });
      },
    });
    mailServer.on('error', () => {});
    await new Promise<void>((resolve) => mailServer.listen(0, '127.0.0.1', resolve));
    mailPort = (mailServer.server.address() as AddressInfo).port;
    ha = await startHaStandIn({ token: HA_TOKEN });

    const baseURL = testInfo.project.use.baseURL!;
    page = await browser.newPage({ baseURL });
    await keepSettingsOpen(page);
    // An answer of the app never holds a secret, nor the address of a request; the bodies are read as they come and
    // checked in the third test and at the end of the spec.
    page.on('request', (r) => {
      if (r.url().includes(MAIL_PASSWORD) || r.url().includes(HA_TOKEN)) leaks.push(`${r.method()} ${r.url()}`);
    });
    page.on('response', (r) => {
      if (!r.url().startsWith(baseURL) || !r.url().includes('/api/')) return;
      if (!(r.headers()['content-type'] ?? '').startsWith('application/json')) return;
      pending.push(
        r.text().then(
          (body) => {
            if (body.includes(MAIL_PASSWORD) || body.includes(HA_TOKEN)) leaks.push(`${r.request().method()} ${r.url()}`);
          },
          () => undefined,
        ),
      );
    });
  });

  test.afterAll(async () => {
    // The target gets its config back whatever failed before.
    if (fs.existsSync(`${targetConfig()}-weg`)) fs.renameSync(`${targetConfig()}-weg`, targetConfig());
    await page?.close();
    await ha?.close();
    await new Promise<void>((resolve) => (mailServer === undefined ? resolve() : mailServer.close(() => resolve())));
  });

  test('notify: Benachrichtigungen stands after Ziele', async () => {
    await signInWithTarget();
    await toSettings();
    const parts = await page.getByRole('main').getByRole('heading', { level: 2 }).allInnerTexts();
    const targets = parts.indexOf(t.settings.targets.title);
    expect(targets, parts.join(' | ')).toBeGreaterThanOrEqual(0);
    // Etappe 11 (T5.2): the bands stand in the fixed order Ziele, Zeitplan, Benachrichtigungen.
    expect(parts[targets + 1], parts.join(' | ')).toBe(t.settings.bands.schedule);
    expect(parts[targets + 2], parts.join(' | ')).toBe(t.settings.notify.title);
  });

  test('notify: e-mail is set up, the certificate trusted, a test arrives without secret', async () => {
    const texts = t.settings.notify;
    const labels = texts.emailDialog;
    const card = page.locator('[data-card="email"]');
    await expect(card.getByText(texts.email.intro)).toBeVisible();
    await card.getByRole('button', { name: texts.email.setUp }).click();
    const dialog = page.getByRole('dialog', { name: labels.titleNew });
    await dialog.getByLabel(labels.provider, { exact: true }).selectOption({ label: texts.providers.other.label });
    await dialog.getByLabel(labels.host, { exact: true }).fill('127.0.0.1');
    await dialog.getByLabel(labels.port, { exact: true }).fill(String(mailPort));
    await dialog.getByLabel(labels.security, { exact: true }).selectOption({ label: labels.securityStarttls });
    await dialog.getByLabel(labels.user, { exact: true }).fill(MAIL_USER);
    await dialog.getByLabel(labels.password, { exact: true }).fill(MAIL_PASSWORD);
    await dialog.getByLabel(labels.from, { exact: true }).fill(MAIL_FROM);
    await dialog.getByLabel(labels.to, { exact: true }).fill(MAIL_TO);
    // In the demo the dialog says where the app sends.
    await expect(dialog.getByText(texts.demoHint)).toBeVisible();

    // The certificate is signed by an authority the app does not know: it names its fingerprint and offers to trust it.
    const facts = { host: '127.0.0.1', port: mailPort, from: MAIL_FROM, to: MAIL_TO, address: '', service: '', sha256: TEST_TLS.server.sha256 };
    const status = dialog.getByRole('status');
    await dialog.getByRole('button', { name: texts.buttons.test }).click();
    await expect(status).toHaveText(texts.answers.failures.mail_cert_untrusted(facts), { timeout: 60_000 });
    expect(mails).toEqual([]);
    // The app judged the certificate before it signed in: the server it does not trust yet never saw the password.
    expect(logins).toBe(0);
    await dialog.getByRole('button', { name: texts.buttons.trust }).click();
    await expect(dialog.getByRole('button', { name: texts.buttons.trust })).toHaveCount(0);
    // The dialog says what comes next and puts the focus on that button.
    const testButton = dialog.getByRole('button', { name: texts.buttons.test });
    await expect(status).toHaveText(texts.answers.trustedTest);
    await expect(testButton).toBeFocused();
    await testButton.click();
    await expect(status).toHaveText(texts.answers.emailSent, { timeout: 60_000 });
    // Trusted, the app signed in once.
    expect(logins).toBe(1);

    // The mail server holds the test message, from and to the addresses given, without the password and without a path.
    expect(mails).toHaveLength(1);
    const mail = mails[0]!;
    expect(mail.subject).toBe(SUBJECT(notifyTexts.subject.test));
    expect(mail.from).toBe(MAIL_FROM);
    expect(mail.to).toEqual([MAIL_TO]);
    expect(mail.body).toContain(notifyTexts.test.intro('email'));
    for (const text of [mail.raw, mail.body]) {
      expect(text).not.toContain(MAIL_PASSWORD);
      expect(text).not.toContain(Buffer.from(MAIL_PASSWORD).toString('base64'));
      expect(text).not.toContain(demoDir());
      expect(text).not.toMatch(A_PATH);
    }
    expectMessagesClean();

    // Saved: the card with the ticks of a new channel (on, errors, warnings, weekly; not after each backup), nothing
    // delivered yet (a test does not count, N7).
    await dialog.getByRole('button', { name: texts.buttons.save }).click();
    await expect(dialog).toHaveCount(0, { timeout: 30_000 });
    await expect(card.getByRole('switch', { name: texts.email.switchLabel })).toHaveAttribute('aria-checked', 'true');
    await expect(card.getByText(texts.email.line(MAIL_TO, '127.0.0.1'))).toBeVisible();
    await expect(card.getByRole('checkbox', { name: texts.choices.onErrors })).toBeChecked();
    await expect(card.getByRole('checkbox', { name: texts.choices.onWarnings })).toBeChecked();
    await expect(card.getByRole('checkbox', { name: texts.choices.afterRuns })).not.toBeChecked();
    await expect(card.getByRole('checkbox', { name: texts.choices.weekly })).toBeChecked();
    await expect(card.getByText(texts.state.never, { exact: true })).toBeVisible();
    expect(mails).toHaveLength(1);
  });

  test('notify: Home Assistant is set up, its list loaded, a test arrives with the token in the head only', async () => {
    const texts = t.settings.notify;
    const labels = texts.haDialog;
    const card = page.locator('[data-card="ha"]');
    await card.getByRole('button', { name: texts.ha.setUp }).click();
    const dialog = page.getByRole('dialog', { name: labels.title });
    await dialog.getByLabel(labels.address, { exact: true }).fill(ha.url);
    // An address with http://: the hint in the shape of a warning, no error.
    await expect(dialog.getByText(labels.httpHint)).toBeVisible();
    await dialog.getByLabel(labels.token, { exact: true }).fill(HA_TOKEN);

    // „Liste laden": the phone first, the note in Home Assistant among them.
    const status = dialog.getByRole('status');
    await dialog.getByRole('button', { name: texts.buttons.loadList }).click();
    const services = dialog.getByLabel(labels.service, { exact: true });
    const phone = notifyTexts.haServiceLabel(HA_SERVICE);
    await expect(services.locator('option').first()).toHaveText(phone, { timeout: 30_000 });
    await expect(services.locator('option', { hasText: notifyTexts.haServiceLabel('persistent_notification') })).toHaveCount(1);
    const count = await services.locator('option').count();
    await expect(status).toHaveText(texts.answers.servicesFound(count));
    await services.selectOption(HA_SERVICE);

    await dialog.getByRole('button', { name: texts.buttons.test }).click();
    await expect(status).toHaveText(texts.answers.haSent(phone), { timeout: 30_000 });
    // The stand-in got the message for the phone, with the key in the head and nowhere in the body.
    const sent = haMessages();
    expect(sent).toHaveLength(1);
    expect(sent[0]!.authorization).toBe(`Bearer ${HA_TOKEN}`);
    expect(haText(sent[0]!).title).toBe(SUBJECT(notifyTexts.subject.test));
    expect(haText(sent[0]!).message).toContain(notifyTexts.test.intro('ha'));
    expect(JSON.stringify(sent[0]!.body)).not.toContain(HA_TOKEN);
    expect(JSON.stringify(sent[0]!.body)).not.toContain(MAIL_PASSWORD);
    // Every call of the app carried the key in the head.
    expect(ha.calls.every((call) => call.authorization === `Bearer ${HA_TOKEN}`)).toBe(true);
    expectMessagesClean();

    await dialog.getByRole('button', { name: texts.buttons.save }).click();
    await expect(dialog).toHaveCount(0, { timeout: 30_000 });
    await expect(card.getByRole('switch', { name: texts.ha.switchLabel })).toHaveAttribute('aria-checked', 'true');
    await expect(card.getByText(texts.ha.line(phone, ha.url))).toBeVisible();
    await expect(card.getByText(texts.state.never, { exact: true })).toBeVisible();

    // GET /api/notify says that both secrets are set and holds neither.
    const answer = await page.evaluate(async () => {
      const response = await fetch('/api/notify');
      return { status: response.status, text: await response.text() };
    });
    expect(answer.status).toBe(200);
    const view = JSON.parse(answer.text) as { email: { passwordSet: boolean } | null; ha: { tokenSet: boolean } | null; demo: boolean };
    expect(view.email?.passwordSet).toBe(true);
    expect(view.ha?.tokenSet).toBe(true);
    expect(view.demo).toBe(true);
    expect(answer.text).not.toContain(MAIL_PASSWORD);
    expect(answer.text).not.toContain(HA_TOKEN);
    // Nor does any other answer of the app so far.
    await Promise.all(pending);
    expect(leaks).toEqual([]);
  });

  test('notify: Test senden on each card sends with the stored values', async () => {
    // Saved, both cards test what is stored: the page sends nothing, the server takes the stored values (before the
    // fix the card sent `{}` and every owner got „Bitte prüfe deine Eingaben.“).
    const texts = t.settings.notify;
    const email = page.locator('[data-card="email"]');
    const mailsBefore = mails.length;
    const loginsBefore = logins;
    await email.getByRole('button', { name: texts.buttons.test }).click();
    await expect(email.getByRole('status')).toHaveText(texts.answers.emailSent, { timeout: 60_000 });
    await expect.poll(() => mails.length, { timeout: 30_000 }).toBe(mailsBefore + 1);
    const mail = mails[mailsBefore]!;
    expect(mail.subject).toBe(SUBJECT(notifyTexts.subject.test));
    expect(mail.from).toBe(MAIL_FROM);
    expect(mail.to).toEqual([MAIL_TO]);
    // With the stored password and the stored (trusted) certificate: one sign-in more.
    expect(logins).toBe(loginsBefore + 1);

    const haCard = page.locator('[data-card="ha"]');
    const phone = notifyTexts.haServiceLabel(HA_SERVICE);
    const haBefore = haMessages().length;
    await haCard.getByRole('button', { name: texts.buttons.test }).click();
    await expect(haCard.getByRole('status')).toHaveText(texts.answers.haSent(phone), { timeout: 60_000 });
    await expect.poll(() => haMessages().length, { timeout: 30_000 }).toBe(haBefore + 1);
    const sent = haMessages()[haBefore]!;
    expect(sent.authorization).toBe(`Bearer ${HA_TOKEN}`);
    expect(haText(sent).title).toBe(SUBJECT(notifyTexts.subject.test));
    expect(haText(sent).message).toContain(notifyTexts.test.intro('ha'));
    expectMessagesClean();
  });

  test('notify: a failed backup goes out once to both, and Wieder in Ordnung after it', async () => {
    // A folder with a first backup that works: nothing to tell.
    await toOverview();
    await addFolder('Dokumente');
    await backUp(t.overview.health.ok);
    const mailsBefore = mails.length;
    const haBefore = haMessages().length;

    // The target lacks its config file for the run: „Fehler", and the sentence with the names.
    const failed = t.overview.reasons.pairFailed('Dokumente', TARGET);
    fs.renameSync(targetConfig(), `${targetConfig()}-weg`);
    try {
      await backUp(t.overview.health.error);
      await expect(page.getByText(failed, { exact: true })).toBeVisible();
    } finally {
      fs.renameSync(`${targetConfig()}-weg`, targetConfig());
    }
    // Both get one message with the sentence, at the end of the run.
    await expect.poll(() => mails.filter((mail) => mail.body.includes(failed)).length, { timeout: 60_000 }).toBe(1);
    await expect.poll(() => haMessages().filter((call) => haText(call).message.includes(failed)).length, { timeout: 60_000 }).toBe(1);
    const mail = mails.find((one) => one.body.includes(failed))!;
    expect(mail.subject).toBe(SUBJECT(failed.slice(0, failed.indexOf('.'))));
    // The failure message on both channels: no secret, no demo folder, no path.
    expectMessagesClean();
    // The e-mail card says when the app delivered last.
    await toSettings();
    await expect(page.locator('[data-card="email"]').getByText(sentence((clock) => t.settings.notify.state.lastOk('heute', clock), 1)))
      .toBeVisible({ timeout: 30_000 });

    // The config file is back: „Alles gesichert", and both get „Wieder in Ordnung".
    await backUp(t.overview.health.ok);
    const backOk = SUBJECT(notifyTexts.subject.backOk);
    await expect.poll(() => mails.filter((one) => one.subject === backOk).length, { timeout: 60_000 }).toBe(1);
    await expect.poll(() => haMessages().filter((call) => haText(call).title === backOk).length, { timeout: 60_000 }).toBe(1);
    // Over both runs, one message each for the failure and one for its end: nothing twice, nothing else.
    expect(mails.slice(mailsBefore).map((one) => one.subject)).toEqual([mail.subject, backOk]);
    expect(haMessages().slice(haBefore).map((call) => haText(call).title)).toEqual([mail.subject, backOk]);
    // The message that it is in order again, on both channels: no secret, no demo folder, no path.
    expectMessagesClean();
  });

  test('notify: two reasons show und 1 weiterer and open', async () => {
    // A second folder; the target lacks its config file again, so both fail: two reasons, the first in the line.
    await toOverview();
    await addFolder('Fotos');
    fs.renameSync(targetConfig(), `${targetConfig()}-weg`);
    try {
      await backUp(t.overview.health.error);
    } finally {
      fs.renameSync(`${targetConfig()}-weg`, targetConfig());
    }
    await expect(page.getByText(t.overview.reasons.pairFailed('Dokumente', TARGET), { exact: true })).toBeVisible();
    const more = page.getByRole('button', { name: t.overview.reasons.more(1) });
    await expect(more).toHaveAttribute('aria-expanded', 'false');
    const second = page.getByText(t.overview.reasons.pairFailed('Fotos', TARGET), { exact: true });
    await expect(second).toBeHidden();
    await more.click();
    const less = page.getByRole('button', { name: t.overview.reasons.less });
    await expect(less).toHaveAttribute('aria-expanded', 'true');
    await expect(second).toBeVisible();

    // To the end of the spec: no answer of the app and no address it asked for held a secret, and no message that
    // arrived holds a secret or a path.
    await Promise.all(pending);
    expect(leaks).toEqual([]);
    expectMessagesClean();
  });
});
