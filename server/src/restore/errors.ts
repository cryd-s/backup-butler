// What a read of a state can fail with, besides the gate (TargetBusyError), restic and the limits. Shared by the app
// and the program for the PC; each message is the code.

/** The state is not (or no longer) in the target. The message is the code. */
export class StateNotFoundError extends Error {
  constructor() {
    super('state_not_found');
    this.name = 'StateNotFoundError';
  }
}

/** The state has nothing at the path asked for (or, for a folder, no folder). */
export class StatePathNotFoundError extends Error {
  constructor() {
    super('state_path_not_found');
    this.name = 'StatePathNotFoundError';
  }
}

/** A state with more than one path: the app never makes one. */
export class StateUnsupportedError extends Error {
  constructor() {
    super('state_unsupported');
    this.name = 'StateUnsupportedError';
  }
}

/** The `root` asked for is none of the paths of the state (or the state has no root to ask for): the route answers invalid_input root. */
export class StateRootError extends StateUnsupportedError {
  constructor() {
    super();
    this.name = 'StateRootError';
  }
}

/** checkShared said no; `timedOutAfterMs` when its limit struck (target_timed_out), else target_unreachable. */
export class TargetUnreachableError extends Error {
  readonly timedOutAfterMs?: number;

  constructor(timedOutAfterMs?: number) {
    super(timedOutAfterMs === undefined ? 'target_unreachable' : 'target_timed_out');
    this.name = 'TargetUnreachableError';
    if (timedOutAfterMs !== undefined) this.timedOutAfterMs = timedOutAfterMs;
  }
}
