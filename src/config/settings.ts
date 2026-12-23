import { stat, readFile } from "node:fs/promises";
import { isAbsolute, join } from "node:path";
import { MODEL_SUGGESTIONS, API_KEY_ENV } from "../ai/registry.js";
import { DEFAULT_OLLAMA_HOST } from "../ai/ollama.js";
import { PROVIDER_IDS, type ProviderId } from "../ai/types.js";
import { accounts, type SecretStore } from "../credentials/store.js";
import { DEFAULT_MAX_DIFF_BYTES } from "../generate/generate.js";
import { normalizeSiteUrl } from "../jira/url.js";
import { CheckinError } from "../util/errors.js";
import { JIRA_AUTH_TYPES, MAX_INSTRUCTIONS_CHARS, type JiraAuthType, type StoredConfig } from "./config.js";

type Env = Record<string, string | undefined>;

export const DEFAULT_TIMEOUT_MS = 60_000;
/** One try plus two retries for transient failures. */
export const DEFAULT_MAX_ATTEMPTS = 3;

export interface Limits {
  maxDiffBytes: number;
  timeoutMs: number;
  maxAttempts: number;
}

function envPositiveInt(env: Env, name: string): number | undefined {
  const raw = env[name];
  if (raw === undefined || raw === "") return undefined;
  const n = Number(raw);
  if (!Number.isInteger(n) || n <= 0) throw new CheckinError(`${name} must be a positive integer (got "${raw}").`);
  return n;
}

/** Path inside a repository. When this file exists, it overrides `instructions` in config.json. */
export const REPO_INSTRUCTIONS_PATH = join(".checkin", "instructions");

export interface ResolvedInstructions {
  /** Trimmed text appended to the built-in system prompt. */
  text: string;
  /** Where the text came from, for doctor output and the run log. Never includes the text itself. */
  source: string;
}

export interface InstructionsContext {
  /** Resolves a relative CHECKIN_INSTRUCTIONS_FILE. Defaults to the process working directory. */
  cwd?: string;
  /** Repository root. When set, `<root>/.checkin/instructions` is considered. */
  repoRoot?: string;
}

/**
 * Extra commit-message instructions. The first source that is set wins:
 * CHECKIN_INSTRUCTIONS, then CHECKIN_INSTRUCTIONS_FILE, then `<repo>/.checkin/instructions`,
 * then `instructions` in config.json. A blank environment value is ignored.
 * The built-in rules are always sent as well; this is only the extra text.
 */
export async function resolveInstructions(
  config: StoredConfig,
  env: Env,
  context: InstructionsContext = {},
): Promise<ResolvedInstructions | null> {
  const cwd = context.cwd ?? process.cwd();

  const inline = env.CHECKIN_INSTRUCTIONS?.trim();
  if (inline) {
    return { text: checkedInstructions(inline, "CHECKIN_INSTRUCTIONS"), source: "CHECKIN_INSTRUCTIONS" };
  }

  const fileEnv = env.CHECKIN_INSTRUCTIONS_FILE?.trim();
  if (fileEnv) {
    const path = resolveUserPath(fileEnv, cwd);
    const text = await readInstructionsFile(path, `Check CHECKIN_INSTRUCTIONS_FILE, or unset it to use .checkin/instructions or config.json.`);
    return { text, source: `CHECKIN_INSTRUCTIONS_FILE (${path})` };
  }

  if (context.repoRoot !== undefined) {
    const path = join(context.repoRoot, REPO_INSTRUCTIONS_PATH);
    const text = await readRepoInstructions(path);
    if (text !== null) return { text, source: path };
  }

  if (config.instructions !== undefined) {
    return { text: checkedInstructions(config.instructions, "Saved instructions"), source: "config.json" };
  }
  return null;
}

/** Read a user-chosen instructions file (setup, or any other explicit path). Relative paths use `cwd`. */
export async function loadInstructionsFile(path: string, cwd: string): Promise<string> {
  const resolved = resolveUserPath(path.trim(), cwd);
  return readInstructionsFile(resolved, `Write instructions into ${resolved}, or skip extra instructions.`);
}

function resolveUserPath(path: string, cwd: string): string {
  return isAbsolute(path) ? path : join(cwd, path);
}

function checkedInstructions(text: string, where: string): string {
  if (text.includes("\0")) {
    throw new CheckinError(`${where} must be plain text.`, { hint: "Remove null bytes from the instructions." });
  }
  const normalized = text.replace(/\r\n?/g, "\n").trim();
  if (normalized === "") {
    throw new CheckinError(`${where} is empty.`, { hint: "Add some instructions, or leave them unset to use the built-in rules." });
  }
  if (normalized.length > MAX_INSTRUCTIONS_CHARS) {
    throw new CheckinError(`${where} is ${normalized.length} characters; the limit is ${MAX_INSTRUCTIONS_CHARS}.`, {
      hint: "Shorten the instructions.",
    });
  }
  return normalized;
}

async function readRepoInstructions(path: string): Promise<string | null> {
  try {
    const info = await stat(path);
    if (!info.isFile()) {
      throw new CheckinError(`${path} exists but is not a file.`, {
        hint: "Replace it with a text file of extra commit-message instructions, or remove it.",
      });
    }
  } catch (e) {
    if (e instanceof CheckinError) throw e;
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw new CheckinError(`Could not read ${path}: ${(e as Error).message}`);
  }
  return readInstructionsFile(path, `Write instructions into ${path}, or remove it to use saved settings or the built-in rules.`);
}

async function readInstructionsFile(path: string, emptyHint: string): Promise<string> {
  let info: Awaited<ReturnType<typeof stat>>;
  try {
    info = await stat(path);
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") {
      throw new CheckinError(`Instructions file not found: ${path}`, { hint: emptyHint });
    }
    throw new CheckinError(`Could not read ${path}: ${(e as Error).message}`);
  }
  if (!info.isFile()) {
    throw new CheckinError(`Instructions path is not a file: ${path}`, { hint: emptyHint });
  }
  // Each character is at least one byte, and a character is at most 4 bytes, so this rejects
  // a file that cannot fit and still allows a file of multi-byte characters under the limit.
  if (info.size > MAX_INSTRUCTIONS_CHARS * 4) {
    throw new CheckinError(`Instructions file is too large: ${path} (${info.size} bytes; limit ${MAX_INSTRUCTIONS_CHARS} characters).`, {
      hint: "Shorten the file.",
    });
  }
  let text: string;
  try {
    text = await readFile(path, "utf8");
  } catch (e) {
    throw new CheckinError(`Could not read ${path}: ${(e as Error).message}`);
  }
  if (text.includes("\0")) {
    throw new CheckinError(`Instructions file is not plain text: ${path}`, { hint: "Save it as a UTF-8 text file." });
  }
  const normalized = text.replace(/\r\n?/g, "\n").trim();
  if (normalized === "") throw new CheckinError(`Instructions file is empty: ${path}`, { hint: emptyHint });
  if (normalized.length > MAX_INSTRUCTIONS_CHARS) {
    throw new CheckinError(`Instructions file is ${normalized.length} characters; the limit is ${MAX_INSTRUCTIONS_CHARS}: ${path}`, {
      hint: "Shorten the file.",
    });
  }
  return normalized;
}

export function resolveLimits(config: StoredConfig, env: Env): Limits {
  return {
    maxDiffBytes: envPositiveInt(env, "CHECKIN_MAX_DIFF_BYTES") ?? config.maxDiffBytes ?? DEFAULT_MAX_DIFF_BYTES,
    timeoutMs: envPositiveInt(env, "CHECKIN_TIMEOUT_MS") ?? config.timeoutMs ?? DEFAULT_TIMEOUT_MS,
    maxAttempts: DEFAULT_MAX_ATTEMPTS,
  };
}

/** OLLAMA_HOST is often written without a scheme ("127.0.0.1:11434", ":11434") or as 0.0.0.0. */
export function normalizeOllamaHost(raw: string | undefined): string {
  if (!raw) return DEFAULT_OLLAMA_HOST;
  let host = raw.trim();
  if (host.startsWith(":")) host = `127.0.0.1${host}`;
  if (!/^[a-z][a-z0-9+.-]*:\/\//i.test(host)) host = `http://${host}`;
  return host.replace("//0.0.0.0", "//127.0.0.1").replace(/\/+$/, "");
}

export interface ResolvedProvider {
  provider: ProviderId;
  model: string;
  apiKey?: string;
  host?: string;
  /** Where the key came from, for diagnostics. Never the key itself. */
  keySource?: string;
}

export function resolveProviderChoice(config: StoredConfig, env: Env): { provider: ProviderId; model: string } | null {
  const rawProvider = env.CHECKIN_PROVIDER ?? config.provider;
  if (rawProvider === undefined) return null;
  if (!(PROVIDER_IDS as readonly string[]).includes(rawProvider)) {
    throw new CheckinError(`Unknown provider "${rawProvider}".`, { hint: `Use one of: ${PROVIDER_IDS.join(", ")}.` });
  }
  const provider = rawProvider as ProviderId;
  const model = env.CHECKIN_MODEL ?? config.model ?? (provider === "ollama" ? undefined : MODEL_SUGGESTIONS[provider].default);
  if (model === undefined) {
    throw new CheckinError("No Ollama model is configured.", { hint: "Run `checkin setup` to pick an installed model, or set CHECKIN_MODEL." });
  }
  return { provider, model };
}

/** Where an API key came from: an environment variable, the OS credential store, or nowhere. */
export async function findApiKey(
  provider: ProviderId,
  env: Env,
  store: SecretStore,
): Promise<{ key: string; source: string } | { key: null; storeError?: string }> {
  if (provider === "ollama") return { key: null };
  for (const name of API_KEY_ENV[provider]) {
    const value = env[name];
    if (value) return { key: value, source: `environment variable ${name}` };
  }
  try {
    const stored = await store.get(accounts.apiKey(provider));
    if (stored) return { key: stored, source: store.name };
    return { key: null };
  } catch (e) {
    return { key: null, storeError: e instanceof Error ? e.message : String(e) };
  }
}

export async function resolveProvider(config: StoredConfig, env: Env, store: SecretStore): Promise<ResolvedProvider> {
  const choice = resolveProviderChoice(config, env);
  if (choice === null) {
    throw new CheckinError("No AI provider is configured.", { hint: "Run `checkin setup` (or set CHECKIN_PROVIDER and the provider's API key environment variable)." });
  }
  if (choice.provider === "ollama") {
    return { ...choice, host: normalizeOllamaHost(env.OLLAMA_HOST ?? config.ollamaHost) };
  }
  const found = await findApiKey(choice.provider, env, store);
  if (found.key === null) {
    const envName = API_KEY_ENV[choice.provider][0];
    throw new CheckinError(
      found.storeError
        ? `No API key in the environment, and the credential store could not be read: ${found.storeError}`
        : `No API key found for ${choice.provider}.`,
      { hint: `Run \`checkin setup\`, or set ${envName} in your environment.` },
    );
  }
  return { ...choice, apiKey: found.key, keySource: found.source };
}

export interface ResolvedJira {
  authType: JiraAuthType;
  siteUrl: string;
  email?: string;
  cloudId?: string;
  token: string;
  tokenSource: string;
}

/**
 * Jira is "configured" when config.json has a jira section or CHECKIN_JIRA_SITE_URL is set.
 * Deliberately not triggered by generic variables such as JIRA_API_TOKEN, so an
 * unrelated token in your shell never turns the integration on.
 */
export async function resolveJira(config: StoredConfig, env: Env, store: SecretStore): Promise<ResolvedJira | null> {
  if (config.jira === undefined && !env.CHECKIN_JIRA_SITE_URL) return null;

  const authType = (env.CHECKIN_JIRA_AUTH_TYPE ?? config.jira?.authType ?? "api-token") as JiraAuthType;
  if (!(JIRA_AUTH_TYPES as readonly string[]).includes(authType)) {
    throw new CheckinError(`Unknown Jira auth type "${authType}".`, { hint: `Use one of: ${JIRA_AUTH_TYPES.join(", ")}.` });
  }
  const rawSite = env.CHECKIN_JIRA_SITE_URL ?? config.jira?.siteUrl;
  if (!rawSite) throw new CheckinError("Jira is enabled but no site URL is set.", { hint: "Run `checkin setup`." });
  const siteUrl = normalizeSiteUrl(rawSite);
  const email = env.CHECKIN_JIRA_EMAIL ?? config.jira?.email;
  const cloudId = env.CHECKIN_JIRA_CLOUD_ID ?? config.jira?.cloudId;
  if (authType !== "service-account-token" && !email) {
    throw new CheckinError("Jira is enabled but no account email is set.", { hint: "Run `checkin setup`, or set CHECKIN_JIRA_EMAIL." });
  }

  let token = env.CHECKIN_JIRA_API_TOKEN;
  let tokenSource = "environment variable CHECKIN_JIRA_API_TOKEN";
  if (!token) {
    try {
      token = (await store.get(accounts.jiraToken)) ?? undefined;
      tokenSource = store.name;
    } catch (e) {
      throw new CheckinError(`Could not read the Jira token from the credential store: ${e instanceof Error ? e.message : String(e)}`, {
        hint: "Set CHECKIN_JIRA_API_TOKEN in your environment instead.",
      });
    }
  }
  if (!token) {
    throw new CheckinError("Jira is enabled but no API token was found.", {
      hint: "Run `checkin setup`, or set CHECKIN_JIRA_API_TOKEN. To turn Jira off, run `checkin setup` and choose to disable it.",
    });
  }
  const resolved: ResolvedJira = { authType, siteUrl, token, tokenSource };
  if (email !== undefined) resolved.email = email;
  if (cloudId !== undefined) resolved.cloudId = cloudId;
  return resolved;
}
