import { z } from "zod";
import type { ConversationState, LlmCall, PromptIR as PromptIRType } from "@/engine/schema";
import { PromptIR } from "@/engine/schema";
import type { LlmProvider, StageResult } from "@/engine/orchestrator";
import { EngineError } from "@/engine/orchestrator";
import {
  ANALYSE_SYSTEM,
  AnalysisOutput,
  COMPOSE_SYSTEM,
  SAMPLE_SYSTEM,
  SampleOutput,
  analyseUserMessage,
  composeUserMessage,
  sampleUserMessage,
} from "@/engine/stages";

export const GEMINI_BASE_URL = "https://generativelanguage.googleapis.com/v1beta/openai";

export interface GeminiConfig {
  apiKey: string;
  analyseModel: string;
  composeModel: string;
  samples: number;
  baseUrl?: string;
  fetchImpl?: typeof fetch;
  sleepImpl?: (ms: number) => Promise<void>;
}

/** Longest free-tier retry delay worth waiting out on a required stage, rather than failing. */
export const MAX_RATE_LIMIT_WAIT_MS = 45_000;

interface StageSpec<T> {
  stage: string;
  model: string;
  system: string;
  user: string;
  schema: z.ZodType<T>;
  maxTokens: number;
  timeoutMs: number;
  /** Required stages (analyse, compose) wait out a short rate-limit delay once; optional ones (samples) fail fast. */
  required: boolean;
}

/** JSON Schema for a Zod schema, without the keys Gemini's schema subset rejects. */
export function geminiJsonSchema(schema: z.ZodType): Record<string, unknown> {
  const strip = (node: unknown): unknown => {
    if (Array.isArray(node)) return node.map(strip);
    if (!node || typeof node !== "object") return node;
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(node)) {
      if (k === "$schema" || k === "additionalProperties") continue;
      out[k] = strip(v);
    }
    return out;
  };
  return strip(z.toJSONSchema(schema, { io: "output", unrepresentable: "any" })) as Record<string, unknown>;
}

/**
 * Google Gemini provider, through Gemini's OpenAI-compatible endpoint. Intended for development
 * and testing on the free tier: the free tier has low per-minute limits, and Google may use
 * free-tier inputs to improve its products, so it must not process real participants' text.
 * Same stage prompts and schemas as the Anthropic provider; output is validated with Zod and a
 * parse/validation failure gets one retry.
 */
export class GeminiProvider implements LlmProvider {
  readonly mock = false;
  readonly samples: number;
  private fetchImpl: typeof fetch;
  private sleep: (ms: number) => Promise<void>;
  private baseUrl: string;

  constructor(private cfg: GeminiConfig) {
    this.samples = cfg.samples;
    this.fetchImpl = cfg.fetchImpl ?? fetch;
    this.sleep = cfg.sleepImpl ?? ((ms) => new Promise((r) => setTimeout(r, ms)));
    this.baseUrl = (cfg.baseUrl ?? GEMINI_BASE_URL).replace(/\/$/, "");
  }

  private async call<T>(spec: StageSpec<T>): Promise<StageResult<T>> {
    const started = Date.now();
    let lastError: unknown;
    let waited = false;
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        let res: Response;
        try {
          res = await this.fetchImpl(`${this.baseUrl}/chat/completions`, {
            method: "POST",
            headers: { "content-type": "application/json", authorization: `Bearer ${this.cfg.apiKey}` },
            body: JSON.stringify({
              model: spec.model,
              max_tokens: spec.maxTokens,
              reasoning_effort: "low",
              messages: [
                { role: "system", content: spec.system },
                { role: "user", content: spec.user },
              ],
              response_format: { type: "json_schema", json_schema: { name: spec.stage.replace(/\W/g, "_"), schema: geminiJsonSchema(spec.schema) } },
            }),
            signal: AbortSignal.timeout(spec.timeoutMs),
          });
        } catch (err) {
          lastError = err;
          break; // timeout or network failure
        }
        if (!res.ok) {
          const { detail, retryMs } = await errorDetail(res);
          if (res.status === 429 && spec.required && !waited && retryMs !== undefined && retryMs <= MAX_RATE_LIMIT_WAIT_MS) {
            waited = true;
            console.warn(`[subtext] Gemini free-tier rate limit on ${spec.stage}; waiting ${Math.ceil(retryMs / 1000)}s and retrying once.`);
            await this.sleep(retryMs);
            attempt--; // the wait doesn't use up the parse-retry attempt
            continue;
          }
          if (res.status === 429) throw new EngineError("rate_limited", `The AI provider is busy or the free-tier limit was reached. Try again in a moment.${detail ? ` (${detail})` : ""}`, true);
          if (res.status === 401 || res.status === 403) {
            throw new EngineError("provider_unavailable", `The AI provider rejected SubText's credentials. Check GEMINI_API_KEY.${detail ? ` (${detail})` : ""}`, false);
          }
          if (res.status >= 400 && res.status < 500) {
            throw new EngineError("provider_failed", `The AI provider rejected the request (${res.status})${detail ? `: ${detail}` : "."}`, false);
          }
          lastError = new Error(`HTTP ${res.status}${detail ? `: ${detail}` : ""}`);
          continue; // 5xx: one more attempt
        }
        const body = (await res.json()) as {
          model?: string;
          choices?: { message?: { content?: string | null; refusal?: string | null }; finish_reason?: string }[];
          usage?: { prompt_tokens?: number; completion_tokens?: number };
        };
        const choice = body.choices?.[0];
        if (choice?.message?.refusal) throw new EngineError("provider_failed", "The model declined this request.", false);
        if (choice?.finish_reason === "length") throw new Error("Structured output was truncated");
        const text = choice?.message?.content;
        if (!text) throw new Error("Structured output missing");
        const data = spec.schema.parse(JSON.parse(stripFence(text)));
        const call: LlmCall = {
          stage: spec.stage,
          model: body.model ?? spec.model,
          ms: Date.now() - started,
          inputTokens: body.usage?.prompt_tokens ?? 0,
          outputTokens: body.usage?.completion_tokens ?? 0,
          ok: true,
        };
        return { data, call };
      } catch (err) {
        lastError = err;
        if (err instanceof EngineError) break;
        // Parse/validation failure → one more attempt.
      }
    }
    console.error(`[subtext] stage ${spec.stage} failed`, lastError instanceof Error ? lastError.message : lastError);
    if (lastError instanceof EngineError) throw lastError;
    throw new EngineError("provider_failed", "The AI provider didn't respond properly. Try again.", true);
  }

  analyse(state: ConversationState, targetLabel: string) {
    return this.call({
      stage: "analyse",
      model: this.cfg.analyseModel,
      system: ANALYSE_SYSTEM,
      user: analyseUserMessage(state, targetLabel),
      schema: AnalysisOutput,
      maxTokens: 8000,
      timeoutMs: 60_000,
      required: true,
    });
  }

  sample(state: ConversationState, open: { id: string; label: string; options: { id: string; label: string }[] }[], index: number) {
    const shuffled = open.map((s) => ({ ...s, options: rotate(s.options, index) }));
    return this.call({
      stage: `sample_${index}`,
      model: this.cfg.analyseModel,
      system: SAMPLE_SYSTEM,
      user: sampleUserMessage(state, shuffled),
      schema: SampleOutput,
      maxTokens: 2000,
      timeoutMs: 30_000,
      required: false,
    });
  }

  compose(state: ConversationState, targetLabel: string): Promise<StageResult<PromptIRType>> {
    return this.call({
      stage: "compose",
      model: this.cfg.composeModel,
      system: COMPOSE_SYSTEM,
      user: composeUserMessage(state, targetLabel),
      schema: PromptIR,
      maxTokens: 16000,
      timeoutMs: 120_000,
      required: true,
    });
  }
}

/** The provider's error message and, for rate limits, Google's suggested retry delay (RetryInfo). */
export async function errorDetail(res: Response): Promise<{ detail: string; retryMs?: number }> {
  try {
    const j = (await res.json()) as unknown;
    const first = (Array.isArray(j) ? j[0] : j) as { error?: { message?: string; details?: { "@type"?: string; retryDelay?: string }[] } } | undefined;
    const msg = first?.error?.message;
    const delay = first?.error?.details?.find((d) => d["@type"]?.endsWith("RetryInfo"))?.retryDelay;
    const secs = delay ? Number.parseFloat(delay) : NaN;
    return { detail: typeof msg === "string" ? msg.split(". For more information")[0]!.slice(0, 300) : "", retryMs: Number.isFinite(secs) ? Math.ceil(secs * 1000) : undefined };
  } catch {
    return { detail: "" };
  }
}

function stripFence(text: string): string {
  const m = text.trim().match(/^```(?:json)?\s*([\s\S]*?)\s*```$/);
  return m?.[1] ?? text;
}

function rotate<T>(xs: T[], k: number): T[] {
  if (!xs.length) return xs;
  const n = k % xs.length;
  const r = [...xs.slice(n), ...xs.slice(0, n)];
  return k % 2 ? r.reverse() : r;
}
