import type { FailureReason } from '../api-types.ts';
import type { TargetSecretFile } from '../secrets/targets.ts';
import type { Target } from '../store/targets.ts';

// Saving the app's own settings into every target (Etappe 7, Design 2): the types the document, the run and the saver
// share. The document exists only in memory and goes to restic only over stdin.

/** Design 2.1, wörtlich. */
export interface AppSettingsDocument {
  format: 'unraid-backup-einstellungen';
  version: 1;                    // Form dieses Dokuments
  schemaVersion: number;         // MIGRATIONS.length der App, die es schrieb
  appVersion: string;            // wie /api/state `version`
  savedAt: string;               // ISO, UTC
  installId: string;             // UUID dieser Installation (Einstellung install_id)
  takenOverFrom: string | null;  // je Ziel: targets.taken_from des Ziels, in das dieses Dokument geht (2.7)
  serverName: string;            // config.serverName beim Sichern (nur zum Anzeigen)
  statesHost: string;            // der --host der Stände (2.6)
  tables: Record<string, Record<string, unknown>[]>;   // Zeilen je Tabelle, Spalten wie in 2.2
  secrets: {
    targets: Record<string, Partial<Record<TargetSecretFile, string>>>;  // je Ziel-ID die Dateien aus secrets/targets/<id>
    googleClient: { clientId: string; clientSecret: string } | null;     // secrets/google-client.json
    notify: { emailPassword?: string; haToken?: string; telegramToken?: string; ntfyToken?: string; gotifyToken?: string; discordWebhook?: string };  // the last three since schema 16; /config/secrets/notify/ (Etappe 6, Technik 13); telegramToken since schema 15
  };
}

export interface AppSettingsDocumentSource { build(targetId: string, now: Date): AppSettingsDocument }

export type AppSettingsOutcome =
  | { kind: 'saved'; savedAt: string; removed: number }
  | { kind: 'failed'; reason: FailureReason; limitMs: number | null }
  | { kind: 'taken_over'; at: string };

/** Ruft der Lauf am Ende eines Ziels (Design 2.3); wirft nie. */
export interface AppSettingsSaver { save(target: Target, now: Date, signal: AbortSignal): Promise<AppSettingsOutcome> }
