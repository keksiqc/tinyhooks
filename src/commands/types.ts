/** An option of the command line. */
export interface Option {
  description: string;
  name: string;
  short?: string;
  /** The name of the value. An option without it is a switch. */
  value?: string;
}

export interface Invocation {
  args: Array<string>;
  config?: string;
  /** The switches that are on. */
  flags: Set<string>;
}

export interface Command {
  /** The positional arguments, as the help shows them. */
  args?: string;
  description: string;
  name: string;
  options?: Array<Option>;
  /** Returns the exit code. */
  run: (invocation: Invocation) => number | Promise<number>;
}
