// The glob patterns of the `staged` key.
const escapeChar = (char: string) => char.replaceAll(/[\\^$.*+?()[\]{}|/]/gu, String.raw`\$&`);
const escapeClassChar = (char: string) => (char === "-" ? String.raw`\-` : escapeChar(char));

function bracketEnd(str: string, start: number) {
  let pos = start + 1;
  if (str[pos] === "!" || str[pos] === "^") {
    pos++;
  }
  if (str[pos] === "]") {
    pos++;
  }
  for (; pos < str.length; pos++) {
    if (str[pos] === "\\") {
      pos++;
    } else if (str[pos] === "]") {
      return pos;
    }
  }
  return -1;
}

function skipLiteral(str: string, pos: number) {
  if (str[pos] === "\\") {
    return pos + 1;
  }
  const end = bracketEnd(str, pos);
  return end === -1 ? pos : end;
}

function parseBrace(str: string, start: number) {
  const parts: Array<string> = [];
  let depth = 0;
  let last = start + 1;
  for (let pos = start; pos < str.length; pos++) {
    const char = str.charAt(pos);
    if (char === "\\" || char === "[") {
      pos = skipLiteral(str, pos);
    } else if (char === "{") {
      depth++;
    } else if (char === "}" && --depth === 0) {
      parts.push(str.slice(last, pos));
      return { end: pos, parts };
    } else if (char === "," && depth === 1) {
      parts.push(str.slice(last, pos));
      last = pos + 1;
    }
  }
  return;
}

function expandBraces(str: string, from = 0): Array<string> {
  for (let pos = from; pos < str.length; pos++) {
    const char = str.charAt(pos);
    if (char === "\\" || char === "[") {
      pos = skipLiteral(str, pos);
    } else if (char === "{") {
      const brace = parseBrace(str, pos);
      if (!brace) {
        continue;
      }
      if (brace.parts.length === 1) {
        pos = brace.end;
        continue;
      }
      const before = str.slice(0, pos);
      const after = str.slice(brace.end + 1);
      return brace.parts.flatMap((part) => expandBraces(before + part + after, pos));
    }
  }
  return [str];
}

function bracket(body: string) {
  const negate = body[0] === "!" || body[0] === "^";
  const chars = negate ? body.slice(1) : body;
  let set = "";
  for (let pos = 0; pos < chars.length; pos++) {
    const char = chars.charAt(pos);
    if (char === "\\" && pos + 1 < chars.length) {
      const escaped = chars.charAt(++pos);
      set += /\w/u.test(escaped) ? escaped : escapeClassChar(escaped);
    } else {
      set += String.raw`]^\[`.includes(char) ? `\\${char}` : char;
    }
  }
  return `[${negate ? "^/" : ""}${set}]`;
}

function compile(pattern: string) {
  let out = "";
  for (let pos = 0; pos < pattern.length; pos++) {
    const char = pattern.charAt(pos);

    if (char === "\\") {
      out += pos + 1 < pattern.length ? escapeChar(pattern.charAt(++pos)) : String.raw`\\`;
    } else if ("?*+@!".includes(char) && pattern[pos + 1] === "(") {
      throw new Error(
        `"${char}(" groups are not supported: use braces like {a,b}, or escape the ( with a backslash`,
      );
    } else if (char === "/") {
      if (pattern.startsWith("/**", pos) && pos + 3 === pattern.length) {
        out += "(?:/.*)?";
        pos += 2;
      } else {
        out += "/";
      }
    } else if (char === "*") {
      let end = pos + 1;
      while (pattern[end] === "*") {
        end++;
      }
      const segmentStart = pos === 0 || pattern[pos - 1] === "/";
      if (end - pos > 1 && segmentStart && end === pattern.length) {
        out += ".*";
        pos = end - 1;
      } else if (end - pos > 1 && segmentStart && pattern[end] === "/") {
        out += "(?:[^/]*/)*";
        pos = end;
      } else {
        out += "[^/]*";
        pos = end - 1;
      }
    } else if (char === "?") {
      out += "[^/]";
    } else if (char === "[" && bracketEnd(pattern, pos) !== -1) {
      const end = bracketEnd(pattern, pos);
      out += bracket(pattern.slice(pos + 1, end));
      pos = end;
    } else {
      out += escapeChar(char);
    }
  }
  return out;
}

/** Convert a glob to an anchored RegExp. Throws for a group like `!(a)`. */
export function globToRegex(glob: string): RegExp {
  const sources = expandBraces(glob).map((pattern) => compile(pattern));
  return new RegExp(`^(?:${sources.join("|")})$`, "u");
}

/**
 * Build a matcher for a glob and a path with forward slashes. A pattern without a slash
 * matches the file name at any depth.
 */
export function createMatcher(glob: string): (file: string) => boolean {
  const regex = globToRegex(glob);
  const anyDepth = !glob.includes("/");
  return (file: string) => regex.test(anyDepth ? file.slice(file.lastIndexOf("/") + 1) : file);
}
