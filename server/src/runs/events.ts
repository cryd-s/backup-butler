import type { LiveRun, ServerEvent } from '../api-types.ts';

// Tells the browsers what a run does. A listener that throws is skipped: the
// run and the other listeners carry on.

type Listener = (event: ServerEvent) => void;

export class RunEvents {
  /** One entry per subscription, so the same function can sign up twice and off once. */
  private readonly subscriptions = new Set<{ listener: Listener }>();
  private live: LiveRun | null = null;

  /** Returns the sign-off. */
  on(listener: Listener): () => void {
    const subscription = { listener };
    this.subscriptions.add(subscription);
    return () => {
      this.subscriptions.delete(subscription);
    };
  }

  emit(event: ServerEvent): void {
    if (event.type === 'run') this.live = event.run;
    for (const { listener } of [...this.subscriptions]) {
      try {
        listener(event);
      } catch {
        // One broken listener (a browser gone away) must not stop the run or the others.
      }
    }
  }

  /** The run announced last; null when none works. */
  current(): LiveRun | null {
    return this.live;
  }
}
