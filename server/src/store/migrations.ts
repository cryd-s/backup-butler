// Index + 1 is the schema version the entry produces.
export const MIGRATIONS: readonly string[] = [
  `
  create table account  (id integer primary key check (id = 1), username text not null,
                         password_hash text not null, created_at text not null) strict;
  create table sessions (token_hash text primary key, created_at text not null,
                         last_seen_at text not null, expires_at text not null) strict;
  create table settings (key text primary key, value text not null) strict;
  `,
  `
  create table targets (id text primary key, name text not null unique, kind text not null check (kind in ('local')),
    location text not null unique, repo_id text not null unique, created_at text not null, used_bytes integer) strict;
  create table areas (kind text primary key check (kind in ('folders','docker','vms')),
    schedule text not null, target_ids text not null) strict;
  create table items (id text primary key, kind text not null check (kind in ('folders','docker','vms')),
    ref text not null, name text not null, enabled integer not null, excluded text not null, created_at text not null,
    unique (kind, ref)) strict;
  create table item_state (item_id text primary key references items(id) on delete cascade, last_success_at text,
    last_duration_seconds integer, last_size_bytes integer, last_result text, last_snapshot_id text) strict;
  create table runs (id text primary key, trigger text not null, scope text not null, started_at text not null,
    finished_at text, result text, new_bytes integer not null default 0, item_count integer not null default 0,
    areas text not null default '[]') strict;
  create table run_steps (id integer primary key autoincrement, run_id text not null references runs(id) on delete cascade,
    at text not null, item_name text, level text not null, code text not null, data text not null, detail text) strict;
  create index run_steps_run on run_steps (run_id, id);
  create index runs_started on runs (started_at);
  `,
  // A run is queued first and begins when its turn comes. A run of 2a began
  // when it was queued, if it had its turn: it has a result or a step; one
  // still waiting when the app was killed has neither and never began. A run
  // of 2a cut off by a restart ended as an error with 0 bytes; it is an
  // interruption, which is a warning, with what its backups stored.
  `
  alter table runs rename column started_at to queued_at;
  alter table runs add column started_at text;
  update runs set started_at = queued_at
    where result is not null or exists (select 1 from run_steps where run_steps.run_id = runs.id);
  alter table runs add column kind text not null default 'backup';
  update runs set result = 'interrupted',
    new_bytes = (select coalesce(sum(json_extract(data, '$.newBytes')), 0) from run_steps
                 where run_steps.run_id = runs.id and run_steps.code = 'backup_done')
    where result = 'error' and exists (select 1 from run_steps where run_steps.run_id = runs.id and run_steps.code = 'interrupted');
  update run_steps set level = 'warning' where code = 'interrupted';
  alter table areas add column keep_daily integer not null default 7;
  alter table areas add column keep_weekly integer not null default 4;
  alter table areas add column keep_monthly integer not null default 12;
  alter table areas add column next_due_at text;
  alter table areas add column last_scheduled_at text;
  alter table item_state add column last_warning text;
  update item_state set last_warning = 'unreadable' where last_result = 'warning';
  alter table item_state add column hold_bytes integer;
  drop index runs_started;
  create index runs_queued on runs (queued_at);
  `,
  // Each target remembers when it was last cleaned up, and how many states it should hold (null: not known yet).
  `
  alter table targets add column last_pruned_at text;
  alter table targets add column expected_states integer;
  `,
  // Targets of every kind, each with its own schedule, retention and due time; the folders tick their targets, and
  // what a backup leaves is kept per folder and target. What the area held goes where the run takes it from now:
  // its schedule becomes the overall schedule, its numbers and due time go to its targets, its state to the pair
  // with its first target (the one the run backed up to). So every folder runs at the same time into the same
  // target and keeps as many states as before (Spec 2.10).
  `
  create table targets_new (
    id text primary key, name text not null unique,
    kind text not null check (kind in ('local','usb','nas','storagebox','sftp','onedrive','gdrive','s3')),
    location text not null unique,
    repo_id text not null unique,
    settings text not null default '{}',
    chunker_from text,
    signin text check (signin in ('ok','expired')),
    upload_limit_mbit integer check (upload_limit_mbit between 1 and 10000),
    schedule text,
    next_due_at text, last_scheduled_at text,
    keep_daily integer not null default 7 check (keep_daily between 0 and 999),
    keep_weekly integer not null default 4 check (keep_weekly between 0 and 999),
    keep_monthly integer not null default 12 check (keep_monthly between 0 and 999),
    created_at text not null, used_bytes integer, free_bytes integer, total_bytes integer, checked_at text,
    last_pruned_at text, expected_states integer,
    check ((kind in ('local','usb') and (substr(location, 1, 1) = '/' or location glob '[A-Za-z]:\\*'))
        or (kind not in ('local','usb') and location = kind || ':' || id))) strict;
  insert into targets_new (id, name, kind, location, repo_id, created_at, used_bytes, last_pruned_at, expected_states,
                           next_due_at, last_scheduled_at, keep_daily, keep_weekly, keep_monthly)
    select t.id, t.name, t.kind, t.location, t.repo_id, t.created_at, t.used_bytes, t.last_pruned_at, t.expected_states,
           a.next_due_at, a.last_scheduled_at,
           coalesce((select keep_daily from areas where kind = 'folders'), 7),
           coalesce((select keep_weekly from areas where kind = 'folders'), 4),
           coalesce((select keep_monthly from areas where kind = 'folders'), 12)
    from targets t
    left join areas a on a.kind = 'folders' and t.id in (select value from json_each(a.target_ids))
    order by t.rowid;
  drop table targets;
  alter table targets_new rename to targets;

  insert into settings (key, value) select 'default_schedule', schedule from areas where kind = 'folders';

  alter table items add column target_ids text not null default '[]';
  update items set target_ids = coalesce(
    (select json_group_array(j.value) from areas a, json_each(a.target_ids) j
     where a.kind = items.kind and exists (select 1 from targets t where t.id = j.value)), '[]');
  alter table items add column keep_daily integer check (keep_daily between 0 and 999);
  alter table items add column keep_weekly integer check (keep_weekly between 0 and 999);
  alter table items add column keep_monthly integer check (keep_monthly between 0 and 999);

  create table item_target_state (
    item_id text not null references items(id) on delete cascade,
    target_id text not null,
    last_success_at text, last_duration_seconds integer,
    last_result text check (last_result in ('ok','warning','error')),
    last_warning text check (last_warning in ('unreadable')),
    last_snapshot_id text,
    first_complete integer not null default 0,
    upload_done_bytes integer,
    upload_total_bytes integer,
    upload_rate integer,
    upload_progress_at text,
    primary key (item_id, target_id)) strict;
  create index item_target_state_target on item_target_state (target_id);
  insert into item_target_state (item_id, target_id, last_success_at, last_duration_seconds, last_result,
                                 last_warning, last_snapshot_id, first_complete)
    select s.item_id, json_extract(a.target_ids, '$[0]'), s.last_success_at, s.last_duration_seconds, s.last_result,
           case when s.last_warning in ('unreadable', 'shrunk_unreadable') then 'unreadable' end, s.last_snapshot_id,
           s.last_success_at is not null
    from item_state s join items i on i.id = s.item_id join areas a on a.kind = i.kind
    where exists (select 1 from targets t where t.id = json_extract(a.target_ids, '$[0]'));

  create table item_state_new (item_id text primary key references items(id) on delete cascade,
    last_size_bytes integer, hold_bytes integer) strict;
  insert into item_state_new (item_id, last_size_bytes, hold_bytes)
    select item_id, last_size_bytes, hold_bytes from item_state;
  drop table item_state;
  alter table item_state_new rename to item_state;

  create table areas_new (kind text primary key check (kind in ('folders','docker','vms')),
    target_ids text not null default '[]') strict;
  insert into areas_new (kind, target_ids) select kind, target_ids from areas;
  drop table areas;
  alter table areas_new rename to areas;
  `,
  // A USB-Platte remembers when a run by schedule first found it missing (Ziele außerhalb, Teil 4); empty for every
  // other target and while nothing was missed.
  `
  alter table targets add column missed_at text;
  `,
  // Docker-Container sichern (Etappe 4, Design 2): one migration for all parts. A container is an entry of items
  // (kind 'docker', ref = name); these tables hold what only containers have, the list of what the app stopped
  // (stopped_units) and the folders set aside while restoring a whole container (set_aside).
  `
  create table containers (
    item_id text primary key references items(id) on delete cascade,
    stop_wait_seconds integer not null default 60 check (stop_wait_seconds between 5 and 600),
    path_choices text not null default '{}',
    last_container_id text,
    start_failed_at text
  ) strict;
  create table container_needs (
    item_id text not null references items(id) on delete cascade,
    needs_item_id text not null references items(id) on delete cascade,
    origin text not null check (origin in ('owner', 'suggestion')),
    created_at text not null,
    primary key (item_id, needs_item_id),
    check (item_id <> needs_item_id)
  ) strict;
  create table container_suggestions_refused (
    item_id text not null references items(id) on delete cascade,
    needs_name text not null,
    refused_at text not null,
    primary key (item_id, needs_name)
  ) strict;
  create table stopped_units (
    kind text not null check (kind in ('container')),
    unit_id text not null,
    name text not null,
    item_id text,
    run_id text,
    purpose text not null check (purpose in ('backup', 'restore')),
    stopped_at text not null,
    primary key (kind, unit_id)
  ) strict;
  create table set_aside (
    id text primary key,
    item_id text references items(id) on delete set null,
    path text not null,
    original_path text not null,
    created_at text not null,
    size_bytes integer
  ) strict;
  `,
  // VMs sichern (Etappe 5, Design 5): one migration for the whole stage. A VM is an entry of items (kind 'vms', ref =
  // its UUID in lower case); vms holds what only VMs have. SQLite cannot change a check rule, so stopped_units is built
  // anew with the kind 'vm' and the column wait_seconds (VD24); every entry is carried over in the order it was
  // written, and open entries of containers stay valid.
  `
  create table vms (
    item_id text primary key references items(id) on delete cascade,
    shutdown_wait_seconds integer not null default 300 check (shutdown_wait_seconds between 60 and 3600),
    force_off integer not null default 0 check (force_off in (0, 1)),
    start_failed_at text,
    restore_incomplete_at text
  ) strict;
  create table stopped_units_new (
    kind text not null check (kind in ('container', 'vm')),
    unit_id text not null,
    name text not null,
    item_id text,
    run_id text,
    purpose text not null check (purpose in ('backup', 'restore')),
    stopped_at text not null,
    wait_seconds integer,
    primary key (kind, unit_id)
  ) strict;
  insert into stopped_units_new (kind, unit_id, name, item_id, run_id, purpose, stopped_at)
    select kind, unit_id, name, item_id, run_id, purpose, stopped_at from stopped_units order by rowid;
  drop table stopped_units;
  alter table stopped_units_new rename to stopped_units;
  `,
  // Teil 5, Design 7: nur Spalten dazu. targets.chunker_polynomial is the polynomial of the target's repository (null:
  // not known yet); item_target_state.copied_from / copied_state_at say from which target and which state time the
  // counting state of a pair was copied (both null: it was backed up directly).
  `
  alter table targets add column chunker_polynomial text;
  alter table item_target_state add column copied_from text;
  alter table item_target_state add column copied_state_at text;
  `,
  // Zustand und Benachrichtigungen (Etappe 6, Design 6). Every run finished before the upgrade counts as notified, so
  // nothing old is sent; an unfinished one is ended by markInterrupted at the start and seen as an event (Design 16).
  // Each ticked target of a switched-on entry gets the time of the upgrade in ticked_at (Design 5.1).
  `
  create table notify_channels (
    kind text primary key check (kind in ('email', 'ha')),
    enabled integer not null default 0,
    on_errors integer not null default 1,
    on_warnings integer not null default 1,
    after_runs integer not null default 0,
    weekly integer not null default 0,
    settings text not null default '{}',   -- JSON ohne Geheimnis (unten)
    pinned_cert text,                       -- SHA-256 des Zertifikats, Hex mit Doppelpunkten, oder null
    last_ok_at text, failing_since text, last_failure text,
    updated_at text not null
  ) strict;
  create table notify_told (
    channel text not null, key text not null, level text not null, told_at text not null,
    primary key (channel, key)
  ) strict;
  create table status_seen (
    key text primary key, first_seen_at text not null, last_seen_at text not null,
    sightings integer not null, reason text not null     -- der StatusReason als JSON, für „Erledigt"
  ) strict;
  create table notify_outbox (
    id integer primary key autoincrement, channel text not null, created_at text not null,
    next_try_at text not null, tries integer not null default 0,
    subject text not null, body text not null, short_body text not null,
    kind text not null,                     -- 'state' | 'weekly'
    last_failure text
  ) strict;
  create index notify_outbox_due on notify_outbox (next_try_at);
  create table notify_runs (run_id text primary key references runs(id) on delete cascade, at text not null) strict;
  alter table items add column ticked_at text not null default '{}';
  alter table targets add column last_check_at text;
  alter table targets add column unreachable_since text;
  alter table targets add column unreachable_checks integer not null default 0;
  alter table targets add column reach_problem text;
  insert into notify_runs (run_id, at)
    select id, strftime('%Y-%m-%dT%H:%M:%fZ', 'now') from runs where finished_at is not null;
  update items set ticked_at = (
    select coalesce(json_group_object(value, strftime('%Y-%m-%dT%H:%M:%fZ', 'now')), '{}') from json_each(items.target_ids)
  ) where enabled = 1;
  `,
  // Notfall und Pflege (Etappe 7, Design 2.5, 4.2, 5): saving the settings into each target, taking a target over, the
  // count of failed clean-ups, and the checks of the targets. Every target gets its row of target_checks with the time of
  // the upgrade, so none is due before 30 days have passed (Design 4.3).
  `
  alter table targets add column app_settings_saved_at text;
  alter table targets add column app_settings_failures integer not null default 0;   -- nacheinander gescheitert
  alter table targets add column app_settings_failed_since text;                      -- erster Fehlschlag der Reihe
  alter table targets add column emergency_key_pending integer not null default 0 check (emergency_key_pending in (0, 1));
  alter table targets add column taken_over_at text;      -- 2.7: savedAt des fremden Stands, der dieses Ziel übernommen hat
  alter table targets add column taken_over_by text;      -- 2.7: installId der Installation, die übernommen hat
  alter table targets add column taken_from text;         -- 2.7: installId, von der dieser Server das Ziel übernommen hat
  alter table targets add column taken_from_at text;      -- 2.7: seit wann (Übernehmen, oder das erste Sichern nach „Hier weiter sichern")
  alter table targets add column take_back_pending integer not null default 0 check (take_back_pending in (0, 1));
  alter table targets add column other_writer_at text;    -- 2.7: savedAt des jüngsten fremden Stands, der nach der Übernahme kam
  alter table targets add column other_writer_ack text;   -- 2.7: bis zu diesem savedAt hat der Besitzer bestätigt
  alter table targets add column prune_failures integer not null default 0;
  alter table targets add column prune_failed_since text;
  create table target_checks (
    target_id text primary key,
    percent integer not null default 5 check (percent in (1, 2, 5, 10, 20)),
    next_group integer not null default 0 check (next_group between 0 and 99),
    created_at text not null,
    round_started_at text,                 -- Beginn der laufenden Runde; null: keine begonnen
    parts_done integer not null default 0, -- Teile dieser Runde, die fertig sind
    last_complete_at text,                 -- Beginn der letzten vollständigen Runde
    result text check (result in ('ok', 'damaged')),
    result_at text,
    damage text                            -- JSON { errors, brokenPacks, repairIndex } (Zahlen und ein Wahrheitswert), nie Text von restic
  ) strict;
  insert into target_checks (target_id, created_at) select id, strftime('%Y-%m-%dT%H:%M:%fZ', 'now') from targets;
  `,
  // Eine Nachricht statt zwei (Etappe 8, Design 1.3): a reason told without a message of its own is kept as told, but
  // silent; it never gets an „Erledigt". Every row told before the upgrade was said aloud: 0.
  `
  alter table notify_told add column silent integer not null default 0 check (silent in (0, 1));
  `,
  // Einfacher einrichten (Etappe 9, Design 2): a schedule and numbers of their own per target and kind, a row only where a
  // kind has something of its own (none written here, so an installation behaves as before, E9-1); and the kinds whose
  // run by schedule missed a USB-Platte (null: all three, as for a disk missed before the update, E9-6).
  `
  create table target_kinds (
    target_id text not null,
    kind text not null check (kind in ('folders', 'docker', 'vms')),
    schedule text,
    next_due_at text,
    last_scheduled_at text,
    keep_daily integer, keep_weekly integer, keep_monthly integer,
    check ((keep_daily is null and keep_weekly is null and keep_monthly is null)
        or (keep_daily is not null and keep_weekly is not null and keep_monthly is not null)),
    primary key (target_id, kind)
  ) strict;
  alter table targets add column missed_areas text;
  `,
  // Neues Aussehen (Etappe 11, T7.2): the protected amount at the end of the last backup run of each day, for the curve
  // of the overview. Only a new table: nothing is filled in, the app does not know the amount of earlier days.
  `
  create table protected_days (
    day text primary key,                    -- 'YYYY-MM-DD', Zeitzone des Servers
    bytes integer not null check (bytes >= 0),
    at text not null                          -- ISO-Zeit des Schreibens
  ) strict;
  `,
  // Benachrichtigungen über Telegram: a third kind of channel. SQLite cannot change a check rule, so notify_channels is
  // built anew with the kind 'telegram' and every column as before (as stopped_units was for the VMs); both channels of
  // before are carried over with their choices, their settings and their state. Nothing refers to this table, and
  // notify_told and notify_outbox name a channel without a rule of their own. The bot token is not here: it is a file
  // of NotifySecrets, like the two other secrets.
  `
  create table notify_channels_new (
    kind text primary key check (kind in ('email', 'ha', 'telegram')),
    enabled integer not null default 0,
    on_errors integer not null default 1,
    on_warnings integer not null default 1,
    after_runs integer not null default 0,
    weekly integer not null default 0,
    settings text not null default '{}',   -- JSON ohne Geheimnis
    pinned_cert text,                       -- SHA-256 des Zertifikats, Hex mit Doppelpunkten, oder null (Telegram: immer null)
    last_ok_at text, failing_since text, last_failure text,
    updated_at text not null
  ) strict;
  insert into notify_channels_new (kind, enabled, on_errors, on_warnings, after_runs, weekly, settings, pinned_cert,
      last_ok_at, failing_since, last_failure, updated_at)
    select kind, enabled, on_errors, on_warnings, after_runs, weekly, settings, pinned_cert,
      last_ok_at, failing_since, last_failure, updated_at from notify_channels order by rowid;
  drop table notify_channels;
  alter table notify_channels_new rename to notify_channels;
  `,
  // ntfy, Gotify and Discord (Etappe 21): three more kinds of channel. The table is built anew as for Telegram; every
  // channel is carried over as it is. Their secrets are files of NotifySecrets.
  `
  create table notify_channels_new (
    kind text primary key check (kind in ('email', 'ha', 'telegram', 'ntfy', 'gotify', 'discord')),
    enabled integer not null default 0,
    on_errors integer not null default 1,
    on_warnings integer not null default 1,
    after_runs integer not null default 0,
    weekly integer not null default 0,
    settings text not null default '{}',   -- JSON ohne Geheimnis
    pinned_cert text,                       -- SHA-256 des Zertifikats, Hex mit Doppelpunkten, oder null (nur bei email und ha)
    last_ok_at text, failing_since text, last_failure text,
    updated_at text not null
  ) strict;
  insert into notify_channels_new (kind, enabled, on_errors, on_warnings, after_runs, weekly, settings, pinned_cert,
      last_ok_at, failing_since, last_failure, updated_at)
    select kind, enabled, on_errors, on_warnings, after_runs, weekly, settings, pinned_cert,
      last_ok_at, failing_since, last_failure, updated_at from notify_channels order by rowid;
  drop table notify_channels;
  alter table notify_channels_new rename to notify_channels;
  `,
];
