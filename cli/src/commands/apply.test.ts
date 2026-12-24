/**
 * The emitter is the one place `zops apply` can silently corrupt an import: it
 * rebuilds a partial document for the services that are missing, and whatever
 * it gets wrong the platform accepts as fact. So every case here re-parses its
 * own output, and the preprocessor cases assert the expression survives the
 * round trip untouched — the platform expands it after this, not before.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { emitYaml, scalingPlan, servicesDocument } from "./apply.ts";

test("round-trips scalars, nesting and lists", () => {
  const value = {
    hostname: "pim",
    type: "bun@1.3.9",
    enableSubdomainAccess: true,
    minContainers: 1,
    verticalAutoscaling: { cpuMode: "SHARED", maxCpu: 4 },
    tags: ["a", "b"],
  };
  expect(Bun.YAML.parse(emitYaml(value))).toEqual(value);
});

test("keeps preprocessor expressions verbatim", () => {
  const document = servicesDocument(
    [
      {
        hostname: "pim",
        type: "bun@1.3.9",
        envSecrets: { PIM_SESSION_SECRET: "<@generateRandomString(<64>)>" },
      },
    ],
    true,
  );
  expect(document.startsWith("#yamlPreprocessor=on\n")).toBe(true);

  const parsed = Bun.YAML.parse(document) as {
    services: { envSecrets: Record<string, string> }[];
  };
  expect(parsed.services[0]!.envSecrets.PIM_SESSION_SECRET).toBe(
    "<@generateRandomString(<64>)>",
  );
});

test("emits several services as a list", () => {
  const document = servicesDocument(
    [
      { hostname: "pimdb", type: "postgresql:single@18", profile: "oltp-hobby" },
      { hostname: "pimblobs", type: "object-storage", objectStorageSize: 5 },
    ],
    false,
  );
  expect(Bun.YAML.parse(document)).toEqual({
    services: [
      { hostname: "pimdb", type: "postgresql:single@18", profile: "oltp-hobby" },
      { hostname: "pimblobs", type: "object-storage", objectStorageSize: 5 },
    ],
  });
});

test("survives values that would break a naive quoter", () => {
  const value = {
    // Backslashes, quotes and a reference the second pass must still see.
    url: 'postgresql://u:p@h:5432/d?x="1"\\y',
    reference: "${db_connectionString}",
  };
  expect(Bun.YAML.parse(emitYaml(value))).toEqual(value);
});

test("emits a multi-line value as a block scalar", () => {
  const value = { key: "line one\nline two\n" };
  const emitted = emitYaml(value);
  expect(emitted).toContain("|");
  expect(Bun.YAML.parse(emitted)).toEqual({ key: "line one\nline two\n" });
});

/* Scaling goes through the same body builder as `zops scale set`; these pin that `apply` sends
   the keys the server reads and keeps what the declaration does not mention. */
const runtime = {
  autoscalingProfileId: null,
  autoscalingProfileOverrides: null,
  customAutoscaling: {
    horizontalAutoscaling: { minContainerCount: 1, maxContainerCount: 1 },
    verticalAutoscaling: {
      cpuMode: "SHARED",
      startCpuCoreCount: 2,
      swapEnabled: true,
      minFreeResource: { cpuCoreCount: null, cpuCorePercent: null, memoryGBytes: 0.25, memoryPercent: 25 },
      minResource: { cpuCoreCount: 1, memoryGBytes: 1, diskGBytes: 1 },
      maxResource: { cpuCoreCount: 8, memoryGBytes: 8, diskGBytes: 250 },
    },
  },
  currentAutoscaling: {
    horizontalAutoscaling: { minContainerCount: 1, maxContainerCount: 1 },
    verticalAutoscaling: {
      cpuMode: "SHARED",
      startCpuCoreCount: 2,
      swapEnabled: true,
      minFreeResource: { cpuCoreCount: 0.1, cpuCorePercent: 0, memoryGBytes: 0.25, memoryPercent: 25 },
      minResource: { cpuCoreCount: 1, memoryGBytes: 1, diskGBytes: 1 },
      maxResource: { cpuCoreCount: 8, memoryGBytes: 8, diskGBytes: 250 },
    },
  },
};

test("declared scaling merges into the current configuration under the keys the server reads", () => {
  const plan = scalingPlan({ hostname: "app", verticalAutoscaling: { maxCpu: 4, maxRam: 4 } }, runtime);
  expect(plan?.changes).toEqual(["maxCpu 8 → 4", "maxRamGB 8 → 4"]);
  expect(JSON.stringify(plan?.body)).not.toContain("Nullable");
  expect(plan?.body.customAutoscaling).toEqual({
    verticalAutoscaling: {
      cpuMode: "SHARED",
      startCpuCoreCount: 2,
      swapEnabled: true,
      minFreeResource: { cpuCoreCount: null, cpuCorePercent: null, memoryGBytes: 0.25, memoryPercent: 25 },
      minResource: { cpuCoreCount: 1, memoryGBytes: 1, diskGBytes: 1 },
      maxResource: { cpuCoreCount: 4, memoryGBytes: 4, diskGBytes: 250 },
    },
    horizontalAutoscaling: { minContainerCount: 1, maxContainerCount: 1 },
  });
});

/** A managed database on a profile: no own vertical block, no container range. */
const database = {
  autoscalingProfileId: "oltp-hobby",
  autoscalingProfileOverrides: null,
  customAutoscaling: { horizontalAutoscaling: { minContainerCount: null, maxContainerCount: null }, verticalAutoscaling: null },
  currentAutoscaling: {
    horizontalAutoscaling: { minContainerCount: null, maxContainerCount: null },
    verticalAutoscaling: {
      cpuMode: "SHARED",
      startCpuCoreCount: 2,
      swapEnabled: true,
      minFreeResource: { cpuCoreCount: 0.1, cpuCorePercent: 15, memoryGBytes: 0.125, memoryPercent: 15 },
      minResource: { cpuCoreCount: 1, memoryGBytes: 0.25, diskGBytes: 1 },
      maxResource: { cpuCoreCount: 8, memoryGBytes: 48, diskGBytes: 250 },
    },
  },
};

test("declared container counts on a managed database are neither planned nor sent", () => {
  // Otherwise every run would plan `minContainers - → 1` again and fail its read-back.
  expect(scalingPlan({ hostname: "db", minContainers: 1, maxContainers: 1 }, database)).toBeNull();

  const plan = scalingPlan({ hostname: "db", minContainers: 1, maxContainers: 1, verticalAutoscaling: { maxRam: 16 } }, database);
  expect(plan?.changes).toEqual(["maxRamGB 48 → 16"]);
  expect(plan?.body.customAutoscaling.horizontalAutoscaling).toBeUndefined();
});

test("declared scaling that already holds plans nothing", () => {
  expect(scalingPlan({ hostname: "app", minContainers: 1, verticalAutoscaling: { maxCpu: 8 } }, runtime)).toBeNull();
  expect(scalingPlan({ hostname: "app" }, runtime)).toBeNull();
});

/* The whole command against a stand-in API that records every write: what is planned, what is
   sent, and that no declared value ever reaches the output. */
describe("declared secrets of an existing service", () => {
  const PROJECT_ID = "Pr0jectIdForApplyTest1";
  let server: ReturnType<typeof Bun.serve>;
  let dir: string;
  let existingKeys: string[];
  let createError: { code: string; message: string } | null;
  const writes: { path: string; body: unknown }[] = [];

  beforeAll(async () => {
    dir = await mkdtemp(join(tmpdir(), "zops-apply-"));
    server = Bun.serve({
      port: 0,
      async fetch(req) {
        const path = new URL(req.url).pathname.replace("/api/rest/public", "");
        if (req.method !== "GET") {
          writes.push({ path, body: await req.json() });
          return createError ? Response.json({ error: createError }, { status: 400 }) : Response.json({});
        }
        if (path === `/project/${PROJECT_ID}`) {
          return Response.json({ id: PROJECT_ID, name: "shop", status: "ACTIVE", clientId: "c1" });
        }
        if (path === `/project/${PROJECT_ID}/service-stack`) {
          return Response.json({ items: [{ id: "svcApp", name: "app", status: "ACTIVE" }] });
        }
        if (path === "/service-stack/svcApp/user-data") {
          return Response.json({ items: existingKeys.map((key) => ({ id: `ud-${key}`, key, serviceStackId: "svcApp" })) });
        }
        return Response.json({ error: { code: "notFound", message: `${req.method} ${path}` } }, { status: 404 });
      },
    });
  });

  afterAll(async () => {
    server.stop(true);
    await rm(dir, { recursive: true });
  });

  beforeEach(() => {
    writes.length = 0;
    existingKeys = [];
    createError = null;
  });

  /** `body` is the service's YAML below `type`, indented by four spaces. */
  async function apply(body: string, options: { header?: string; args?: string[] } = {}) {
    const file = join(dir, "import.yaml");
    await writeFile(file, `${options.header ?? ""}services:\n  - hostname: app\n    type: alpine/nodejs@22\n${body}`);
    const proc = Bun.spawn(
      [process.execPath, join(import.meta.dir, "..", "index.ts"), "apply", "-f", file, "-P", PROJECT_ID, "--json", ...(options.args ?? [])],
      {
        stdout: "pipe",
        stderr: "pipe",
        env: {
          ...process.env,
          ZEROPS_TOKEN: "fake-token",
          ZEROPS_PROFILE: "",
          ZEROPS_PROJECT: "",
          ZEROPS_SERVICE: "",
          XDG_CONFIG_HOME: "/nonexistent-zops-test-home",
          ZEROPS_API_URL: `http://localhost:${server.port}`,
        },
      },
    );
    const [stdout, stderr, exitCode] = await Promise.all([
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
      proc.exited,
    ]);
    return { stdout, output: stdout + stderr, exitCode };
  }

  const created = (key: string, content: string) => ({
    path: "/service-stack/svcApp/user-data",
    body: { key, content, sensitive: true },
  });

  const ALL_SOURCES = `    vault:
      VAULT_KEY:
        value: s3cret-vault
        sensitive: true
      PLAIN: s3cret-plain
      PLAIN_OBJECT:
        value: s3cret-plain-object
    dotEnvSecrets: |
      # a comment
      DOT_KEY=s3cret=dot

      DOT_EMPTY=
    dotEnvVariables: |
      DOT_PLAIN=s3cret-dot-plain
    envSecrets:
      OLD_KEY: s3cret-old
`;

  test("creates the missing keys of every source as sensitive, and no plain variable", async () => {
    const { output, exitCode } = await apply(ALL_SOURCES);
    expect(exitCode).toBe(0);
    expect(writes).toEqual([
      created("VAULT_KEY", "s3cret-vault"),
      created("OLD_KEY", "s3cret-old"),
      created("DOT_KEY", "s3cret=dot"),
      created("DOT_EMPTY", ""),
    ]);
    expect(output).not.toContain("s3cret");
  });

  test("--dry-run plans the same keys, sends nothing and prints no value", async () => {
    const { stdout, output } = await apply(ALL_SOURCES, { args: ["--dry-run"] });
    expect(JSON.parse(stdout).map((a: { kind: string; detail: string }) => `${a.kind} ${a.detail}`)).toEqual([
      "secret:create VAULT_KEY is declared but missing",
      "secret:create OLD_KEY is declared but missing",
      "secret:create DOT_KEY is declared but missing",
      "secret:create DOT_EMPTY is declared but missing",
    ]);
    expect(writes).toEqual([]);
    expect(output).not.toContain("s3cret");
  });

  test("leaves existing keys alone, whatever their declared value", async () => {
    existingKeys = ["VAULT_KEY", "OLD_KEY", "DOT_KEY", "DOT_EMPTY"];
    const { stdout } = await apply(ALL_SOURCES);
    expect(JSON.parse(stdout)).toEqual([]);
    existingKeys = ["GENERATED"];
    const generated = await apply("    envSecrets:\n      GENERATED: <@generateRandomString(<32>)>\n");
    expect(JSON.parse(generated.stdout)).toEqual([]);
    expect(writes).toEqual([]);
  });

  test.each(["#yamlPreprocessor=on\n", ""])("reports a preprocessor expression from every source (header %j)", async (header) => {
    const { stdout, output, exitCode } = await apply(
      `    vault:
      VAULT_KEY:
        value: <@generateRandomString(<32>)>
        sensitive: true
      LITERAL:
        value: s3cret
        sensitive: true
    dotEnvSecrets: |
      DOT_KEY=prefix-<@generateRandomString(<32>)>
    envSecrets:
      OLD_KEY: <@generateRandomString(<32>)>
`,
      { header },
    );
    expect(exitCode).toBe(0);
    expect(writes).toEqual([created("LITERAL", "s3cret")]);
    const reported = JSON.parse(stdout).filter((a: { status: string }) => a.status === "drift");
    expect(reported.map((a: { kind: string; detail: string }) => [a.kind, a.detail.split(" ")[0]])).toEqual([
      ["drift:secret", "VAULT_KEY"],
      ["drift:secret", "OLD_KEY"],
      ["drift:secret", "DOT_KEY"],
    ]);
    expect(reported[0].detail).toContain("expands only on import");
    expect(output).not.toContain("generateRandomString");
  });

  test("a failed creation reports the platform's code, not a message that quotes the value", async () => {
    createError = { code: "userDataContentInvalid", message: "content 's3cret' is not valid" };
    const { output, exitCode } = await apply("    envSecrets:\n      OLD_KEY: s3cret\n");
    expect(exitCode).toBe(8);
    expect(output).toContain("userDataContentInvalid");
    expect(output).not.toContain("s3cret");
  });

  // The comma ends the value, so the rest of the secret becomes a field or a key of its own.
  test.each([
    "    vault:\n      API_KEY: { value: s3cret,s3cret-tail, sensitive: true }\n",
    "    vault: { API_KEY: s3cret,s3cret_tail }\n",
    "    envSecrets: { API_KEY: s3cret,s3cret_tail }\n",
  ])("a secret split by a comma stops the command without printing any of it: %j", async (body) => {
    const { output, exitCode } = await apply(body);
    expect(exitCode).toBe(2);
    expect(output).toContain("service app: ");
    expect(output).not.toContain("s3cret");
    expect(writes).toEqual([]);
  });

  test("an unreadable dotEnvSecrets block is reported and does not stop the rest", async () => {
    const { stdout, output, exitCode } = await apply(
      `    dotEnvSecrets: |
      CERT="-----BEGIN
      s3cret=
      -----END"
    envSecrets:
      OLD_KEY: value
`,
    );
    expect(exitCode).toBe(0);
    expect(writes).toEqual([created("OLD_KEY", "value")]);
    expect(JSON.parse(stdout)).toContainEqual({
      service: "app",
      kind: "drift:secret",
      detail: "dotEnvSecrets not checked: line 1 is not a complete KEY=value pair",
      status: "drift",
    });
    expect(output).not.toContain("s3cret");
  });
});
