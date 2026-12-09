import { readFileSync } from "node:fs";
import { chmod, mkdir, symlink } from "node:fs/promises";
import { join } from "node:path";

import { describe, expect, it } from "vite-plus/test";

import { VALID_HOOKS } from "../src/config.ts";
import { loadConfig, resolveSettings } from "../src/config.ts";
import { testRepo as repo } from "./helpers.ts";

const json = (value: unknown) => JSON.stringify(value);
const canTestFilePermissions = process.platform !== "win32" && process.getuid?.() !== 0;

async function problems(files: Record<string, string>): Promise<string> {
  const r = repo(files);
  try {
    await loadConfig(r.dir);
  } catch (error) {
    return String(error instanceof Error ? error.message : error);
  }
  throw new Error("expected loadConfig to reject");
}

describe("loadConfig", () => {
  it("reads the tinyhooks key from package.json", async () => {
    const r = repo({
      "package.json": json({ tinyhooks: { hooks: { "pre-commit": "echo hi" } } }),
    });

    expect(await loadConfig(r.dir)).toEqual({
      hooks: { "pre-commit": "echo hi" },
      preserveUnused: false,
      options: {},
    });
  });

  it.each([
    ".tinyhooks.json",
    ".tinyhooks.json",
    ".tinyhooks.config.json",
    "tinyhooks.json",
    "tinyhooks.json",
    "tinyhooks.config.json",
    ".config/tinyhooks.json",
    ".config/tinyhooks.json",
  ])("reads %s", async (name) => {
    const r = repo({ [name]: json({ hooks: { "commit-msg": "a" } }) });

    expect((await loadConfig(r.dir)).hooks).toEqual({ "commit-msg": "a" });
  });

  it("ignores a package.json without the tinyhooks key", async () => {
    const r = repo({
      "package.json": json({ name: "x" }),
      ".tinyhooks.json": json({ hooks: { "commit-msg": "a" } }),
    });

    expect((await loadConfig(r.dir)).hooks).toEqual({ "commit-msg": "a" });
  });

  it.runIf(canTestFilePermissions)(
    "reports inaccessible configuration paths both in discovery and when explicit",
    async () => {
      const hooks = { "pre-commit": "echo ok" };
      const r = repo({ ".tinyhooks.json": json({ hooks }) });
      const configDir = join(r.dir, ".config");
      await mkdir(configDir, { mode: 0o000 });

      try {
        await expect(loadConfig(r.dir)).rejects.toMatchObject({ cause: { code: "EACCES" } });
        await expect(loadConfig(r.dir, { file: ".config/tinyhooks.json" })).rejects.toMatchObject({
          cause: { code: "EACCES" },
        });
      } finally {
        await chmod(configDir, 0o700);
      }
    },
  );

  it.skipIf(process.platform === "win32")(
    "reports a symlink loop even for a discovered candidate",
    async () => {
      const hooks = { "pre-commit": "echo ok" };
      const r = repo({ ".tinyhooks.json": json({ hooks }) });
      const file = "tinyhooks.json";
      await symlink(file, join(r.dir, file));

      await expect(loadConfig(r.dir)).rejects.toMatchObject({ cause: { code: "ELOOP" } });
      await expect(loadConfig(r.dir, { file })).rejects.toMatchObject({ cause: { code: "ELOOP" } });
    },
  );

  it.runIf(canTestFilePermissions)(
    "reports a read failure for an existing discovery candidate",
    async () => {
      const r = repo({ ".tinyhooks.json": "{}" });
      await chmod(join(r.dir, ".tinyhooks.json"), 0o000);

      await expect(loadConfig(r.dir)).rejects.toMatchObject({ cause: { code: "EACCES" } });
    },
  );

  it.each([
    ["package.json", "tinyhooks.config.json"],
    ["package.json", ".tinyhooks.json"],
    [".tinyhooks.json", "tinyhooks.config.json"],
  ])("rejects a project with both %s and %s", async (first, second) => {
    const config = { hooks: { "pre-commit": "x" } };
    const contents: Record<string, string> = Object.fromEntries(
      Object.entries({
        "package.json": json({ tinyhooks: config }),
        "tinyhooks.config.json": json(config),
        ".tinyhooks.json": json(config),
      }),
    );
    const r = repo({ [first]: contents[first]!, [second]: contents[second]! });

    await expect(loadConfig(r.dir)).rejects.toThrow(
      `Found more than one tinyhooks configuration: ${first}, ${second}.`,
    );
  });

  it("returns empty defaults when no config exists", async () => {
    const r = repo({ "package.json": json({ name: "x" }) });

    expect(await loadConfig(r.dir)).toStrictEqual({
      hooks: {},
      preserveUnused: false,
      options: {},
    });
  });

  it("accepts a relative schema path without resolving it", async () => {
    const r = repo({
      ".tinyhooks.json": json({ $schema: "./missing-schema.json", hooks: {} }),
    });

    expect(await loadConfig(r.dir)).toEqual({ hooks: {}, preserveUnused: false, options: {} });
  });

  it("keeps each hook as written", async () => {
    const r = repo({
      ".tinyhooks.json": json({
        hooks: {
          "pre-commit": ["tinyhooks staged", "tsc"],
          "commit-msg": "x",
          "pre-push": ["a", "b"],
        },
      }),
    });

    expect(await loadConfig(r.dir)).toEqual({
      hooks: {
        "pre-commit": ["tinyhooks staged", "tsc"],
        "commit-msg": "x",
        "pre-push": ["a", "b"],
      },
      preserveUnused: false,
      options: {},
    });
  });

  it("reads the options section", async () => {
    const r = repo({
      ".tinyhooks.json": json({
        options: {
          parallel: false,
          bail: true,
          allowEmpty: true,
          restage: false,
          preserveUnused: ["pre-push"],
        },
      }),
    });

    expect(await loadConfig(r.dir)).toEqual({
      hooks: {},
      preserveUnused: ["pre-push"],
      options: { parallel: false, bail: true, allowEmpty: true, restage: false },
    });
  });

  it("reports problems in the options section", async () => {
    const message = await problems({
      ".tinyhooks.json": json({
        options: { parallel: "no", constructor: true, preserveUnused: ["pre-comit"] },
      }),
    });

    expect(message).toContain("options.parallel: must be true or false");
    expect(message).toContain(
      "options.constructor: unknown option (expected allowEmpty, bail, parallel, restage, preserveUnused)",
    );
    expect(message).toContain('options.preserveUnused[0]: unknown git hook "pre-comit"');
    expect(message).toContain("Valid hooks:");
  });

  it("rejects preserveUnused that is not a boolean or a list", async () => {
    const message = await problems({
      ".tinyhooks.json": json({ options: { preserveUnused: 1 } }),
    });

    expect(message).toContain(
      "options.preserveUnused: must be true, false or a list of hook names",
    );
  });

  it("reports invalid preserveUnused entries by index without coercing their values", async () => {
    const message = await problems({
      ".tinyhooks.json": json({
        options: { preserveUnused: [{ toString: null }, "pre-comit"] },
      }),
    });

    expect(message).toContain("options.preserveUnused[0]: must be a git hook name string");
    expect(message).toContain('options.preserveUnused[1]: unknown git hook "pre-comit"');
  });

  it("rejects an options section that is not an object", async () => {
    const message = await problems({ ".tinyhooks.json": json({ options: true }) });

    expect(message).toContain("options: must be an object");
  });

  it("accepts a list of commands for a hook", async () => {
    const r = repo({
      ".tinyhooks.json": json({ hooks: { "pre-push": ["pnpm lint", "pnpm test"] } }),
    });

    expect((await loadConfig(r.dir)).hooks).toEqual({ "pre-push": ["pnpm lint", "pnpm test"] });
  });

  it.each([[[]], [""], [" \t"], [5]])("rejects the hook value %j", async (v) => {
    const message = await problems({ ".tinyhooks.json": json({ hooks: { "pre-push": v } }) });

    expect(message).toContain("hooks.pre-push: must be a command or a non-empty list of commands");
  });

  it("reports each invalid command with its list index", async () => {
    const message = await problems({
      ".tinyhooks.json": json({
        hooks: { "pre-push": ["ok", "", 5] },
        staged: { "*.js": ["ok", " \n"] },
      }),
    });

    expect(message).toContain("hooks.pre-push[1]: must be a non-blank command string");
    expect(message).toContain("hooks.pre-push[2]: must be a non-blank command string");
    expect(message).toContain('staged["*.js"][1]: must be a non-blank command string');
  });
});

const top = (staged: unknown) => ({ ".tinyhooks.json": json({ staged }) });

describe("top-level staged key", () => {
  it("reads the top-level staged key next to the hooks", async () => {
    const staged = { "*.js": "eslint", "*.css": ["a", "b"] };
    const r = repo({
      ".tinyhooks.json": json({ hooks: { "pre-commit": "tinyhooks staged" }, staged }),
    });

    expect(await loadConfig(r.dir)).toEqual({
      hooks: { "pre-commit": "tinyhooks staged" },
      staged,
      preserveUnused: false,
      options: {},
    });
  });

  it("reports problems in the top-level staged key", async () => {
    const message = await problems(top({ "*.js": 5, "*.css": [], "!(a).js": "fmt", "": "fmt" }));

    expect(message).toContain('staged["*.js"]: must be a command or a non-empty list of commands');
    expect(message).toContain('staged["*.css"]: must be a command or a non-empty list of commands');
    expect(message).toContain('staged["!(a).js"]: "!(" groups are not supported');
    expect(message).toContain('staged[""]: glob pattern must not be empty');
  });

  it("rejects an empty top-level staged key and one that is not an object", async () => {
    expect(await problems(top({}))).toContain("staged: must have at least one pattern");
    expect(await problems(top("eslint"))).toContain(
      "staged: must be an object mapping glob patterns to commands",
    );
  });
});

const pre = (value: unknown) => ({ ".tinyhooks.json": json({ hooks: { "pre-commit": value } }) });

describe("hook objects", () => {
  it("rejects a hook that is an object", async () => {
    const message = await problems(pre({ run: "x" }));

    expect(message).toContain(
      "hooks.pre-commit: must be a command or a non-empty list of commands",
    );
  });
});

describe("invalid configuration", () => {
  it("rejects a server-side hook and an option at the top level", async () => {
    const message = await problems({
      ".tinyhooks.json": json({ hooks: { "pre-receive": "x" }, preserveUnused: true }),
    });

    expect(message).toContain('hooks.pre-receive: unknown git hook "pre-receive"');
    expect(message).toContain(
      "preserveUnused: unknown key (expected hooks, options, staged or $schema)",
    );
  });

  it.each([[null], [[]], ["echo hi"]])("rejects a hooks section of %j", async (hooks) => {
    const message = await problems({ ".tinyhooks.json": json({ hooks }) });

    expect(message).toContain("hooks: must be an object");
  });

  it("points a top-level hook to its new location", async () => {
    const message = await problems({
      ".tinyhooks.json": json({ "pre-commit": "x", hooks: { "pre-push": "y" } }),
    });

    expect(message).toContain('pre-commit: move this hook to "hooks.pre-commit"');
  });

  it("reports every problem at once, with a list of the valid hooks for a misspelled one", async () => {
    const message = await problems({
      ".tinyhooks.json": json({ hooks: { "pre-comit": "x", "commit-msg": "" }, foo: 1 }),
    });

    expect(message).toContain('hooks.pre-comit: unknown git hook "pre-comit"');
    expect(message).toContain(
      "hooks.commit-msg: must be a command or a non-empty list of commands",
    );
    expect(message).toContain("foo: unknown key");
    expect(message).toContain(`Valid hooks: ${VALID_HOOKS.join(", ")}`);
  });

  it("rejects a configuration that is not an object", async () => {
    expect(await problems({ ".tinyhooks.json": json([]) })).toContain(
      "configuration must be an object",
    );
  });

  it("rejects a null tinyhooks key in package.json", async () => {
    const message = await problems({ "package.json": json({ tinyhooks: null }) });

    expect(message).toContain("Invalid tinyhooks configuration in package.json:");
    expect(message).toContain("configuration must be an object");
  });

  it("reports top-level keys that match Object.prototype properties as unknown", async () => {
    const message = await problems({ ".tinyhooks.json": '{"__proto__":{},"constructor":{}}' });

    expect(message).toContain("__proto__: unknown key");
    expect(message).toContain("constructor: unknown key");
  });

  it("rejects an invalid schema reference", async () => {
    const message = await problems({ ".tinyhooks.json": json({ $schema: "  " }) });

    expect(message).toContain("$schema: must be a non-blank string");
  });

  it("reports a valid JSON package.json with an invalid root", async () => {
    const r = repo({ "package.json": "null" });

    await expect(loadConfig(r.dir)).rejects.toThrow("package.json must contain an object");
    await expect(loadConfig(r.dir, { file: "package.json" })).rejects.toThrow(
      "package.json must contain an object",
    );
  });

  it("names the file when the config cannot be parsed", async () => {
    const message = await problems({ ".tinyhooks.json": "{ not json" });

    expect(message).toMatch(/^Failed to read .*\.tinyhooks\.json: /u);
  });
});

describe("schema.json", () => {
  const schema = JSON.parse(readFileSync(new URL("../schema.json", import.meta.url), "utf8"));
  const { hooks, options } = schema.properties;

  it("lists the sections, hooks and settings that loadConfig accepts", () => {
    expect(Object.keys(schema.properties).toSorted()).toEqual(
      ["$schema", "hooks", "options", "staged"].toSorted(),
    );
    expect(Object.keys(hooks.properties)).toEqual([...VALID_HOOKS]);
    expect(options.properties.preserveUnused.anyOf[1].items.enum).toEqual([...VALID_HOOKS]);
    expect(Object.keys(options.properties).toSorted()).toEqual(
      [...Object.keys(resolveSettings()), "preserveUnused"].toSorted(),
    );
  });
});

describe("resolveSettings", () => {
  it("starts from the defaults", () => {
    expect(resolveSettings()).toEqual({
      allowEmpty: false,
      bail: false,
      parallel: true,
      restage: true,
    });
  });

  it("lets a later layer win and skips settings that are undefined", () => {
    const settings = resolveSettings(
      { bail: true, parallel: false },
      { parallel: undefined, restage: false },
    );

    expect(settings).toEqual({ allowEmpty: false, bail: true, parallel: false, restage: false });
  });

  it("ignores keys that are not settings", () => {
    const layer = { bail: true, preserveUnused: true };

    expect(resolveSettings(layer)).not.toHaveProperty("preserveUnused");
  });
});

describe("loadConfig with an explicit file", () => {
  it("loads it instead of discovering one, relative to cwd", async () => {
    const r = repo({
      ".tinyhooks.json": json({ hooks: { "pre-commit": "discovered" } }),
      "config/custom.json": json({ hooks: { "pre-push": "explicit" } }),
    });

    const config = await loadConfig(r.dir, { file: "config/custom.json" });

    expect(config.hooks).toEqual({ "pre-push": "explicit" });
  });

  it("reads the tinyhooks key when the file is a package.json", async () => {
    const r = repo({
      "sub/package.json": json({ tinyhooks: { hooks: { "pre-commit": "x" } } }),
    });

    expect((await loadConfig(r.dir, { file: "sub/package.json" })).hooks).toEqual({
      "pre-commit": "x",
    });
  });

  it.each(["nope.json", "nope.js", "package.json/config.json"])(
    "reports %s as a missing file",
    async (file) => {
      const r = repo({ "package.json": "{}" });

      await expect(loadConfig(r.dir, { file })).rejects.toThrow(
        `Configuration file ${file} not found.`,
      );
    },
  );

  it.each(["config.js", "config.mjs", "config.yaml"])("rejects %s", async (name) => {
    const r = repo({ [name]: "x" });

    await expect(loadConfig(r.dir, { file: name })).rejects.toThrow(
      `${name}: tinyhooks reads only JSON configuration files.`,
    );
  });

  it("rejects a package.json without a tinyhooks key", async () => {
    const r = repo({ "package.json": json({ name: "x" }) });

    await expect(loadConfig(r.dir, { file: "package.json" })).rejects.toThrow(
      'package.json has no "tinyhooks" key.',
    );
  });

  it("names the file in validation errors", async () => {
    const r = repo({ "custom.json": json({ hooks: { "pre-comit": "x" } }) });

    await expect(loadConfig(r.dir, { file: "custom.json" })).rejects.toThrow(
      "Invalid tinyhooks configuration in custom.json:",
    );
  });
});
