import { describe, expect, test } from "bun:test";
import { declaredSecrets } from "./declared-secrets.ts";

const sensitive = (value: unknown) => ({ value, sensitive: true });
/** `created`, or `reported` for a key that must not be stored as written. */
const outcome = (service: Parameters<typeof declaredSecrets>[0], preprocessor = false) =>
  Object.fromEntries(
    declaredSecrets({ hostname: "app", ...service }, preprocessor).secrets.map((s) => [s.key, "problem" in s ? "reported" : "created"]),
  );

describe("the same key in two places", () => {
  test("is one secret when the values agree", () => {
    expect(declaredSecrets({ vault: { K: sensitive("v") }, envSecrets: { K: "v" }, dotEnvSecrets: "K=v" }, false)).toEqual({
      secrets: [{ key: "K", value: "v" }],
    });
  });

  test("is reported when they differ, also within dotEnvSecrets and against a plain entry", () => {
    expect(outcome({ vault: { K: sensitive("a") }, dotEnvSecrets: "K=b" })).toEqual({ K: "reported" });
    expect(outcome({ dotEnvSecrets: "K=a\nK=b" })).toEqual({ K: "reported" });
    expect(outcome({ vault: { K: "a" }, envSecrets: { K: "b" } })).toEqual({ K: "reported" });
  });
});

test("special characters are literal unless the preprocessor is on", () => {
  const service = { envSecrets: { A: "a|b", B: "a\\b", C: "<text>", D: "${db_password}" } };
  expect(outcome(service)).toEqual({ A: "created", B: "created", C: "created", D: "created" });
  expect(outcome(service, true)).toEqual({ A: "reported", B: "reported", C: "reported", D: "created" });
});

test("an unquoted number is reported, a boolean is stored as text", () => {
  expect(declaredSecrets({ vault: { FLAG: sensitive(true) } }, false).secrets).toEqual([{ key: "FLAG", value: "true" }]);
  expect(outcome({ vault: { PIN: sensitive(123) } })).toEqual({ PIN: "reported" });
});

test("dotEnv syntax upstream does not document is reported", () => {
  expect(outcome({ dotEnvSecrets: "A='q'\r\nB=x # note\r\nC= x\r\nD=a#b\r\n" })).toEqual({
    A: "reported",
    B: "reported",
    C: "reported",
    D: "created",
  });
  expect(declaredSecrets({ dotEnvSecrets: "A=1\nexport B=2" }, false)).toEqual({
    secrets: [],
    unreadable: "line 2 is not a complete KEY=value pair",
  });
});

test("a quoted value that goes on to the next line makes the block unreadable, not a key of its rest", () => {
  for (const start of ['A="ab', 'A="ab\\"cd', "A='ab"]) {
    expect(declaredSecrets({ dotEnvSecrets: `${start}\nZm9vYmFy=="` }, false)).toEqual({
      secrets: [],
      unreadable: "line 1 is not a complete KEY=value pair",
    });
  }
  expect(outcome({ dotEnvSecrets: 'A="x\\"y" # note\nB=2' })).toEqual({ A: "reported", B: "created" });
});

test("envIsolation among envSecrets is a setting, not a secret", () => {
  expect(outcome({ envSecrets: { envIsolation: "none", K: "v" } })).toEqual({ K: "created" });
});

test.each([
  ["a list as vault", { vault: ["K"] }],
  ["a misspelt field", { vault: { K: { value: "v", sensitve: true } } }],
  ["no value", { vault: { K: { sensitive: true } } }],
  ["a null entry", { vault: { K: null } }],
  ["sensitive as text", { vault: { K: { value: "v", sensitive: "true" } } }],
  ["a nested envSecrets value", { envSecrets: { K: { value: "v" } } }],
  ["a map as dotEnvSecrets", { dotEnvSecrets: { K: "v" } }],
])("rejects %s", (_name, service) => {
  expect(() => declaredSecrets({ hostname: "app", ...service }, false)).toThrow("service app: ");
});

test("empty blocks declare nothing", () => {
  expect(declaredSecrets({ vault: null, envSecrets: null, dotEnvSecrets: "" }, true)).toEqual({ secrets: [] });
});
