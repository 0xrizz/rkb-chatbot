import { CliCodedError, ERROR_CODES } from "./envelope.ts";

export interface ParsedFrontmatter {
  readonly frontmatter: Record<string, unknown>;
  readonly body: string;
  readonly hasFrontmatter: boolean;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

export function parseFrontmatter(raw: string): ParsedFrontmatter {
  const input = raw.startsWith("\uFEFF") ? raw.slice(1) : raw;
  const openMatch = /^---\r?\n/.exec(input);
  if (!openMatch) {
    return {
      frontmatter: {},
      body: input,
      hasFrontmatter: false,
    };
  }

  const afterOpen = input.slice(openMatch[0].length);

  // Handle immediate empty frontmatter: ---\n---
  const immediateClose = /^---(?:\r?\n|$)/.exec(afterOpen);
  if (immediateClose) {
    return {
      frontmatter: {},
      body: afterOpen.slice(immediateClose[0].length),
      hasFrontmatter: true,
    };
  }

  const closeMatch = /\r?\n---(?:\r?\n|$)/.exec(afterOpen);
  if (!closeMatch) {
    throw new CliCodedError(ERROR_CODES.E_YAML_PARSE, "Unterminated YAML frontmatter block", {
      exitCode: 1,
    });
  }

  const yamlSlice = afterOpen.slice(0, closeMatch.index);
  const body = afterOpen.slice(closeMatch.index + closeMatch[0].length);

  if (yamlSlice.trim().length === 0) {
    return {
      frontmatter: {},
      body,
      hasFrontmatter: true,
    };
  }

  let parsed: unknown;
  try {
    parsed = Bun.YAML.parse(yamlSlice);
  } catch (err) {
    throw new CliCodedError(
      ERROR_CODES.E_YAML_PARSE,
      `Failed to parse YAML frontmatter: ${err instanceof Error ? err.message : String(err)}`,
      { exitCode: 1 },
    );
  }

  if (parsed === null || parsed === undefined) {
    return {
      frontmatter: {},
      body,
      hasFrontmatter: true,
    };
  }

  if (!isPlainObject(parsed)) {
    throw new CliCodedError(
      ERROR_CODES.E_YAML_PARSE,
      "YAML frontmatter must deserialize to a mapping/object",
      { exitCode: 1 },
    );
  }

  return {
    frontmatter: parsed,
    body,
    hasFrontmatter: true,
  };
}
