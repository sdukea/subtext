import "server-only";
import type { LlmProvider } from "@/engine/orchestrator";
import { createProvider, type ProviderId } from "./provider-config";

export type { ProviderId } from "./provider-config";

let cached: { provider: LlmProvider; id: ProviderId } | undefined;

export function getProvider(): LlmProvider {
  if (cached) return cached.provider;
  const { id, provider, reason, model } = createProvider();
  if (id === "gemini") console.warn(`[subtext] Using Google Gemini (${model}) — for development and testing only; don't send real participants' text through the free tier.`);
  if (id === "mock" && reason) console.warn(`[subtext] Running the DEVELOPMENT MOCK (no real AI): ${reason}.`);
  cached = { id, provider };
  return provider;
}

export function getProviderId(): ProviderId {
  getProvider();
  return cached!.id;
}
