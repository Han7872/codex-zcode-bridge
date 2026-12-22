// RuntimeResolver unit tests: override precedence, discovery, provider-pair
// validation (paired requirement, stub rejection), data-root resolution, and
// paths containing spaces or non-ASCII characters. All filesystem state is
// created under a disposable temp directory; nothing machine-specific.
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { buildLiveAccountProviderPayload } from "../src/runtime/account-provider.js";
import { BridgeError } from "../src/runtime/errors.js";
import { findPackageRoot, loadPersistedRuntimeEnvironment, NodeRuntimeResolver } from "../src/runtime/resolver.js";

const REAL_PERSONAL = JSON.stringify({
  schemaVersion: 1,
  config: {
    providerConfigRules: { providerRules: { "p-1": {} } },
    modelConfigRules: { providerModelRules: {}, manualProviderModelRules: {} },
  },
});
const STUB_PERSONAL = JSON.stringify({
  schemaVersion: 1,
  config: {
    providerConfigRules: { providerRules: {} },
    modelConfigRules: { providerModelRules: {}, manualProviderModelRules: {} },
  },
});
const BUILTIN = JSON.stringify({ schemaVersion: 1, revision: 7, config: {} });

function makeFixture(): { root: string; cleanup: () => void } {
  const root = mkdtempSync(path.join(tmpdir(), "zcode-bridge-resolver-"));
  return { root, cleanup: () => rmSync(root, { recursive: true, force: true }) };
}

function makeInstall(root: string, name = "ZCode"): string {
  const install = path.join(root, name);
  mkdirSync(path.join(install, "resources", "glm"), { recursive: true });
  writeFileSync(path.join(install, "resources", "glm", "zcode.cjs"), "// fake cli");
  mkdirSync(path.join(install, "resources", "config", "provider"), { recursive: true });
  writeFileSync(path.join(install, "resources", "config", "provider", "zcode-builtin.json"), BUILTIN);
  return install;
}

test("explicit Bridge overrides and a valid inherited pair win", async () => {
  const { root, cleanup } = makeFixture();
  try {
    const install = makeInstall(root);
    const personal = path.join(root, "personal.json");
    writeFileSync(personal, REAL_PERSONAL);
    const resolver = new NodeRuntimeResolver({
      env: {
        ZCODE_BRIDGE_NODE: path.join(root, "node.exe"),
        ZCODE_BRIDGE_ZCODE_CJS: path.join(install, "resources", "glm", "zcode.cjs"),
        ZCODE_BUILTIN_PROVIDER_CONFIG_FILE: path.join(install, "resources", "config", "provider", "zcode-builtin.json"),
        ZCODE_PERSONAL_PROVIDER_CONFIG_FILE: personal,
        ZCODE_BRIDGE_DATA_DIR: path.join(root, "data"),
        ZCODE_WINDOWS_APP_INSTALL_DIR: path.join(root, "should-not-be-needed"),
      },
      packageRoot: root,
      homeDir: path.join(root, "home"),
    });
    writeFileSync(path.join(root, "node.exe"), "");
    const config = await resolver.resolve();
    assert.equal(config.nodeExecutable, path.join(root, "node.exe"));
    assert.equal(config.zcodeEntrypoint, path.join(install, "resources", "glm", "zcode.cjs"));
    assert.equal(config.providerBuiltinConfigFile, path.join(install, "resources", "config", "provider", "zcode-builtin.json"));
    assert.equal(config.providerPersonalConfigFile, personal);
    assert.equal(config.dataRoot, path.join(root, "data"));
  } finally {
    cleanup();
  }
});

test("persisted runtime settings override inherited environment values", () => {
  const { root, cleanup } = makeFixture();
  try {
    const dataRoot = path.join(root, "bridge-data");
    mkdirSync(dataRoot, { recursive: true });
    writeFileSync(path.join(dataRoot, "runtime-config.json"), JSON.stringify({
      ZCODE_BRIDGE_NODE: "C:\\discovered\\node.exe",
      ZCODE_BRIDGE_ZCODE_CJS: "C:\\ZCode\\resources\\glm\\zcode.cjs",
      ZCODE_HOME: "D:\\ZCodeData\\.zcode",
      ZCODE_BRIDGE_MODE: "build",
      PRIVATE_TOKEN: "must-not-be-loaded",
    }));
    const env = loadPersistedRuntimeEnvironment({
      ZCODE_BRIDGE_DATA_DIR: dataRoot,
      ZCODE_BRIDGE_NODE: "E:\\explicit\\node.exe",
    }, path.join(root, "home"));
    assert.equal(env.ZCODE_BRIDGE_NODE, "C:\\discovered\\node.exe");
    assert.equal(env.ZCODE_BRIDGE_ZCODE_CJS, "C:\\ZCode\\resources\\glm\\zcode.cjs");
    assert.equal(env.ZCODE_HOME, "D:\\ZCodeData\\.zcode");
    assert.equal(env.ZCODE_BRIDGE_MODE, "build");
    assert.equal(env.PRIVATE_TOKEN, undefined);
  } finally {
    cleanup();
  }
});

test("discovery via ZCODE_WINDOWS_APP_INSTALL_DIR and data-dir personal config", async () => {
  const { root, cleanup } = makeFixture();
  try {
    const install = makeInstall(root, "App With Spaces 中文");
    const dataBase = path.join(root, "data base");
    mkdirSync(path.join(dataBase, ".zcode", "v2"), { recursive: true });
    writeFileSync(path.join(dataBase, ".zcode", "v2", "provider_config.json"), REAL_PERSONAL);
    const resolver = new NodeRuntimeResolver({
      env: { ZCODE_WINDOWS_APP_INSTALL_DIR: install, ZCODE_DATA_BASE_DIR: dataBase },
      homeDir: path.join(root, "home-not-used"),
      packageRoot: root,
    });
    const config = await resolver.resolve();
    assert.equal(config.nodeExecutable, "node");
    assert.equal(config.zcodeEntrypoint, path.join(install, "resources", "glm", "zcode.cjs"));
    assert.equal(config.providerBuiltinConfigFile, path.join(install, "resources", "config", "provider", "zcode-builtin.json"));
    assert.equal(config.providerPersonalConfigFile, path.join(dataBase, ".zcode", "v2", "provider_config.json"));
    assert.equal(config.dataRoot, root);
  } finally {
    cleanup();
  }
});

test("discovery falls back to LOCALAPPDATA\\Programs\\ZCode", async () => {
  const { root, cleanup } = makeFixture();
  try {
    const install = makeInstall(path.join(root, "Programs"));
    mkdirSync(path.join(root, ".zcode", "v2"), { recursive: true });
    writeFileSync(path.join(root, ".zcode", "v2", "provider_config.json"), REAL_PERSONAL);
    const resolver = new NodeRuntimeResolver({
      env: { LOCALAPPDATA: root },
      homeDir: root,
      packageRoot: root,
    });
    const config = await resolver.resolve();
    assert.equal(config.zcodeEntrypoint, path.join(install, "resources", "glm", "zcode.cjs"));
    assert.equal(config.providerBuiltinConfigFile, path.join(install, "resources", "config", "provider", "zcode-builtin.json"));
    assert.equal(config.providerPersonalConfigFile, path.join(root, ".zcode", "v2", "provider_config.json"));
  } finally {
    cleanup();
  }
});

test("missing runtime raises runtime_not_found with searched locations", async () => {
  const { root, cleanup } = makeFixture();
  try {
    const resolver = new NodeRuntimeResolver({
      env: { LOCALAPPDATA: path.join(root, "absent") },
      homeDir: root,
      packageRoot: root,
    });
    await assert.rejects(resolver.resolve(), (error: unknown) => {
      assert.ok(error instanceof BridgeError);
      assert.equal(error.code, "runtime_not_found");
      assert.match(error.message, /zcode\.cjs.* was not found/);
      assert.match(error.message, /searched: /u);
      return true;
    });
  } finally {
    cleanup();
  }
});

test("ZCODE_BRIDGE_ZCODE_CJS pointing at a missing file raises runtime_not_found", async () => {
  const { root, cleanup } = makeFixture();
  try {
    const install = makeInstall(root);
    const resolver = new NodeRuntimeResolver({
      env: {
        ZCODE_BRIDGE_ZCODE_CJS: path.join(install, "resources", "glm", "missing.cjs"),
        ZCODE_PERSONAL_PROVIDER_CONFIG_FILE: path.join(root, "none.json"),
      },
      homeDir: root,
      packageRoot: root,
    });
    await assert.rejects(resolver.resolve(), (error: unknown) => {
      assert.ok(error instanceof BridgeError);
      assert.equal(error.code, "runtime_not_found");
      return true;
    });
  } finally {
    cleanup();
  }
});

test("no personal config anywhere raises provider_config_missing with candidates", async () => {
  const { root, cleanup } = makeFixture();
  try {
    const install = makeInstall(root);
    const resolver = new NodeRuntimeResolver({
      env: { ZCODE_WINDOWS_APP_INSTALL_DIR: install, ZCODE_DATA_BASE_DIR: path.join(root, "nodata") },
      homeDir: path.join(root, "nohome"),
      packageRoot: root,
    });
    await assert.rejects(resolver.resolve(), (error: unknown) => {
      assert.ok(error instanceof BridgeError);
      assert.equal(error.code, "provider_config_missing");
      assert.match(error.message, /provider_config\.json/);
      return true;
    });
  } finally {
    cleanup();
  }
});

test("a stub personal config raises provider_config_invalid (never silently selected)", async () => {
  const { root, cleanup } = makeFixture();
  try {
    const install = makeInstall(root);
    const stub = path.join(root, "stub.json");
    writeFileSync(stub, STUB_PERSONAL);
    const resolver = new NodeRuntimeResolver({
      env: {
        ZCODE_BRIDGE_ZCODE_CJS: path.join(install, "resources", "glm", "zcode.cjs"),
        ZCODE_BUILTIN_PROVIDER_CONFIG_FILE: path.join(install, "resources", "config", "provider", "zcode-builtin.json"),
        ZCODE_PERSONAL_PROVIDER_CONFIG_FILE: stub,
      },
      homeDir: root,
      packageRoot: root,
    });
    await assert.rejects(resolver.resolve(), (error: unknown) => {
      assert.ok(error instanceof BridgeError);
      assert.equal(error.code, "provider_config_invalid");
      assert.match(error.message, /stub/);
      return true;
    });
  } finally {
    cleanup();
  }
});

test("malformed personal config raises provider_config_invalid", async () => {
  const { root, cleanup } = makeFixture();
  try {
    const install = makeInstall(root);
    const broken = path.join(root, "broken.json");
    writeFileSync(broken, "{not json");
    const resolver = new NodeRuntimeResolver({
      env: {
        ZCODE_BRIDGE_ZCODE_CJS: path.join(install, "resources", "glm", "zcode.cjs"),
        ZCODE_BUILTIN_PROVIDER_CONFIG_FILE: path.join(install, "resources", "config", "provider", "zcode-builtin.json"),
        ZCODE_PERSONAL_PROVIDER_CONFIG_FILE: broken,
      },
      homeDir: root,
      packageRoot: root,
    });
    await assert.rejects(
      resolver.resolve(),
      (error: unknown) => error instanceof BridgeError && error.code === "provider_config_invalid",
    );
  } finally {
    cleanup();
  }
});

test("invalid inherited builtin raises provider_config_invalid instead of falling back", async () => {
  const { root, cleanup } = makeFixture();
  try {
    const install = makeInstall(root);
    const badBuiltin = path.join(root, "bad-builtin.json");
    writeFileSync(badBuiltin, JSON.stringify({ schemaVersion: 1 }));
    const personal = path.join(root, "personal.json");
    writeFileSync(personal, REAL_PERSONAL);
    const resolver = new NodeRuntimeResolver({
      env: {
        ZCODE_BUILTIN_PROVIDER_CONFIG_FILE: badBuiltin,
        ZCODE_PERSONAL_PROVIDER_CONFIG_FILE: personal,
        ZCODE_WINDOWS_APP_INSTALL_DIR: install,
      },
      homeDir: root,
      packageRoot: root,
    });
    await assert.rejects(
      resolver.resolve(),
      (error: unknown) => error instanceof BridgeError && error.code === "provider_config_invalid",
    );
  } finally {
    cleanup();
  }
});

test("personal discovery prefers a valid config over an existing stub in an earlier candidate", async () => {
  const { root, cleanup } = makeFixture();
  try {
    const install = makeInstall(root);
    const dataBase = path.join(root, "data");
    mkdirSync(path.join(dataBase, ".zcode", "v2"), { recursive: true });
    writeFileSync(path.join(dataBase, ".zcode", "v2", "provider_config.json"), STUB_PERSONAL);
    const home = path.join(root, "home");
    mkdirSync(path.join(home, ".zcode", "v2"), { recursive: true });
    writeFileSync(path.join(home, ".zcode", "v2", "provider_config.json"), REAL_PERSONAL);
    const resolver = new NodeRuntimeResolver({
      env: { ZCODE_WINDOWS_APP_INSTALL_DIR: install, ZCODE_DATA_BASE_DIR: dataBase },
      homeDir: home,
      packageRoot: root,
    });
    const config = await resolver.resolve();
    assert.equal(config.providerPersonalConfigFile, path.join(home, ".zcode", "v2", "provider_config.json"));
  } finally {
    cleanup();
  }
});

test("ZCODE_BRIDGE_DATA_DIR must be absolute when set", async () => {
  const { root, cleanup } = makeFixture();
  try {
    const install = makeInstall(root);
    const builtin = path.join(install, "resources", "config", "provider", "zcode-builtin.json");
    const personal = path.join(root, "personal.json");
    writeFileSync(personal, REAL_PERSONAL);
    const resolver = new NodeRuntimeResolver({
      env: {
        ZCODE_BRIDGE_ZCODE_CJS: path.join(install, "resources", "glm", "zcode.cjs"),
        ZCODE_BUILTIN_PROVIDER_CONFIG_FILE: builtin,
        ZCODE_PERSONAL_PROVIDER_CONFIG_FILE: personal,
        ZCODE_BRIDGE_DATA_DIR: "relative/path",
      },
      homeDir: root,
      packageRoot: root,
    });
    await assert.rejects(resolver.resolve(), /ZCODE_BRIDGE_DATA_DIR must be an absolute path/);
  } finally {
    cleanup();
  }
});

test("findPackageRoot recognizes an installed plugin without package.json", () => {
  const { root, cleanup } = makeFixture();
  try {
    const pluginRoot = path.join(root, "plugins", "codex-zcode-bridge");
    const moduleRoot = path.join(pluginRoot, "dist", "src", "runtime");
    mkdirSync(moduleRoot, { recursive: true });
    mkdirSync(path.join(pluginRoot, "worker"), { recursive: true });
    writeFileSync(path.join(pluginRoot, "plugin.json"), JSON.stringify({ name: "codex-zcode-bridge" }));
    assert.equal(findPackageRoot(moduleRoot), pluginRoot);
  } finally {
    cleanup();
  }
});

test("native login requires both markers and a live OAuth verdict for the selected Coding Plan", async () => {
  const { root, cleanup } = makeFixture();
  try {
    const install = makeInstall(root);
    const dir = path.join(root, ".zcode", "v2");
    mkdirSync(dir, { recursive: true });
    const personal = path.join(dir, "provider_config.json");
    writeFileSync(personal, STUB_PERSONAL);
    const providerId = "account:bigmodel-individual-coding-plan";
    const access = { type: "zhipu-account", accountType: "bigmodel", mode: "individual-coding-plan" };
    const rule = { providerId, config: { access, builtinModelIds: ["fixture"] } };
    writeFileSync(path.join(install, "resources/config/provider/zcode-builtin.json"),
      JSON.stringify({ revision: 5, config: { providerConfigRules: { providerRules: [rule] } } }));
    writeFileSync(path.join(dir, "setting.json"), JSON.stringify({
      providerFamilyDomain: "bigmodel", providerFamilyConnectionSelections: { bigmodel: { kind: access.mode } },
    }));
    const resolver = new NodeRuntimeResolver({ env: { ZCODE_WINDOWS_APP_INSTALL_DIR: install }, homeDir: root, packageRoot: root });
    writeFileSync(path.join(dir, "credentials.json"), "{}");
    await assert.rejects(resolver.resolve(), /no provider rules/);
    writeFileSync(path.join(dir, "credential-source"), "fixture");
    const config = await resolver.resolve();
    const signal = new AbortController().signal;
    for (const ok of [false, true]) {
      const result = await buildLiveAccountProviderPayload(config, root, signal, {
        taskProviderId: providerId,
        factoryLoader: async () => ({ resolveCurrentAccountAccess }) => ({
          async resolveProviderRuntimeRequest(request) {
            assert.equal(request.providerId, providerId);
            assert.ok(await resolveCurrentAccountAccess(access));
            assert.equal(await resolveCurrentAccountAccess({ ...access, mode: "start-plan" }), null);
            return { headersApplied: ok, requestAuth: { apiKey: "fixture-only" } };
          },
        }),
      });
      assert.equal(result?.states[providerId]?.entitled, ok);
      assert.equal(result?.providers[providerId]?.access.entitled, ok);
      assert.equal(JSON.stringify(result).includes("fixture-only"), false);
    }
    writeFileSync(personal, JSON.stringify({ config: {} }));
    await assert.rejects(resolver.resolve(), /no provider rules/);
  } finally { cleanup(); }
});

function nativeFixture() {
  const { root, cleanup } = makeFixture();
  const install = makeInstall(root);
  const dir = path.join(root, ".zcode", "v2");
  mkdirSync(dir, { recursive: true });
  const put = (name: string, value: unknown) => writeFileSync(path.join(dir, name), JSON.stringify(value));
  const providerId = "account:bigmodel-individual-coding-plan";
  const rule = (mode: string) => ({
    providerId: "account:bigmodel-" + mode,
    config: { builtinModelIds: ["fixture"], access: { type: "zhipu-account", accountType: "bigmodel", mode } },
  });
  writeFileSync(path.join(install, "resources/config/provider/zcode-builtin.json"), JSON.stringify({
    revision: 5, config: { providerConfigRules: { providerRules: [
      rule("individual-coding-plan"), rule("team-coding-plan"), rule("start-plan"),
    ] } },
  }));
  put("provider_config.json", JSON.parse(STUB_PERSONAL));
  put("credentials.json", {});
  put("credential-source", "fixture");
  put("setting.json", {
    providerFamilyDomain: "bigmodel", providerFamilyConnectionSelections: { bigmodel: { kind: "individual-coding-plan" } },
  });
  const resolver = new NodeRuntimeResolver({ env: { ZCODE_WINDOWS_APP_INSTALL_DIR: install }, homeDir: root, packageRoot: root });
  return { root, dir, cleanup, providerId, resolver, put };
}

test("native personal access never falls back to stale cache or keys; team and legacy paths survive", async t => {
  const { root, dir, cleanup, providerId, resolver, put } = nativeFixture();
  t.after(cleanup);
  const config = await resolver.resolve();
  put("coding-plan-cache.json", { entryStatus: { items: {
    "builtin:bigmodel-coding-plan": { status: "available" },
    "builtin:bigmodel-team-coding-plan": { status: "available" },
  } } });
  put("config.json", { provider: { "builtin:bigmodel-coding-plan": { enabled: true, options: { apiKey: "fixture-only" } } } });
  const probe = (taskProviderId?: string) => buildLiveAccountProviderPayload(config, root, new AbortController().signal, {
    taskProviderId, factoryLoader: async () => { throw new Error("unexpected personal probe"); },
  });
  const start = await probe("account:bigmodel-start-plan");
  assert.equal(start?.states[providerId]?.entitled, false);
  for (const setting of [{}, { providerFamilyDomain: "bigmodel", providerFamilyConnectionSelections: null }]) {
    put("setting.json", setting);
    for (const id of [undefined, providerId]) {
      const result = await probe(id);
      assert.equal(result?.states[providerId]?.availability, "unavailable");
      assert.equal(result?.providers[providerId]?.access.entitled, false);
      assert.equal(result?.states["account:bigmodel-team-coding-plan"]?.entitled, true);
      assert.doesNotMatch(JSON.stringify(result), /fixture-only/u);
    }
  }
  rmSync(path.join(dir, "credential-source"));
  put("provider_config.json", JSON.parse(REAL_PERSONAL));
  assert.equal((await probe(providerId))?.states[providerId]?.entitled, true);
});

test("native OAuth aborts before loading and redacts loader and service errors", async t => {
  const { root, cleanup, resolver } = nativeFixture();
  t.after(cleanup);
  const config = await resolver.resolve();
  let loads = 0;
  const failed = (signal: AbortSignal, stage: string) => buildLiveAccountProviderPayload(config, root, signal, {
    factoryLoader: async () => {
      loads++;
      if (stage === "load") throw new Error("sensitive-fixture");
      return () => {
        if (stage === "create") throw new Error("sensitive-fixture");
        return { resolveProviderRuntimeRequest: async () => { throw new Error("sensitive-fixture"); } };
      };
    },
  });
  await assert.rejects(failed(AbortSignal.abort("sensitive-fixture"), "load"), /cancelled/u);
  assert.equal(loads, 0);
  for (const stage of ["load", "create", "request"]) {
    await assert.rejects(failed(new AbortController().signal, stage), { message: "Native account authorization failed." });
  }
});

for (const stage of ["loader", "request", "cancel"]) {
  test("native OAuth bounds uncooperative " + stage + " and consumes late settlement", async t => {
    const { root, cleanup, resolver } = nativeFixture();
    t.after(cleanup);
    const config = await resolver.resolve();
    t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: 1_800_000_000_000 });
    const caller = new AbortController();
    let finish!: () => void;
    let started!: () => void;
    const ready = new Promise<void>(resolve => { started = resolve; });
    const pending = new Promise<void>(resolve => { finish = resolve; });
    let child: AbortSignal | undefined;
    const result = buildLiveAccountProviderPayload(config, root, caller.signal, {
      factoryLoader: async () => {
        if (stage === "loader") { started(); await pending; }
        return () => ({
          async resolveProviderRuntimeRequest(_req, options) {
            child = options?.signal;
            started();
            await pending;
            if (stage === "cancel") throw new Error("late-sensitive-error");
            return { headersApplied: true, requestAuth: { apiKey: "late-sensitive-key" } };
          },
        });
      },
    });
    await ready;
    const rejected = assert.rejects(result, stage === "cancel" ? /cancelled/u : /timed out/u);
    if (stage === "cancel") caller.abort("private-reason");
    else t.mock.timers.tick(15_000);
    try {
      await Promise.race([rejected, new Promise<never>((_, reject) =>
        setImmediate(() => reject(new Error("OAuth did not settle at the deadline"))))]);
    } finally { finish(); }
    await new Promise<void>(resolve => setImmediate(resolve));
    if (stage === "loader") assert.equal(child, undefined);
    else assert.equal(child?.aborted, true);
  });
}
