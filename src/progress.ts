// Everything that goes to the terminal.
import { clearScreenDown, cursorTo, moveCursor } from "node:readline";
import { stripVTControlCharacters, styleText } from "node:util";

export type TaskState = "done" | "fail" | "run" | "warn";

/** A node of the progress tree. A task without a state is waiting. */
export interface Task {
  detail?: string;
  state?: TaskState;
  tasks?: Array<Task>;
  title: string;
}

/** One failed command: the glob pattern, the command and its output. */
export interface Failure {
  message: string;
  pattern: string;
  title: string;
}

/** Where the output goes. A terminal also has `isTTY` and `columns`. */
export type Stream = NodeJS.WritableStream & { columns?: number; isTTY?: boolean };

const symbols = {
  done: styleText("green", "√"),
  fail: styleText("red", "×"),
  info: styleText("cyan", "-"),
  pending: styleText("gray", "*"),
  warn: styleText("yellow", "↓"),
};

const SPINNER = ["-", "\\", "|", "/"];
const HIDE_CURSOR = "\u001B[?25l";
const SHOW_CURSOR = "\u001B[?25h";
const FRAME_INTERVAL = 130;

const line =
  (icon: string, color?: "red") =>
  (message: string, stream: Stream = process.stderr): void => {
    stream.write(`${icon} ${color ? styleText(color, message) : message}\n`);
  };

/** The text for failed commands, as the terminal shows it. */
const formatFailures = (failures: Array<Failure>) =>
  failures
    .map(
      ({ message, pattern, title: command }) =>
        `${styleText("red", pattern)} ${styleText("dim", ">")} ${styleText("red", command)}:\n${message}`,
    )
    .join("\n\n");

type Print = (message: string, stream?: Stream) => void;

interface Log {
  error: Print;
  failures: (failures: Array<Failure>, stream?: Stream) => void;
  info: Print;
  /** Plain text on stdout, for help and the version. */
  print: (message: string) => void;
  success: Print;
  warn: Print;
}

export const log: Log = {
  error: line(symbols.fail, "red"),
  failures: (failures, stream = process.stderr) => {
    stream.write(`\n${formatFailures(failures)}\n`);
  },
  info: line(symbols.info),
  print: (message) => {
    process.stdout.write(`${message}\n`);
  },
  success: line(symbols.done),
  warn: line(symbols.warn),
};

const countRows = (text: string, width: number) =>
  stripVTControlCharacters(text)
    .split("\n")
    .reduce((rows, row) => rows + Math.max(1, Math.ceil(row.length / width)), 0);

function title(task: Task) {
  const text = task.state === "fail" ? styleText("red", task.title) : task.title;
  return task.detail ? `${text}${styleText("dim", ` - ${task.detail}`)}` : text;
}

function symbol(task: Task, frame = 0) {
  if (task.state === "run") {
    return styleText("yellow", SPINNER[frame % SPINNER.length] ?? "-");
  }
  return symbols[task.state ?? "pending"];
}

function tree(tasks: Array<Task>, frame: number, level = 0): string {
  return tasks
    .flatMap((task) => {
      const row = `${"  ".repeat(level)}${symbol(task, frame)} ${title(task)}`;
      return task.tasks?.length && task.state !== "done"
        ? [row, tree(task.tasks, frame, level + 1)]
        : [row];
    })
    .join("\n");
}

function leaves(list: Array<Task>, printed: Set<Task>, parents: Array<string> = []): string {
  let output = "";
  for (const task of list) {
    const chain = [...parents, title(task)];
    if (task.tasks) {
      output += leaves(task.tasks, printed, chain);
    } else if (task.state && task.state !== "run" && !printed.has(task)) {
      printed.add(task);
      output += `${symbol(task)} ${chain.join(styleText("yellow", " ≫ "))}\n`;
    }
  }
  return output;
}

export interface Renderer {
  start: (task: Task) => void;
  stop: () => void;
}

/**
 * Draw a task list to `stream`: redrawn in place on a terminal, appended otherwise. The code
 * that runs a task sets its `state`. The renderer never writes it.
 */
export function createRenderer(
  stream: Stream,
  { isTTY = true, quiet = false }: { isTTY?: boolean; quiet?: boolean } = {},
): Renderer {
  const tasks: Array<Task> = [];
  const printed = new Set<Task>();
  let frame = 0;
  let rows = 0;
  let timer: NodeJS.Timeout | undefined;

  function render(last = false) {
    if (quiet) {
      return;
    }
    if (!isTTY) {
      stream.write(leaves(tasks, printed));
      return;
    }

    const output = tree(tasks, frame++);
    if (rows) {
      moveCursor(stream, 0, 1 - rows);
      cursorTo(stream, 0);
      clearScreenDown(stream);
    }
    stream.write(last ? `${output}\n${SHOW_CURSOR}` : output);
    rows = countRows(output, stream.columns || 80);
  }

  function loop() {
    timer = setTimeout(loop, FRAME_INTERVAL);
    render();
  }

  return {
    start(task) {
      tasks.push(task);
      if (timer) {
        return;
      }

      if (isTTY && !quiet) {
        stream.write(HIDE_CURSOR);
      }
      loop();
    },

    stop() {
      clearTimeout(timer);
      timer = undefined;
      render(true);
    },
  };
}
