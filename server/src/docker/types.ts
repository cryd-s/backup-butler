// The shared types of the Docker layer (Design 1). No secret leaves this layer: an environment value, a template or a
// description from Docker is neither stored nor logged; Docker's own message is redacted before it becomes a `detail`.

export type ContainerRunState = 'created' | 'running' | 'paused' | 'restarting' | 'removing' | 'exited' | 'dead';

export interface DockerMount {
  type: string;
  source: string;
  destination: string;
  rw: boolean;
}

export interface ContainerSummary {
  id: string;
  name: string;
  image: string;
  state: ContainerRunState;
  labels: Record<string, string>;
  mounts: DockerMount[];
  ports: number[];
}

export interface ContainerDescription extends ContainerSummary {
  env: string[];
  cmd: string[];
  entrypoint: string[];
  hasHealthcheck: boolean;
  health: 'none' | 'starting' | 'healthy' | 'unhealthy';
  networkMode: string;
  stopTimeout: number | null;
}

/** raw: the text as Docker delivered it (for container.json); never stored, never logged. */
export interface InspectResult {
  description: ContainerDescription;
  raw: string;
}

export const CONTAINER_NAME = /^[a-zA-Z0-9][a-zA-Z0-9_.-]*$/;

/** The longest text of Docker kept as a detail. */
export const DETAIL_MAX_CHARS = 500;
/** An environment value shorter than this is no secret worth hiding (and would eat ordinary words). */
const SECRET_MIN_CHARS = 4;

export class DockerError extends Error {
  readonly kind: 'unreachable' | 'timed_out' | 'refused' | 'own' | 'bad_answer';
  readonly status: number | null;
  /** Docker's message, already redacted, at most 500 characters; never in `message`. */
  readonly detail: string | null;

  constructor(op: string, kind: DockerError['kind'], status: number | null = null, detail: string | null = null) {
    super(`docker ${op} ${kind}${status === null ? '' : ' ' + status}`);
    this.name = 'DockerError';
    this.kind = kind;
    this.status = status;
    this.detail = detail === null ? null : detail.slice(0, DETAIL_MAX_CHARS);
  }
}

/** The values of the environment (KEY=value) that are at least 4 characters long. */
export function secretsOf(env: readonly string[]): string[] {
  const values: string[] = [];
  for (const entry of env) {
    const at = entry.indexOf('=');
    if (at < 0) continue;
    const value = entry.slice(at + 1);
    if (value.length >= SECRET_MIN_CHARS) values.push(value);
  }
  return values;
}

/** Replaces every occurrence of every value by ***, the longest first; then cut to 500 characters. */
export function redact(text: string, secrets: readonly string[]): string {
  let out = text;
  for (const secret of [...secrets].sort((a, b) => b.length - a.length)) {
    if (secret !== '') out = out.split(secret).join('***');
  }
  return out.slice(0, DETAIL_MAX_CHARS);
}
