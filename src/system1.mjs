// System One decision model client (Jev / any /v1/systemone endpoint).
// No dependencies: one JSON POST, validated typed answers, usage summary.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { UserError, sleep } from "./util.mjs";

const DEFAULT_URL = "https://openrouter.ai/api/v1/systemone";
const DEFAULT_MODEL = "~typesafe/jev-latest";
const RETRY_DELAY_MS = 250;

function piApiKey(provider) {
  // Same optional convenience as the local systemone skill: use a saved
  // literal API key from Pi's auth.json when no env var is set.
  const dir = process.env.PI_CODING_AGENT_DIR || path.join(os.homedir(), ".pi", "agent");
  try {
    const entry = JSON.parse(fs.readFileSync(path.join(dir, "auth.json"), "utf8"))[provider];
    if (entry?.type === "api_key" && typeof entry.key === "string" && entry.key) {
      return entry.key;
    }
  } catch {}
  return null;
}

function shownUrl(url) {
  try {
    const u = new URL(url);
    return `${u.protocol}//${u.host}${u.pathname}`;
  } catch {
    return "System One endpoint";
  }
}

/** Resolve endpoint, model and API key from the environment/Pi config. */
export function system1Config(env = process.env) {
  if (/^(off|0|false|no)$/i.test(env.DEEPFOX_JEV ?? "")) {
    throw new UserError("Jev is switched off here (DEEPFOX_JEV=off). Read the page yourself, with page_snapshot or page_text.");
  }
  const url = env.DEEPFOX_SYSTEM1_URL || env.SYSTEM1_URL || DEFAULT_URL;
  const model = env.DEEPFOX_SYSTEM1_MODEL || env.SYSTEM1_MODEL || DEFAULT_MODEL;
  let host = "";
  try {
    host = new URL(url).hostname.toLowerCase();
  } catch {
    throw new UserError(`Invalid System One URL: ${url}`);
  }
  const provider = host.includes("openrouter.ai") ? "openrouter" : host.includes("typesafe.ai") ? "typesafe" : null;
  const apiKey =
    env.DEEPFOX_SYSTEM1_API_KEY ||
    env.SYSTEM1_API_KEY ||
    (provider === "openrouter" ? env.OPENROUTER_API_KEY : provider === "typesafe" ? env.TYPESAFE_API_KEY : null) ||
    (provider ? piApiKey(provider) : null) ||
    null;
  if (!apiKey && provider) {
    throw new UserError(
      `No API key for System One (${provider}). Set DEEPFOX_SYSTEM1_API_KEY or SYSTEM1_API_KEY` +
        (provider === "openrouter" ? " (or OPENROUTER_API_KEY)" : " (or TYPESAFE_API_KEY)") +
        ", or save one in Pi."
    );
  }
  return { url, model, apiKey, provider };
}

function numberOrNull(v) {
  return typeof v === "number" && Number.isFinite(v) ? v : null;
}

function usageOf(raw) {
  const u = raw && typeof raw === "object" ? raw : {};
  const details = u.cost_details && typeof u.cost_details === "object" ? u.cost_details : {};
  const promptDetails = u.prompt_tokens_details && typeof u.prompt_tokens_details === "object" ? u.prompt_tokens_details : {};
  return {
    inputTokens: numberOrNull(u.input_tokens ?? u.prompt_tokens) ?? 0,
    outputTokens: numberOrNull(u.output_tokens ?? u.completion_tokens) ?? 0,
    cachedTokens: numberOrNull(u.cached_tokens ?? promptDetails.cached_tokens) ?? 0,
    costUSD: numberOrNull(details.upstream_inference_cost) ?? numberOrNull(u.cost) ?? 0,
  };
}

function validateAnswers(questions, answers) {
  if (!answers || typeof answers !== "object") {
    throw new UserError("System One returned no answers.");
  }
  for (const [id, q] of Object.entries(questions)) {
    const a = answers[id];
    if (!a || typeof a !== "object") {
      throw new UserError(`System One returned no answer for "${id}".`);
    }
    if (a.type && a.type !== q.type) {
      throw new UserError(`System One answered "${id}" as ${a.type}, expected ${q.type}.`);
    }
    if (q.type === "choice") {
      if (typeof a.choice !== "string" || !Object.hasOwn(q.criteria ?? {}, a.choice)) {
        throw new UserError(`System One chose an option for "${id}" that was not offered.`);
      }
    } else if (q.type === "noul" || q.type === "score") {
      if (!Number.isFinite(a[q.type])) {
        throw new UserError(`System One returned an invalid ${q.type} for "${id}".`);
      }
    } else {
      throw new UserError(`Unsupported System One question type: ${q.type}`);
    }
  }
}

/** Ask one System One decision request. Returns { answers, usage, model, provider }. */
export async function askSystemOne({ state, questions }, { config, timeoutMs = 30000, deadline } = {}) {
  const cfg = config ?? system1Config();
  if (state === undefined || state === null || !questions || typeof questions !== "object" || !Object.keys(questions).length) {
    throw new UserError("System One needs state and questions.");
  }
  // Pages can be private: only providers that neither keep nor train on them.
  const routing = cfg.provider === "openrouter" ? { provider: { data_collection: "deny", zdr: true } } : {};
  const body = JSON.stringify({ model: cfg.model, ...routing, state, questions });
  const headers = { "Content-Type": "application/json" };
  if (cfg.apiKey) {
    headers.Authorization = `Bearer ${cfg.apiKey}`;
  }
  let lastError = null;
  for (let attempt = 0; attempt < 2; attempt++) {
    if (deadline && Date.now() >= deadline) {
      throw new UserError("System One deadline passed before a decision was made.");
    }
    const left = deadline ? deadline - Date.now() : timeoutMs;
    const wait = Math.max(100, Math.min(timeoutMs, left));
    let res;
    try {
      res = await fetch(cfg.url, {
        method: "POST",
        redirect: "error",
        headers,
        body,
        signal: AbortSignal.timeout(wait),
      });
    } catch (e) {
      lastError = new UserError(`System One request failed: ${e?.name === "TimeoutError" ? "timed out" : e?.message ?? e}`);
      if (attempt === 0 && (!deadline || deadline - Date.now() > RETRY_DELAY_MS)) {
        await sleep(RETRY_DELAY_MS);
        continue;
      }
      throw lastError;
    }
    if (!res.ok) {
      // Provider error bodies can echo request data; report only the status.
      const retryable = res.status === 429 || res.status >= 500;
      lastError = new UserError(`System One ${shownUrl(cfg.url)} returned HTTP ${res.status}.`);
      if (retryable && attempt === 0 && (!deadline || deadline - Date.now() > RETRY_DELAY_MS)) {
        await sleep(RETRY_DELAY_MS);
        continue;
      }
      throw lastError;
    }
    let parsed;
    try {
      parsed = await res.json();
    } catch {
      throw new UserError("System One returned invalid JSON.");
    }
    validateAnswers(questions, parsed?.answers);
    return {
      answers: parsed.answers,
      usage: usageOf(parsed.usage),
      model: parsed.model ?? cfg.model,
      provider: parsed.provider ?? cfg.provider,
    };
  }
  throw lastError ?? new UserError("System One request failed.");
}
