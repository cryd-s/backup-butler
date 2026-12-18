// Das Tor je Ziel für Lesendes (Spec 3.3, Prüfung Q5): every read at a target (its states, a folder of a state, a
// search, a preview, a download) holds a lease of its target's gate until its restic has ended. Work that changes a
// target closes the gate first: new reads are turned away, the reads at work get a while to end and are then aborted,
// and only then the work begins. In memory only, one gate per target.

export interface Lease { readonly signal: AbortSignal; leave(): void }

/** The gate of the target is closed, or no place came free in time. The message is the code. */
export class TargetBusyError extends Error {
  readonly targetId: string;

  constructor(targetId: string) {
    super('target_busy');
    this.name = 'TargetBusyError';
    this.targetId = targetId;
  }
}

interface Waiter {
  admit(): void;
  refuse(err: unknown): void;
}

interface TargetGate {
  /** How many closes have not opened yet. */
  closes: number;
  /** The leases not left yet, each with the controller that aborts it. */
  held: Set<AbortController>;
  /** Waiting for a place, first come first in. */
  waiting: Waiter[];
  /** Told when the last lease has left. */
  emptied: Set<() => void>;
  /** The place in the background (Etappe 13, B5): no read, and none waits for it; close() ends it at once. */
  background: AbortController | null;
}

export class ReadGate {
  private readonly drainMs: number;
  private readonly waitMs: number;
  private readonly abortWaitMs: number;
  private readonly readsPerTarget: (targetId: string) => number;
  private readonly log: ((line: string) => void) | undefined;
  /** Only targets with a lease, a waiting read or a close; the others have none. */
  private readonly gates = new Map<string, TargetGate>();

  /** main.ts gibt READ_GATE_DRAIN_MS, READ_GATE_WAIT_MS, READ_GATE_ABORT_WAIT_MS und READS_PER_TARGET[Art des Ziels]
   *  (Aufgabe 6); Tests kleinere. `log` bekommt eine Zeile, wenn close() nicht auf alle Abgebrochenen warten konnte. */
  constructor(opts: { drainMs: number; waitMs: number; abortWaitMs: number; readsPerTarget(targetId: string): number; log?: (line: string) => void }) {
    this.drainMs = opts.drainMs;
    this.waitMs = opts.waitMs;
    this.abortWaitMs = opts.abortWaitMs;
    this.readsPerTarget = (targetId) => opts.readsPerTarget(targetId);
    this.log = opts.log;
  }

  /** Platz zum Lesen: sofort, wenn offen und frei; wartet auf einen freien Platz bis waitMs; geschlossen oder
   *  Wartezeit vorbei → TargetBusyError. Das Signal der Leihe bricht ab, wenn close() die Lesenden beendet (Grund:
   *  ein TargetBusyError, F-m10), oder mit `signal`. Eine Anfrage hält höchstens eine Leihe zugleich (F-m8).
   *  `signal` aborted while waiting: rejects with its reason, and the place is not taken. Every lease must be left
   *  (in a `finally`), also one whose signal aborted. */
  enter(targetId: string, signal?: AbortSignal): Promise<Lease> {
    if (signal?.aborted === true) return Promise.reject(signal.reason);
    const gate = this.gateOf(targetId);
    if (gate.closes > 0) return Promise.reject(new TargetBusyError(targetId));
    if (gate.waiting.length === 0 && gate.held.size < this.readsPerTarget(targetId)) {
      return Promise.resolve(this.lend(targetId, gate, signal));
    }
    return new Promise<Lease>((resolve, reject) => {
      let timer: ReturnType<typeof setTimeout> | undefined;
      const onAbort = (): void => waiter.refuse(signal!.reason);
      const done = (): void => {
        clearTimeout(timer);
        signal?.removeEventListener('abort', onAbort);
        const at = gate.waiting.indexOf(waiter);
        if (at !== -1) gate.waiting.splice(at, 1);
      };
      const waiter: Waiter = {
        admit: () => {
          done();
          resolve(this.lend(targetId, gate, signal));
        },
        refuse: (err) => {
          done();
          reject(err);
          this.forget(targetId, gate);
        },
      };
      gate.waiting.push(waiter);
      timer = setTimeout(() => waiter.refuse(new TargetBusyError(targetId)), this.waitMs);
      signal?.addEventListener('abort', onAbort, { once: true });
    });
  }

  /**
   * The place of a walk in the background (Etappe 13, B5): at most one per target, none while the gate is closed or
   * one is out (null). It does not count as a read and never makes a read wait; close() ends it at once (its signal
   * aborts with TargetBusyError, without the while a read gets) and waits for its leave() within the limits of the reads.
   */
  enterBackground(targetId: string): Lease | null {
    const known = this.gates.get(targetId);
    if (known !== undefined && (known.closes > 0 || known.background !== null)) return null;
    const gate = known ?? this.gateOf(targetId);
    const controller = new AbortController();
    gate.background = controller;
    let left = false;
    return {
      signal: controller.signal,
      leave: () => {
        if (left) return;
        left = true;
        if (gate.background === controller) gate.background = null;
        if (gate.held.size === 0 && gate.background === null) for (const tell of [...gate.emptied]) tell();
        this.forget(targetId, gate);
      },
    };
  }

  closed(targetId: string): boolean {
    return (this.gates.get(targetId)?.closes ?? 0) > 0;
  }

  /** Schließt (neue enter → TargetBusyError, Wartende auch), bricht den Platz im Hintergrund sofort ab (Etappe 13),
   *  wartet bis drainMs auf die Leihen, bricht die übrigen mit
   *  dem Grund TargetBusyError ab, wartet höchstens abortWaitMs, bis sie leave() gerufen haben, löst dann auf (danach
   *  noch nicht gegangene: eine Logzeile „Tor: N Lesende nach dem Abbruch nicht beendet", ohne Pfad). Zweimal schließen zählt mit (Zähler).
   *  Never rejects. The caller opens again in a `finally`, also when the work after it fails. */
  async close(targetId: string): Promise<void> {
    const gate = this.gateOf(targetId);
    gate.closes++;
    for (const waiter of [...gate.waiting]) waiter.refuse(new TargetBusyError(targetId));
    const reason = new TargetBusyError(targetId);
    // The place in the background ends at once (Etappe 13): what it reads is only kept for later and is read again,
    // and the work that closes (a backup, a clean-up, a deletion) must not wait drainMs for it.
    gate.background?.abort(reason);
    if (await this.untilEmpty(gate, this.drainMs)) return;
    for (const lease of gate.held) lease.abort(reason);
    if (await this.untilEmpty(gate, this.abortWaitMs)) return;
    try {
      this.log?.(`Tor: ${gate.held.size + (gate.background === null ? 0 : 1)} Lesende nach dem Abbruch nicht beendet`);
    } catch {
      // Nothing is left to tell.
    }
  }

  /** Undoes one close; an open without a close counts nothing in advance. */
  open(targetId: string): void {
    const gate = this.gates.get(targetId);
    if (gate === undefined || gate.closes === 0) return;
    gate.closes--;
    this.admitWaiting(targetId, gate);
    this.forget(targetId, gate);
  }

  private gateOf(targetId: string): TargetGate {
    let gate = this.gates.get(targetId);
    if (gate === undefined) {
      gate = { closes: 0, held: new Set(), waiting: [], emptied: new Set(), background: null };
      this.gates.set(targetId, gate);
    }
    return gate;
  }

  /** Drops the gate of a target once nothing is held, waits or closes it. */
  private forget(targetId: string, gate: TargetGate): void {
    if (gate.closes === 0 && gate.held.size === 0 && gate.waiting.length === 0 && gate.background === null && this.gates.get(targetId) === gate) {
      this.gates.delete(targetId);
    }
  }

  private lend(targetId: string, gate: TargetGate, signal: AbortSignal | undefined): Lease {
    const controller = new AbortController();
    gate.held.add(controller);
    let left = false;
    return {
      signal: signal === undefined ? controller.signal : AbortSignal.any([controller.signal, signal]),
      leave: () => {
        if (left) return;
        left = true;
        gate.held.delete(controller);
        if (gate.held.size === 0 && gate.background === null) for (const tell of [...gate.emptied]) tell();
        this.admitWaiting(targetId, gate);
        this.forget(targetId, gate);
      },
    };
  }

  /** Lets in as many waiting reads as there are free places, while the gate is open. */
  private admitWaiting(targetId: string, gate: TargetGate): void {
    while (gate.closes === 0 && gate.waiting.length > 0 && gate.held.size < this.readsPerTarget(targetId)) {
      gate.waiting[0]!.admit();
    }
  }

  /** True once no lease is held (the one in the background neither), false when `ms` passed before. */
  private untilEmpty(gate: TargetGate, ms: number): Promise<boolean> {
    if (gate.held.size === 0 && gate.background === null) return Promise.resolve(true);
    return new Promise<boolean>((resolve) => {
      const emptied = (): void => {
        clearTimeout(timer);
        gate.emptied.delete(emptied);
        resolve(true);
      };
      const timer = setTimeout(() => {
        gate.emptied.delete(emptied);
        resolve(false);
      }, ms);
      gate.emptied.add(emptied);
    });
  }
}
