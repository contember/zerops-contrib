/**
 * The secrets an import YAML declares for one service, from all three places that can hold them:
 * `vault` entries with `sensitive: true`, `dotEnvSecrets` and the deprecated `envSecrets`.
 *
 * No error or reason produced here may contain a value. That includes text next to one: a
 * misplaced comma or line break can turn part of a secret into a field name or a line.
 */
import { usage } from "./errors.ts";

export type DeclaredSecret =
  | { key: string; value: string }
  /** The value cannot be stored as written; `problem` says why, without the value. */
  | { key: string; problem: string };

export interface DeclaredSecrets {
  secrets: DeclaredSecret[];
  /** Why `dotEnvSecrets` could not be read; its keys are then not in `secrets`. */
  unreadable?: string;
}

interface Entry {
  key: string;
  value: string | number | boolean;
  source: "vault" | "envSecrets" | "dotEnvSecrets";
  sensitive: boolean;
}

export function declaredSecrets(
  service: { hostname?: string; vault?: unknown; envSecrets?: unknown; dotEnvSecrets?: unknown },
  preprocessor: boolean,
): DeclaredSecrets {
  const where = `service ${service.hostname}`;
  const dotEnv = readDotEnv(service.dotEnvSecrets, where);
  const entries = [
    ...readVault(service.vault, where),
    ...readEnvSecrets(service.envSecrets, where),
    ...dotEnv.entries,
  ];

  const byKey = new Map<string, Entry[]>();
  for (const entry of entries) byKey.set(entry.key, [...(byKey.get(entry.key) ?? []), entry]);

  const secrets: DeclaredSecret[] = [];
  for (const [key, declared] of byKey) {
    if (!declared.some((entry) => entry.sensitive)) continue;
    const { value, source } = declared[0]!;
    if (declared.some((entry) => !Object.is(entry.value, value))) {
      // Upstream does not say which one wins, so neither value is picked.
      const sources = [...new Set(declared.map((entry) => entry.source))].join(" and ");
      secrets.push({ key, problem: `it is declared more than once with different values (${sources})` });
      continue;
    }
    const problem = storageProblem(value, source, preprocessor);
    secrets.push(problem === null ? { key, value: String(value) } : { key, problem });
  }
  return dotEnv.unreadable === undefined ? { secrets } : { secrets, unreadable: dotEnv.unreadable };
}

/** Why sending the value as it stands would store something else than an import does. */
function storageProblem(value: Entry["value"], source: Entry["source"], preprocessor: boolean): string | null {
  // YAML has already turned 0123 into 123 and 1.10 into 1.1; the written text is gone.
  if (typeof value === "number") return "its value is an unquoted number, which may have lost digits — quote it";
  if (typeof value === "boolean") return null;
  if (value.includes("<@")) return "its value is a preprocessor expression, which the platform expands only on import";
  if (preprocessor && /[\\<>|]/.test(value)) {
    return "its value has a character the preprocessor treats specially (\\ < > |), which only an import evaluates";
  }
  if (source === "dotEnvSecrets" && /^["'`]|^\s|\s$|\s#/.test(value)) {
    return "its .env value has quotes, a comment or outer spaces, whose meaning upstream does not document";
  }
  return null;
}

const isMap = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const isScalar = (value: unknown): value is Entry["value"] =>
  typeof value === "string" || typeof value === "number" || typeof value === "boolean";

/** An entry without a value goes by position: its key may be the rest of a secret split by a comma. */
function noValue(block: string, index: number, where: string): Error {
  return usage(
    `${where}: ${block} entry ${index + 1} has no value`,
    "Quote a value that contains a comma, or write the block without { … }.",
  );
}

function readVault(vault: unknown, where: string): Entry[] {
  if (vault === undefined || vault === null) return [];
  if (!isMap(vault)) throw usage(`${where}: vault must be a map`);
  return Object.entries(vault).map(([key, item], index) => {
    if (item === null) throw noValue("vault", index, where);
    if (isScalar(item)) return { key, value: item, source: "vault", sensitive: false };
    if (!isMap(item)) throw usage(`${where}: vault entry ${key} must be a value, or an object with value and sensitive`);
    const { value, sensitive = false, ...rest } = item;
    if (Object.keys(rest).length > 0) {
      throw usage(
        `${where}: vault entry ${key} has a field other than value and sensitive`,
        "Check for a typo, and write the entry in block form: a comma in an inline { … } value starts a new field.",
      );
    }
    if (!isScalar(value)) throw usage(`${where}: vault entry ${key} needs a value that is a string, number or boolean`);
    if (typeof sensitive !== "boolean") throw usage(`${where}: sensitive of vault entry ${key} must be true or false`);
    return { key, value, source: "vault", sensitive };
  });
}

function readEnvSecrets(envSecrets: unknown, where: string): Entry[] {
  if (envSecrets === undefined || envSecrets === null) return [];
  if (!isMap(envSecrets)) throw usage(`${where}: envSecrets must be a map`);
  return Object.entries(envSecrets).flatMap(([key, value], index) => {
    if (value === null) throw noValue("envSecrets", index, where);
    if (!isScalar(value)) throw usage(`${where}: envSecrets entry ${key} must be a string`);
    // An import reads this one as the service's isolation setting, not as a variable.
    if (key === "envIsolation") return [];
    return [{ key, value, source: "envSecrets", sensitive: true }];
  });
}

/** A quoted value that ends on its line; an escaped quote does not end it. */
const CLOSED_QUOTE = /^(["'`])(?:\\.|(?!\1)[^\\])*\1\s*(?:#.*)?$/;

/**
 * Upstream documents `.env` text only as one `KEY=value` pair per line. Anything else makes the
 * whole block unreadable: the lines after it may be the rest of a value rather than keys.
 */
function readDotEnv(text: unknown, where: string): { entries: Entry[]; unreadable?: string } {
  if (text === undefined || text === null) return { entries: [] };
  if (typeof text !== "string") throw usage(`${where}: dotEnvSecrets must be text with one KEY=value per line`);
  const entries: Entry[] = [];
  for (const [index, line] of text.split(/\r?\n/).entries()) {
    if (line.trim() === "" || line.trimStart().startsWith("#")) continue;
    const pair = /^([a-zA-Z_][a-zA-Z0-9_]*)=(.*)$/.exec(line);
    const value = pair?.[2] ?? "";
    if (!pair || (/^["'`]/.test(value) && !CLOSED_QUOTE.test(value))) {
      return { entries: [], unreadable: `line ${index + 1} is not a complete KEY=value pair` };
    }
    entries.push({ key: pair[1]!, value, source: "dotEnvSecrets", sensitive: true });
  }
  return { entries };
}
