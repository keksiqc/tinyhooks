import { stripVTControlCharacters } from "node:util";

import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import { formatFailures, formatProgress, log } from "../src/progress.ts";

const plain = stripVTControlCharacters;

afterEach(() => vi.restoreAllMocks());

describe("formatProgress", () => {
  it.each([
    ["done", "√"],
    ["fail", "×"],
    ["skip", "↓"],
  ] as const)("marks a %s step", (state, symbol) => {
    expect(plain(formatProgress({ state, step: "Preparing" }))).toBe(`${symbol} Preparing`);
  });

  it.each([
    [1, "1 file"],
    [2, "2 files"],
  ])("names the pattern, %i matches and the command", (files, count) => {
    const line = formatProgress({
      command: "eslint",
      files,
      pattern: "*.js",
      state: "done",
      step: "Running",
    });

    expect(plain(line)).toBe(`√ Running ≫ *.js - ${count} ≫ eslint`);
  });
});

describe("formatFailures", () => {
  it("puts the output of each command under its name", () => {
    const text = formatFailures([
      { command: "a", message: "one", pattern: "*.js" },
      { command: "b", message: "two", pattern: "*.css" },
    ]);

    expect(plain(text)).toBe("*.js > a:\none\n\n*.css > b:\ntwo");
  });
});

describe("log", () => {
  it.each(["success", "warn", "info", "error"] as const)(
    "%s writes the message as it is to stderr",
    (kind) => {
      const write = vi.spyOn(process.stderr, "write").mockReturnValue(true);

      log[kind]("keep *this* and src/**/*.js");

      expect(plain(String(write.mock.calls[0]?.[0]))).toMatch(
        /^\S+ keep \*this\* and src\/\*\*\/\*\.js\n$/u,
      );
    },
  );
});
