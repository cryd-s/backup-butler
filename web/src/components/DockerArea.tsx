import type { ContainerFacts, ContainerPatch, DockerAreaFacts, OverviewArea, OverviewItem, Retention, SetAsideView } from '@api';
import { useQueryClient } from '@tanstack/react-query';
import { useRef, useState } from 'react';
import type { ReactNode } from 'react';
import { Link } from 'react-router';
import { ApiFailure, markDockerSeen, patchContainer } from '../api.ts';
import { t } from '../strings.ts';
import { BulkBar, pickOf, useBulkSelection } from './BulkBar.tsx';
import { bulkEntriesOf, bulkEntryOf } from './bulk.ts';
import { ContainerRow, SetAsideLine, attentionOf, showContainer } from './ContainerRow.tsx';
import type { OtherFacts } from './ContainerRow.tsx';
import { FirstUploadConfirm } from './FirstUploadConfirm.tsx';
import { FolderTargetsDialog } from './FolderTargetsDialog.tsx';
import { HiddenEntries, hidingOps, isHidden, useShowAgain } from './hiding.tsx';
import { ItemList } from './Item.tsx';
import { NeedsDialog } from './NeedsDialog.tsx';
import { RemoveFolderDialog } from './RemoveFolderDialog.tsx';
import { Section } from './Section.tsx';
import { SetAsideDeleteDialog } from './SetAsideDeleteDialog.tsx';
import { SuggestionsDialog } from './SuggestionsDialog.tsx';
import { maybeStandsForUpload, uploadSource, useTargetsIf } from './uploadStop.ts';
import { areaCount, failureOf, shapeOf, headText, reloadOverview, useFailureText } from './overviewParts.tsx';
import '../styles/setup-backup.css';
import '../styles/docker.css';

/** An item of the area Docker with what the app knows of its container. */
type ContainerItem = OverviewItem & { container: ContainerFacts };

const hasContainer = (item: OverviewItem): item is ContainerItem => item.container !== undefined;

/** The sentence of an access that is not `ok`. */
function accessText(docker: DockerAreaFacts): string | null {
  const texts = t.docker.access;
  switch (docker.access) {
    case 'ok':
      return null;
    case 'too_old':
      return texts.too_old(docker.apiVersion ?? '?');
    default:
      return texts[docker.access];
  }
}

/** Without a connection to Docker nothing is known of the containers: the sentence takes the place of the list. */
const NO_LIST = new Set<DockerAreaFacts['access']>(['no_socket', 'no_access', 'too_old', 'api_unsupported']);

/** The last part of a path: what names the folder of a container that was removed. */
function lastPart(path: string): string {
  return path.split('/').filter((part) => part !== '').at(-1) ?? path;
}

/** „diese App“ first, then by name; the containers Docker no longer has stand apart. */
function sorted(items: ContainerItem[]): { present: ContainerItem[]; gone: ContainerItem[] } {
  const byName = (a: ContainerItem, b: ContainerItem) => a.name.localeCompare(b.name, 'de');
  const present = items.filter((item) => item.container.state !== 'gone');
  return {
    present: [...present.filter((item) => item.container.own).sort(byName), ...present.filter((item) => !item.container.own).sort(byName)],
    gone: items.filter((item) => item.container.state === 'gone').sort(byName),
  };
}

/**
 * What the area Docker shows: a section whose head says „Bitte ansehen“ when a container needs a look, then the
 * containers of the server as entries to open, switch, back up and remove; those Docker no longer has under their own
 * heading. A container is known by its name here, as the server knows it: its id changes when the first change gives
 * it a row (`docker:<name>` before), and an entry or a window held by the id would be taken for another one then.
 */
export function DockerArea(props: { area: OverviewArea; now: Date }) {
  const { area } = props;
  const docker = area.docker as DockerAreaFacts;
  const client = useQueryClient();
  const [choosing, setChoosing] = useState<ContainerItem | null>(null);
  /** The question came out of the targets dialog: that dialog stays open behind it, with what else was changed in it. */
  const keepDialog = useRef(false);
  const [removing, setRemoving] = useState<ContainerItem | null>(null);
  const [needing, setNeeding] = useState<ContainerItem | null>(null);
  /** A set-aside folder to delete, and the name that must be typed for it. */
  const [deletingAside, setDeletingAside] = useState<{ view: SetAsideView; confirmName: string; prompt: string } | null>(null);
  const [asking, setAsking] = useState<{ name: string; patch: ContainerPatch; failure: ApiFailure } | null>(null);
  /** Rows removed on this page: they leave the list in the render that closes the question, as the folders do. */
  const [removed, setRemoved] = useState<ReadonlySet<string>>(() => new Set());
  const items = area.items.filter(hasContainer).filter((item) => !removed.has(item.id));
  const title = t.overview.areas.docker;
  const hasRhythm = area.targets.some((target) => target.schedule !== null && target.schedule.kind !== 'manual');
  const access = accessText(docker);
  const listShown = !NO_LIST.has(docker.access);
  // What the owner hid (switched off) stands in a group of its own and is not counted; it is folded until he asks.
  const [unfolded, setUnfolded] = useState(false);
  const visible = items.filter((item) => !isHidden(item));
  const hidden = items.filter(isHidden);
  const { present: shown, gone } = sorted(visible);
  const hiddenSorted = sorted(hidden);
  const count = areaCount({ ...area, items });
  const showAgain = useShowAgain('docker');
  // Not while Docker does not answer and the list is missing (E9-14); never what is hidden.
  const pickable = listShown ? bulkEntriesOf('docker', visible) : [];
  const selection = useBulkSelection(pickable);
  // The containers that stand for the whole upload (their first target is over the internet).
  const targets = useTargetsIf(listShown && items.some(maybeStandsForUpload));
  const standing = items.filter((item) => uploadSource(item, targets) !== undefined);

  /** Opens the selection of several with just those containers picked: „Ziele …“ is then one press away. */
  function pickStanding(): void {
    selection.setSelecting(true);
    selection.setAll(false);
    for (const item of standing) {
      const entry = bulkEntryOf('docker', item);
      if (entry !== null) selection.toggle(entry.key, true);
    }
  }

  const others: ReadonlyMap<string, OtherFacts> = new Map(
    area.items.filter(hasContainer).map((item) => [item.name, { enabled: item.enabled, configured: item.container.configured && !item.id.startsWith('docker:') }]),
  );
  /** What a container can need: the ones Docker has, not „diese App“, not itself. */
  const needable = (item: ContainerItem): string[] =>
    items.filter((other) => other.name !== item.name && other.container.state !== 'gone' && !other.container.own).map((other) => other.name);

  function onRemoved(item: ContainerItem): void {
    setRemoved((previous) => new Set(previous).add(item.id));
    setRemoving(null);
    reloadOverview(client);
  }

  /** Sends the targets and numbers of a container; a first upload that needs the owner's word is asked for after. */
  async function saveSettings(item: ContainerItem, settings: { targetIds: string[]; retention: Retention | null }): Promise<void> {
    try {
      await patchContainer(item.name, settings);
    } catch (caught) {
      const failure = failureOf(caught);
      if (failure.code !== 'first_upload_confirm') throw caught;
      keepDialog.current = true;
      setAsking({ name: item.name, patch: settings, failure });
    }
  }

  function row(item: ContainerItem, isHiddenRow = false): ReactNode {
    // Keyed by the name: a container switched on for the first time gets a row and with it a new id; by the id it would
    // be drawn anew, closed, and the switch just used would vanish from sight.
    return (
      <ContainerRow
        key={item.name}
        pick={pickOf(selection, isHiddenRow ? null : bulkEntryOf('docker', item))}
        {...(isHiddenRow ? { onShow: () => void showAgain.show([item.name]) } : {})}
        item={item}
        container={item.container}
        now={props.now}
        hasRhythm={hasRhythm}
        onTargets={() => setChoosing(item)}
        onRemove={() => setRemoving(item)}
        others={others}
        onNeeds={() => setNeeding(item)}
        onDeleteAside={(view) =>
          setDeletingAside({ view, confirmName: item.name, prompt: t.docker.whole.deleteAsideConfirm(item.name) })
        }
        onAsk={(patch, failure) => setAsking({ name: item.name, patch, failure })}
      />
    );
  }

  let content: ReactNode;
  if (!listShown) content = null;
  else if (items.length === 0) content = docker.access !== 'ok' ? null : <p className="ov-empty">{t.docker.row.empty}</p>;
  else {
    content = (
      <>
        {visible.length === 0 && <p className="ov-empty">{t.hiding.allHidden('docker')}</p>}
        {shown.length > 0 && <ItemList label={title}>{shown.map((item) => row(item))}</ItemList>}
        {gone.length > 0 && (
          <>
            <h3 className="dk-group">{t.docker.row.goneHeading}</h3>
            <ItemList label={t.docker.row.goneHeading}>{gone.map((item) => row(item))}</ItemList>
          </>
        )}
        <HiddenEntries
          count={hidden.length}
          unfolded={unfolded}
          onToggle={() => setUnfolded(!unfolded)}
          onShowAll={() => void showAgain.show(hidden.map((item) => item.name))}
          error={showAgain.error}
        >
          <ItemList label={t.hiding.heading}>{[...hiddenSorted.present, ...hiddenSorted.gone].map((item) => row(item, true))}</ItemList>
        </HiddenEntries>
      </>
    );
  }

  return (
    <>
      <Section
        id="docker"
        title={title}
        summary={count.text}
        summaryShape={shapeOf(count)}
        attention={listShown ? attentionOf(visible, props.now) : undefined}
        aside={headText(area)}
        action={
          <Link className="ov-change" to="/einstellungen#zeitplan-je-art">
            {t.overview.change}
          </Link>
        }
      >
        {access !== null && (
          <p className="dk-access" role="note">
            {access}
          </p>
        )}
        {listShown && docker.templates === 'not_mounted' && (
          <p className="dk-access" role="note">
            {t.docker.templatesMissing}
          </p>
        )}
        {standing.length > 0 && (
          <div className="dk-hint dk-hint-row">
            <p className="dk-hint-text">
              {t.docker.uploadStop.area(standing.length)} {t.docker.uploadStop.areaTail(standing.length)}
            </p>
            {pickable.length > 0 && (
              <button type="button" className="sb-btn sb-btn-quiet" onClick={pickStanding}>
                {t.docker.uploadStop.changeMany}
              </button>
            )}
          </div>
        )}
        <BulkBar kind="docker" entries={pickable} selection={selection} hiding={hidingOps('docker', visible)} />
        {content}
        {listShown && docker.setAside.length > 0 && (
          <div className="dk-orphans">
            <h3 className="dk-heading">{t.docker.whole.orphanHeading}</h3>
            {docker.setAside.map((view) => {
              const name = lastPart(view.originalPath);
              return (
                <SetAsideLine
                  key={view.id}
                  view={view}
                  onDelete={() => setDeletingAside({ view, confirmName: name, prompt: t.docker.whole.deleteOrphanConfirm(name) })}
                />
              );
            })}
          </div>
        )}
      </Section>
      {needing !== null && (
        <NeedsDialog
          key={needing.id}
          item={items.find((item) => item.name === needing.name) ?? needing}
          others={needable(needing)}
          onClose={() => setNeeding(null)}
          onSaved={(answer) => {
            setNeeding(null);
            showContainer(client, answer);
            reloadOverview(client);
          }}
        />
      )}
      {deletingAside !== null && (
        <SetAsideDeleteDialog
          key={deletingAside.view.id}
          view={deletingAside.view}
          confirmName={deletingAside.confirmName}
          prompt={deletingAside.prompt}
          onClose={() => setDeletingAside(null)}
          onDone={() => {
            setDeletingAside(null);
            reloadOverview(client);
          }}
        />
      )}
      {choosing !== null && (
        <FolderTargetsDialog
          key={choosing.id}
          item={items.find((item) => item.name === choosing.name) ?? choosing}
          save={(settings) => saveSettings(choosing, settings)}
          onClose={() => {
            if (keepDialog.current) keepDialog.current = false;
            else setChoosing(null);
          }}
          onSaved={() => {
            reloadOverview(client);
            void client.invalidateQueries({ queryKey: ['targets'] });
          }}
        />
      )}
      {removing !== null && (
        <RemoveFolderDialog key={removing.id} item={removing} container onClose={() => setRemoving(null)} onRemoved={() => onRemoved(removing)} />
      )}
      {asking !== null && (
        <FirstUploadConfirm
          name={asking.name}
          patch={asking.patch}
          failure={asking.failure}
          onDone={() => {
            setAsking(null);
            setChoosing(null);
            reloadOverview(client);
            void client.invalidateQueries({ queryKey: ['targets'] });
          }}
          onClose={() => setAsking(null)}
        />
      )}
    </>
  );
}

/** One quiet hint under the box of the status, with its button. */
function Hint(props: { text: string; button: string; onClick(): Promise<void> | void }) {
  const failureText = useFailureText();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function click(): Promise<void> {
    if (busy) return;
    setError(null);
    setBusy(true);
    try {
      await props.onClick();
    } catch (caught) {
      setError(failureText(caught));
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="dk-hint">
      <p className="dk-hint-text">{props.text}</p>
      <button type="button" className="sb-btn sb-btn-quiet" aria-disabled={busy ? true : undefined} onClick={() => void click()}>
        {props.button}
      </button>
      {error !== null && (
        <p className="ov-error dk-hint-error" role="alert">
          {error}
        </p>
      )}
    </div>
  );
}

/** The hints under the box of the status: the introduction while it stands, the containers that are new. */
export function DockerHints(props: { docker: DockerAreaFacts }) {
  const { docker } = props;
  const client = useQueryClient();
  const texts = t.docker.hints;
  const [looking, setLooking] = useState(false);

  async function hide(request: { names: string[]; intro?: true }): Promise<void> {
    await markDockerSeen(request);
    reloadOverview(client);
  }

  if (!docker.intro && docker.newNames.length === 0 && docker.suggestions === 0 && !looking) return null;
  return (
    <div className="dk-hints">
      {docker.intro && <Hint text={texts.intro} button={texts.hide} onClick={() => hide({ names: [], intro: true })} />}
      {docker.newNames.length > 0 && (
        <Hint text={texts.newNames(docker.newNames)} button={texts.hide} onClick={() => hide({ names: docker.newNames })} />
      )}
      {docker.suggestions > 0 && <Hint text={texts.suggestions(docker.suggestions)} button={texts.look} onClick={() => setLooking(true)} />}
      {looking && <SuggestionsDialog onClose={() => setLooking(false)} onChanged={() => reloadOverview(client)} />}
    </div>
  );
}
