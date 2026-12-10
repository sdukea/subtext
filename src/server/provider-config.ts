import type { LlmProvider } from "@/engine/orchestrator";
import { MockProvider } from "@/engine/mock";
import { AnthropicProvider } from "./anthropic";
import { GeminiProvider } from "./gemini";

export type ProviderId = "anthropic" | "gemini" | "mock";
type Env = Record<string, string | undefined>;

const isPlaceholder = (key: string) => !key || /^your[-_]|^sk-ant-x+$|^<.*>$/i.test(key) || key.length < 20;

function samples(env: Env, fallback: number) {
  const n = Number.parseInt(env.SUBTEXT_SAMPLES ?? "", 10);
  return Number.isFinite(n) ? Math.min(8, Math.max(1, n)) : fallback;
}

/**
 * Which provider to use. SUBTEXT_PROVIDER ("anthropic" | "gemini" | "mock") picks one explicitly;
 * otherwise the first with a real key wins: Anthropic, then Gemini, then the development mock.
 */
export function resolveProviderId(env: Env = process.env): { id: ProviderId; reason?: string } {
  if (env.SUBTEXT_MOCK === "true") return { id: "mock" };
  const anthropicKey = !isPlaceholder(env.ANTHROPIC_API_KEY ?? "");
  const geminiKey = !isPlaceholder(env.GEMINI_API_KEY ?? "");
  const wanted = (env.SUBTEXT_PROVIDER ?? "").trim().toLowerCase();
  if (wanted === "mock") return { id: "mock" };
  if (wanted === "anthropic") return anthropicKey ? { id: "anthropic" } : { id: "mock", reason: "SUBTEXT_PROVIDER=anthropic but ANTHROPIC_API_KEY is missing or a placeholder" };
  if (wanted === "gemini") return geminiKey ? { id: "gemini" } : { id: "mock", reason: "SUBTEXT_PROVIDER=gemini but GEMINI_API_KEY is missing or a placeholder" };
  if (wanted) return { id: "mock", reason: `unknown SUBTEXT_PROVIDER "${wanted}" (use anthropic, gemini or mock)` };
  if (anthropicKey) return { id: "anthropic" };
  if (geminiKey) return { id: "gemini" };
  return { id: "mock", reason: "no ANTHROPIC_API_KEY or GEMINI_API_KEY is set" };
}

/** Build the provider the environment asks for. Plain module (no server-only) so scripts can use it. */
export function createProvider(env: Env = process.env): { id: ProviderId; provider: LlmProvider; reason?: string; model?: string } {
  const { id, reason } = resolveProviderId(env);
  if (id === "anthropic") {
    return {
      id,
      provider: new AnthropicProvider({
        analyseModel: env.SUBTEXT_ANALYSE_MODEL || "claude-haiku-5-5",
        composeModel: env.SUBTEXT_COMPOSE_MODEL || "claude-sonnet-5-5",
        samples: samples(env, 5),
      }),
    };
  }
  if (id === "gemini") {
    const model = env.GEMINI_MODEL || "gemini-3.5-flash";
    return {
      id,
      model,
      // Fewer samples by default: each sample is a separate call against the free tier's per-minute limit.
      provider: new GeminiProvider({ apiKey: env.GEMINI_API_KEY!, analyseModel: model, composeModel: env.GEMINI_COMPOSE_MODEL || model, samples: samples(env, 2) }),
    };
  }
  return { id, reason, provider: new MockProvider() };
}
