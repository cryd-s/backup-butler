import type { LiveRun, ServerEvent } from '../../server/src/api-types.ts';

// Tells the page what the program does, over GET /api/events, in the frames of the app's stream (http/run-routes.ts).
// A listener that throws is skipped: the restore and the other listeners carry on.

type Listener = (event: ServerEvent) => void;

export class ProgramEvents {
  /** One entry per subscription, so the same function can sign up twice and off once. */
  readonly #subscriptions = new Set<{ listener: Listener }>();
  #live: LiveRun | null = null;

  /** Returns the sign-off. */
  on(listener: Listener): () => void {
    const subscription = { listener };
    this.#subscriptions.add(subscription);
    return () => {
      this.#subscriptions.delete(subscription);
    };
  }

  emit(event: ServerEvent): void {
    if (event.type === 'run') this.#live = event.run;
    for (const { listener } of [...this.#subscriptions]) {
      try {
        listener(event);
      } catch {
        // One broken listener (a browser gone away) must not stop the others.
      }
    }
  }

  /** The run announced last; null when none works. */
  current(): LiveRun | null {
    return this.#live;
  }
}

/** `event: <type>\ndata: <json>\n\n`, as http/run-routes.ts writes it (run: the LiveRun, changed: { what }). */
export function frame(event: ServerEvent): string {
  const data = event.type === 'run' ? event.run : { what: event.what };
  return `event: ${event.type}\ndata: ${JSON.stringify(data)}\n\n`;
}
