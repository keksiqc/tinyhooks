// Everything that goes to the terminal, one line at a time.
import { styleText } from "node:util";

/** A finished step of the staged run, or a finished command of one pattern. */
export interface Progress {
  command?: string;
  files?: number;
  pattern?: string;
  state: "done" | "fail" | "skip";
  step: string;
}

/** One failed command: the glob pattern, the command and its output. */
export interface Failure {
  command: string;
  message: string;
  pattern: string;
}

const symbols = {
  done: styleText("green", "√"),
  fail: styleText("red", "×"),
  info: styleText("cyan", "-"),
  skip: styleText("yellow", "↓"),
};

const write = (line: string): void => {
  process.stderr.write(`${line}\n`);
};

export function formatProgress({ command, files, pattern, state, step }: Progress): string {
  const title = state === "fail" ? styleText("red", step) : step;
  if (command === undefined) {
    return `${symbols[state]} ${title}`;
  }
  const count = styleText("dim", ` - ${files} ${files === 1 ? "file" : "files"}`);
  const arrow = styleText("yellow", " ≫ ");
  return `${symbols[state]} ${[step, `${pattern}${count}`, command].join(arrow)}`;
}

export function formatFailures(failures: Array<Failure>): string {
  return failures
    .map(
      ({ command, message, pattern }) =>
        `${styleText("red", pattern)} ${styleText("dim", ">")} ${styleText("red", command)}:\n${message}`,
    )
    .join("\n\n");
}

interface Log {
  error: (message: string) => void;
  failures: (failures: Array<Failure>) => void;
  info: (message: string) => void;
  /** Plain text on stdout, for help and the version. */
  print: (message: string) => void;
  progress: (progress: Progress) => void;
  success: (message: string) => void;
  warn: (message: string) => void;
}

export const log: Log = {
  error: (message) => write(`${symbols.fail} ${styleText("red", message)}`),
  failures: (failures) => write(`\n${formatFailures(failures)}`),
  info: (message) => write(`${symbols.info} ${message}`),
  print: (message) => {
    process.stdout.write(`${message}\n`);
  },
  progress: (progress) => write(formatProgress(progress)),
  success: (message) => write(`${symbols.done} ${message}`),
  warn: (message) => write(`${symbols.skip} ${message}`),
};
