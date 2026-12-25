export type ExitCode = 0 | 1 | 2;

export const ERROR_CODES = {
  E_USAGE: "E_USAGE",
  E_INVALID_JSON: "E_INVALID_JSON",
  E_STATE_CORRUPT: "E_STATE_CORRUPT",
  E_YAML_PARSE: "E_YAML_PARSE",
  E_VALIDATION: "E_VALIDATION",
  E_IO: "E_IO",
  E_INTERNAL: "E_INTERNAL",
  E_GUARD_DENY: "E_GUARD_DENY",
} as const;

export type StandardErrorCode = (typeof ERROR_CODES)[keyof typeof ERROR_CODES];

export interface CliError {
  readonly code: string;
  readonly message: string;
  readonly path?: string;
  readonly hint?: string;
}

export interface CliEnvelope<T = Record<string, unknown>> {
  readonly ok: boolean;
  readonly command: string;
  readonly exit_code: ExitCode;
  readonly data?: T;
  readonly errors: readonly CliError[];
  readonly warnings?: readonly string[];
}

export class CliCodedError extends Error {
  readonly code: string;
  readonly path?: string;
  readonly hint?: string;
  readonly exitCode: 1 | 2;

  constructor(
    code: string,
    message: string,
    options?: { path?: string; hint?: string; exitCode?: 1 | 2 },
  ) {
    super(message);
    this.name = "CliCodedError";
    this.code = code;
    this.path = options?.path;
    this.hint = options?.hint;
    this.exitCode = options?.exitCode ?? 1;
  }
}

export function okEnvelope<T = Record<string, unknown>>(
  command: string,
  data?: T,
  warnings?: readonly string[],
): CliEnvelope<T> {
  return {
    ok: true,
    command,
    exit_code: 0,
    ...(data !== undefined ? { data } : {}),
    errors: [],
    ...(warnings && warnings.length > 0 ? { warnings } : {}),
  };
}

export function errorEnvelope<T = Record<string, unknown>>(
  command: string,
  exitCode: 1 | 2,
  errors: readonly CliError[],
  data?: T,
  warnings?: readonly string[],
): CliEnvelope<T> {
  return {
    ok: false,
    command,
    exit_code: exitCode,
    ...(data !== undefined ? { data } : {}),
    errors,
    ...(warnings && warnings.length > 0 ? { warnings } : {}),
  };
}
