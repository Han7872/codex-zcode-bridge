import { createHash } from "node:crypto";
import { existsSync, lstatSync, readFileSync } from "node:fs";
import path from "node:path";
import type { ZCodeRuntimeConfig } from "../interfaces.js";
import type { OfficialProviderRuntimeCapability } from "./official-app-server-runtime.js";

type JsonRecord = Record<string, unknown>;

interface ProviderRule {
  providerId?: string;
  config?: { builtinModelIds?: unknown; access?: { type?: string; mode?: string; accountType?: string } };
}

type AccountPlanKind =
  | "start-plan"
  | "individual-coding-plan"
  | "team-coding-plan"
  | "off-peak"
  | "highspeed";

export const BIGMODEL_START_PLAN_PROVIDER_ID = "account:bigmodel-start-plan" as const;

interface AccountProviderPayload {
  revision: string;
  basedOnZCodeBuiltinRevision: string;
  providers: Record<string, { access: { type: string; entitled: boolean } }>;
  states: Record<string, { availability: "available" | "unavailable"; entitled: boolean; current?: boolean }>;
}

interface AccountProviderSourceEntry {
  readonly providerId: string;
  readonly legacyId: string;
  readonly planKind: AccountPlanKind | null;
  readonly accessType: string;
  readonly entitled: boolean;
  readonly availability: "available" | "unavailable";
  readonly current?: boolean;
  readonly apiKey: string;
}

interface AccountProviderSource {
  readonly officialDataRoot: string;
  readonly officialV2Dir: string;
  readonly settingFile: string;
  readonly builtinRevision: string;
  readonly entries: readonly AccountProviderSourceEntry[];
}

export interface VerifiedAccountProviderSelection {
  readonly providerId: typeof BIGMODEL_START_PLAN_PROVIDER_ID;
  readonly modelId: string;
}

export interface AccountProviderRuleFacts {
  readonly planKind: AccountPlanKind | null;
  readonly accountType: string | null;
}

export interface AccountProviderSelectionCapability {
  readonly capability: OfficialProviderRuntimeCapability;
  readonly failure: string | null;
}

/**
 * Build the account entitlement snapshot expected by hosted ZCode app-server.
 * ADR-066: `builtinModelIds` is deliberately omitted. Account model membership
 * comes from the official Built-in registry the AppServer already loaded;
 * copying the list from a second read of the same file only adds a way for
 * the overlay and the registry to disagree.
 */
export function buildAccountProviderPayload(
  config: ZCodeRuntimeConfig,
  verifiedSelection?: VerifiedAccountProviderSelection,
  homeDir?: string,
  taskProviderId?: string,
): AccountProviderPayload | null {
  const source = readAccountProviderSource(config, verifiedSelection, homeDir, taskProviderId);
  if (!source) return null;
  const providers: AccountProviderPayload["providers"] = {};
  const states: AccountProviderPayload["states"] = {};

  for (const entry of source.entries) {
    providers[entry.providerId] = {
      access: { type: entry.accessType, entitled: entry.entitled },
    };
    states[entry.providerId] = {
      availability: entry.availability,
      entitled: entry.entitled,
      ...(entry.current === undefined ? {} : { current: entry.current }),
    };
  }

  return {
    revision: accountProviderRevision(source.builtinRevision, providers, states),
    basedOnZCodeBuiltinRevision: source.builtinRevision,
    providers,
    states,
  };
}

/** Presence is a discovery hint only. Never read the Desktop secret store. */
export function hasNativeAccountState(personal: string): boolean {
  const dir = zcodeV2DataDir(personal);
  if (!dir) return false;
  try {
    return ["credentials.json", "credential-source"].every(name => {
      const stat = lstatSync(path.join(dir, name));
      return stat.isFile() && stat.size > 0;
    });
  } catch { return false; }
}

/** Only the active Desktop family and its selected individual plan may be probed. */
function nativeCodingPlan(config: ZCodeRuntimeConfig, homeDir: string, requested?: string) {
  if (!hasNativeAccountState(config.providerPersonalConfigFile)) return null;
  const settings = readJson(accountSettingFile(homeDir));
  const family = settings?.providerFamilyDomain;
  if (family !== "bigmodel" && family !== "zai") return null;
  const selection = asRecord(asRecord(settings?.providerFamilyConnectionSelections)[family]);
  if (selection.kind !== "individual-coding-plan") return null;
  const providerId = "account:" + family + "-individual-coding-plan";
  if (requested && requested !== providerId) return null;
  const rule = readProviderRules(readJson(config.providerBuiltinConfigFile))
    .find(item => isRecord(item) && item.providerId === providerId) as ProviderRule | undefined;
  const access = rule?.config?.access;
  const models = rule?.config?.builtinModelIds;
  if (access?.type !== "zhipu-account" || access.accountType !== family
    || access.mode !== selection.kind || !Array.isArray(models)) return null;
  const modelId = models.find(isNonEmptyString);
  return modelId ? { providerId, modelId, access, family } : null;
}

/** Probe through the shipped OAuth service. Only the verdict enters the overlay. */
export async function buildLiveAccountProviderPayload(
  config: ZCodeRuntimeConfig, homeDir: string, signal: AbortSignal,
  options: {
    taskProviderId?: string | undefined;
    verifiedSelection?: VerifiedAccountProviderSelection | undefined;
    workerModuleUrl?: string | URL | undefined;
    factoryLoader: typeof import("../adapters/official-host-adapter.js").loadOfficialHostProviderRuntimeAuthFactory;
  },
): Promise<AccountProviderPayload | null> {
  if (signal.aborted) throw new Error("Native account authorization cancelled.");
  const payload = buildAccountProviderPayload(config, options.verifiedSelection, homeDir, options.taskProviderId);
  if (!payload || options.verifiedSelection) return payload;
  const plan = nativeCodingPlan(config, homeDir, options.taskProviderId);
  if (!plan) return payload;
  const { providerId, family, modelId, access } = plan;
  const provider = payload.providers[providerId];
  const state = payload.states[providerId];
  const dataBaseDir = zcodeDataBaseDir(config.providerPersonalConfigFile);
  if (!provider || !state || !dataBaseDir) return payload;
  const entitled = await boundedAuthorization(signal, async (probe, expired) => {
    const factory = await options.factoryLoader(options.workerModuleUrl);
    if (expired()) return false;
    const service = factory({
      dataBaseDir,
      resolveCurrentAccountAccess: async candidate =>
        !expired() && candidate.type === access.type && candidate.accountType === family && candidate.mode === access.mode
          && nativeCodingPlan(config, homeDir, providerId)?.modelId === modelId
          ? { type: access.type, family, planKind: access.mode } : null,
    });
    if (expired()) return false;
    const result = await service.resolveProviderRuntimeRequest({
      providerId, accountAccess: access, modelSelection: { providerId, modelId }, reason: "usage",
    }, { signal: probe });
    return !expired() && result.headersApplied === true && isRecord(result.requestAuth)
      && isNonEmptyString(result.requestAuth.apiKey)
      && nativeCodingPlan(config, homeDir, providerId)?.modelId === modelId;
  });
  if (signal.aborted) throw new Error("Native account authorization cancelled.");
  provider.access.entitled = entitled;
  state.entitled = entitled;
  state.availability = entitled ? "available" : "unavailable";
  payload.revision = accountProviderRevision(payload.basedOnZCodeBuiltinRevision, payload.providers, payload.states);
  return payload;
}

// Race even uncooperative loaders and services. Only the caller can update
// the overlay. Promise.race also handles a late rejection after cancellation.
async function boundedAuthorization(
  caller: AbortSignal,
  authorize: (signal: AbortSignal, expired: () => boolean) => Promise<boolean>,
): Promise<boolean> {
  const controller = new AbortController();
  const timeoutMs = 15_000;
  const deadline = performance.now() + timeoutMs;
  const expired = () => controller.signal.aborted || performance.now() >= deadline;
  let stop!: () => void;
  const stopped = new Promise<false>(resolve => {
    stop = () => { resolve(false); controller.abort(); };
  });
  caller.addEventListener("abort", stop, { once: true });
  const timer = setTimeout(stop, timeoutMs);
  let entitled: boolean;
  try {
    entitled = await Promise.race([authorize(controller.signal, expired), stopped]);
  } catch {
    // Do not propagate service errors or caller-supplied secrets.
    throw new Error("Native account authorization failed.");
  } finally {
    clearTimeout(timer);
    caller.removeEventListener("abort", stop);
  }
  if (caller.aborted) throw new Error("Native account authorization cancelled.");
  if (expired()) throw new Error("Native account authorization timed out.");
  return entitled;
}

/** Official account settings live under the user's original .zcode directory. */
export function accountSettingFile(homeDir: string): string {
  return path.join(homeDir, ".zcode", "v2", "setting.json");
}

/** Resolve the plan kind from the same Built-in Provider registry used by snapshots. */
export function accountProviderPlanKind(
  providerId: string | undefined,
  config: ZCodeRuntimeConfig,
): AccountPlanKind | null {
  return accountProviderRuleFacts(providerId, config)?.planKind ?? null;
}

/** Resolve the provider's official access classification without inferring it
 * from its ID. A missing or malformed registry entry is not Start Plan. */
export function accountProviderRuleFacts(
  providerId: string | undefined,
  config: ZCodeRuntimeConfig,
): AccountProviderRuleFacts | null {
  if (!providerId?.startsWith("account:")) return null;
  const table = readJson(config.providerBuiltinConfigFile);
  const rule = readProviderRules(table).find((candidate) =>
    isRecord(candidate) && candidate.providerId === providerId,
  ) as ProviderRule | undefined;
  if (!rule) return null;
  const access = rule.config?.access;
  if (access?.type !== "zhipu-account") {
    return { planKind: null, accountType: null };
  }
  return {
    planKind: normalizePlanKind(access.mode),
    accountType: typeof access.accountType === "string" ? access.accountType : null,
  };
}

/**
 * Resolve plan-specific capability gates after the runtime has reported its
 * actual Provider/Model selection. The mapping uses the official builtin
 * registry and the configured account provider snapshot; aliases and missing
 * or malformed registry entries never grant a plan-specific capability.
 */
export function accountProviderSelectionCapability(
  providerId: string,
  _modelId: string,
  config: ZCodeRuntimeConfig,
): AccountProviderSelectionCapability {
  const canonicalProviderId = accountProviderId(providerId, config);
  const codingPlan = canonicalProviderId === "account:bigmodel-individual-coding-plan";
  const startPlan = canonicalProviderId === BIGMODEL_START_PLAN_PROVIDER_ID;
  if (!codingPlan && !startPlan) {
    return { capability: "installed_runtime", failure: null };
  }

  const ruleFacts = accountProviderRuleFacts(canonicalProviderId, config);
  const source = readAccountProviderSource(config, undefined, undefined, canonicalProviderId);
  const entry = source?.entries.find((candidate) => candidate.providerId === canonicalProviderId);
  const expectedPlanKind = codingPlan ? "individual-coding-plan" : "start-plan";
  if (
    ruleFacts?.planKind !== expectedPlanKind
    || ruleFacts.accountType !== "bigmodel"
    || !entry
  ) {
    return {
      capability: codingPlan ? "coding_plan_discount" : "start_plan_static",
      failure: `${canonicalProviderId} is not configured as the expected BigModel ${expectedPlanKind} provider`,
    };
  }
  return {
    capability: codingPlan ? "coding_plan_discount" : "start_plan_static",
    failure: null,
  };
}

/** Resolve a legacy config provider id to the provider id used in app-server. */
export function accountProviderId(providerId: string, config: ZCodeRuntimeConfig): string {
  // The runtime model catalog already uses this namespace for account-backed
  // providers. Keep it idempotent when callers supply the exact catalog ID.
  if (providerId.startsWith("account:")) return providerId;
  const rules = [config.providerBuiltinConfigFile, config.providerPersonalConfigFile]
    .flatMap((file) => readProviderRules(readJson(file)));
  for (const rawRule of rules) {
    if (!isRecord(rawRule)) continue;
    const rule = rawRule as ProviderRule;
    if (!providerId.startsWith("builtin:") && rule.providerId === `account:${providerId}`) return rule.providerId;
    if (
      !providerId.startsWith("builtin:") &&
      rule.providerId === providerId &&
      rule.config?.access?.type === "zhipu-account"
    ) {
      return `account:${providerId}`;
    }
    if (typeof rule.providerId === "string" && configProviderId(rule.providerId, rule) === providerId) {
      return rule.providerId;
    }
  }
  return providerId;
}

/** Prefer an exact catalog entry; namespace aliases require runtime evidence
 * for the same model. Never substitute a different provider by model name. */
export function catalogProviderId(
  providerId: string,
  modelId: string,
  catalog: readonly { providerId: string; modelId: string }[],
  config: ZCodeRuntimeConfig,
): string {
  const advertised = (candidate: string): boolean => catalog.some((model) => model.providerId === candidate && model.modelId === modelId);
  if (advertised(providerId)) return providerId;
  const configured = accountProviderId(providerId, config);
  if (advertised(configured)) return configured;
  if (!providerId.startsWith("account:") && !providerId.startsWith("builtin:") && advertised(`account:${providerId}`)) {
    return `account:${providerId}`;
  }
  return configured;
}

/** Test-only static credential reply; production Official Host auth must fail closed. */
export function testOnlyRuntimeAuthReply(
  providerId: string | undefined,
  config: ZCodeRuntimeConfig,
): JsonRecord {
  const unavailable = {
    headersApplied: false,
    errorMessage: "Start Plan requires a ZCode desktop captcha session; this headless app-server bridge cannot provide it.",
  };
  const source = readAccountProviderSource(config, undefined, undefined);
  const entry = source?.entries.find((candidate) => candidate.providerId === providerId);
  if (entry?.planKind !== "individual-coding-plan" || !entry.entitled || !entry.apiKey) return unavailable;
  return { headersApplied: true, requestAuth: { apiKey: entry.apiKey } };
}

/** ZCode reads its data root from the parent of `.zcode`; the resolver already selected this exact tree. */
export function zcodeDataBaseDir(personalProviderConfigFile: string): string | null {
  const dataDir = zcodeV2DataDir(personalProviderConfigFile);
  return dataDir ? path.dirname(path.dirname(dataDir)) : null;
}

function zcodeV2DataDir(personalProviderConfigFile: string): string | null {
  const absolute = path.resolve(personalProviderConfigFile);
  if (path.basename(absolute).toLowerCase() !== "provider_config.json") return null;
  const v2Dir = path.dirname(absolute);
  if (path.basename(v2Dir).toLowerCase() !== "v2") return null;
  const zcodeDir = path.dirname(v2Dir);
  if (path.basename(zcodeDir).toLowerCase() !== ".zcode") return null;
  return v2Dir;
}

function readAccountProviderSource(
  config: ZCodeRuntimeConfig,
  verifiedSelection?: VerifiedAccountProviderSelection,
  homeDir?: string,
  taskProviderId?: string,
): AccountProviderSource | null {
  const table = readJson(config.providerBuiltinConfigFile);
  const providerRules = readProviderRules(table)
    .filter(isRecord)
    .map((rule) => rule as ProviderRule)
    .filter((rule) => rule.config?.access?.type === "zhipu-account" && typeof rule.providerId === "string")
    .sort((left, right) => left.providerId!.localeCompare(right.providerId!));
  if (!providerRules.length) return null;

  // Account credentials and Coding Plan cache must be read from the same data
  // root as the personal provider config. In isolated Workers HOME may point at
  // a temporary directory while these official files are explicitly inherited.
  const officialV2Dir = zcodeV2DataDir(config.providerPersonalConfigFile);
  if (!officialV2Dir) return null;
  const officialDataRoot = path.dirname(officialV2Dir);
  const credentials = readJson(path.join(officialV2Dir, "config.json"));
  const credentialProviders = asRecord(credentials?.provider);
  const cache = readJson(path.join(officialV2Dir, "coding-plan-cache.json"));
  const cacheItems = asRecord(asRecord(cache?.entryStatus).items);
  const settingFile = homeDir ? accountSettingFile(homeDir) : path.join(officialV2Dir, "setting.json");
  const settings = readJson(settingFile);
  const selectedKeys = asRecord(settings?.modelProviderFamilySelectedKeys);
  const rawConnectionSelections = settings?.providerFamilyConnectionSelections;
  const connectionSelectionsPresent = settings !== null
    && Object.prototype.hasOwnProperty.call(settings, "providerFamilyConnectionSelections");
  const connectionSelections = asRecord(rawConnectionSelections);
  const connectionSelectionsInvalid = connectionSelectionsPresent && !isRecord(rawConnectionSelections);
  const taskAccountProviderId = taskProviderId && providerRules.some((rule) => rule.providerId === taskProviderId)
    ? taskProviderId
    : null;

  // Native individual plans start closed, including unselected families.
  // Only the live verdict may elevate them. Legacy installs retain their cache.
  const nativeAccount = hasNativeAccountState(config.providerPersonalConfigFile);
  const entries = providerRules.map((rule): AccountProviderSourceEntry => {
    const providerId = rule.providerId!;
    const legacyId = configProviderId(providerId, rule);
    const planKind = normalizePlanKind(rule.config?.access?.mode);
    const cacheStatus = asRecord(cacheItems[legacyId]).status;
    const legacyConfig = asRecord(credentialProviders[legacyId]);
    const options = asRecord(legacyConfig.options);
    const apiKey = typeof options.apiKey === "string" ? options.apiKey.trim() : "";
    const selectedEntitled = verifiedSelection?.providerId === providerId;
    // Start Plan's live Billing verdict is task/model scoped. A legacy cache
    // entry or old apiKey must never make this provider executable or visible
    // as entitled; only the exact verified selection can do so.
    const entitled = planKind === "start-plan"
      ? selectedEntitled
      : !(nativeAccount && planKind === "individual-coding-plan")
        && (cacheStatus === "available" || (legacyConfig.enabled === true && apiKey.length > 0));
    const desktopCurrent = isCurrentProvider(
      rule,
      legacyId,
      selectedKeys,
      connectionSelectionsInvalid,
      connectionSelections,
    );
    // AppServer 0.17.1 accepts optional `current` at the schema boundary, but
    // its model catalog is empty when any task-scoped account provider omits
    // it. Publish an explicit boolean for every account entry and keep only the
    // task-selected provider current.
    const current = taskAccountProviderId
      ? providerId === taskAccountProviderId
      : desktopCurrent;
    return {
      providerId,
      legacyId,
      planKind,
      accessType: rule.config?.access?.type ?? "zhipu-account",
      entitled,
      availability: entitled ? "available" : "unavailable",
      current,
      apiKey,
    };
  });

  const builtinRevision = zcodeBuiltinRevision(table, config.providerBuiltinConfigFile);
  return { officialDataRoot, officialV2Dir, settingFile, builtinRevision, entries };
}

function zcodeBuiltinRevision(table: JsonRecord | null, sourceFile: string): string {
  const revision = typeof table?.revision === "number" ? table.revision : 0;
  const sourceDigest = createHash("sha256").update(path.resolve(sourceFile)).digest("hex");
  return `zcode-builtin:${revision}:${sourceDigest}`;
}

/**
 * Registry identity the AppServer computes for `config.providerBuiltinConfigFile`
 * right now: `<revision>:<sha256(path)>`. Used to prove that the file an
 * Overlay was built from is still the file the started AppServer loaded.
 * Null when the file can no longer be read.
 */
export function currentBuiltinRegistryRevision(
  config: Pick<ZCodeRuntimeConfig, "providerBuiltinConfigFile">,
): string | null {
  const table = readJson(config.providerBuiltinConfigFile);
  return table ? zcodeBuiltinRevision(table, config.providerBuiltinConfigFile) : null;
}

function accountProviderRevision(
  builtinRevision: string,
  providers: AccountProviderPayload["providers"],
  states: AccountProviderPayload["states"],
): string {
  return `account:${JSON.stringify([builtinRevision, providers, states])}`;
}

function isCurrentProvider(
  rule: ProviderRule,
  legacyId: string,
  selectedKeys: JsonRecord,
  connectionSelectionsInvalid: boolean,
  connectionSelections: JsonRecord,
): boolean | undefined {
  const access = rule.config?.access;
  if (!access?.accountType) return false;
  // The modern connection selection union does not define these transient
  // card/off-peak modes. Omitting current keeps the resolver's
  // `current !== false` contract without inventing a paid connection.
  if (access.mode === "off-peak" || access.mode === "highspeed") return undefined;

  if (connectionSelectionsInvalid) return false;
  if (Object.prototype.hasOwnProperty.call(connectionSelections, access.accountType)) {
    const connection = asRecord(connectionSelections[access.accountType]);
    if (!isConnectionSelectionKind(connection.kind)) return false;
    if (
      connection.kind === "team-coding-plan"
      && (!isNonEmptyString(connection.productId)
        || !isNonEmptyString(connection.organizationId)
        || !isNonEmptyString(connection.projectId))
    ) {
      return false;
    }
    return connection.kind === access.mode;
  }

  // Legacy keys are migration compatibility only. Consult them after the
  // modern family selection is absent; a malformed modern value fails closed.
  const selected = selectedKeys[access.accountType];
  return typeof selected === "string"
    && (selected === legacyId || selected.endsWith(`:${legacyId}`));
}

function isConnectionSelectionKind(value: unknown): value is Exclude<AccountPlanKind, "off-peak" | "highspeed"> {
  return value === "start-plan"
    || value === "individual-coding-plan"
    || value === "team-coding-plan";
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0;
}

function normalizePlanKind(value: unknown): AccountPlanKind | null {
  return value === "start-plan"
    || value === "individual-coding-plan"
    || value === "team-coding-plan"
    || value === "off-peak"
    || value === "highspeed"
    ? value
    : null;
}

function configProviderId(providerId: string, rule: ProviderRule): string {
  const access = rule.config?.access;
  if (!providerId.startsWith("account:") || !access?.accountType || !access.mode) return providerId;
  const plan = access.mode === "individual-coding-plan" ? "coding-plan" : access.mode;
  return `builtin:${access.accountType}-${plan}`;
}

function readProviderRules(table: JsonRecord | null): unknown[] {
  const providerConfigRules = asRecord(asRecord(table?.config).providerConfigRules);
  return Array.isArray(providerConfigRules.providerRules) ? providerConfigRules.providerRules : [];
}

function readJson(filePath: string): JsonRecord | null {
  try {
    if (!existsSync(filePath)) return null;
    const value: unknown = JSON.parse(readFileSync(filePath, "utf8"));
    return isRecord(value) ? value : null;
  } catch {
    return null;
  }
}

function asRecord(value: unknown): JsonRecord {
  return isRecord(value) ? value : {};
}

function isRecord(value: unknown): value is JsonRecord {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
