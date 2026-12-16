import { describe, expect, it, vi } from "vitest";
import { GeminiProvider, geminiJsonSchema } from "./gemini";
import { resolveProviderId } from "./provider-config";
import { EngineError, start } from "@/engine/orchestrator";
import { MockProvider } from "@/engine/mock";
import { PromptIR } from "@/engine/schema";
import { SampleOutput } from "@/engine/stages";

const KEY = "AIzaTestKeyThatIsLongEnough0000";
const ok = (content: string, extra: Record<string, unknown> = {}) =>
  new Response(JSON.stringify({ model: "gemini-test", choices: [{ message: { content }, finish_reason: "stop" }], usage: { prompt_tokens: 11, completion_tokens: 7 }, ...extra }), { status: 200 });
const err = (status: number, message: string, retryDelay?: string) =>
  new Response(JSON.stringify([{ error: { code: status, message, details: retryDelay ? [{ "@type": "type.googleapis.com/google.rpc.RetryInfo", retryDelay }] : [] } }]), { status });

function provider(fetchImpl: typeof fetch, sleepImpl: (ms: number) => Promise<void> = async () => {}) {
  return new GeminiProvider({ apiKey: KEY, analyseModel: "gemini-test", composeModel: "gemini-test", samples: 2, fetchImpl, sleepImpl });
}
const state = () => start("Build me a booking site", "app_builder", new MockProvider());
const open = [{ id: "audience", label: "Audience", options: [{ id: "a", label: "A" }, { id: "b", label: "B" }] }];

describe("GeminiProvider", () => {
  it("sends a JSON-schema request and returns validated output with usage", async () => {
    const fetchImpl = vi.fn<typeof fetch>(async () => ok(JSON.stringify({ choices: [{ slot_id: "audience", candidate_id: "a" }] })));
    const r = await provider(fetchImpl).sample(await state(), open, 0);
    expect(r.data.choices[0]).toEqual({ slot_id: "audience", candidate_id: "a" });
    expect(r.call).toMatchObject({ stage: "sample_0", model: "gemini-test", inputTokens: 11, outputTokens: 7, ok: true });
    const [url, init] = fetchImpl.mock.calls[0]!;
    expect(url).toBe("https://generativelanguage.googleapis.com/v1beta/openai/chat/completions");
    expect((init!.headers as Record<string, string>).authorization).toBe(`Bearer ${KEY}`);
    const body = JSON.parse(init!.body as string);
    expect(body.response_format.type).toBe("json_schema");
    expect(body.messages.map((m: { role: string }) => m.role)).toEqual(["system", "user"]);
  });

  it("retries once after unparseable output, and accepts fenced JSON", async () => {
    const fetchImpl = vi.fn<typeof fetch>().mockResolvedValueOnce(ok("not json")).mockResolvedValueOnce(ok('```json\n{"choices":[]}\n```'));
    const r = await provider(fetchImpl).sample(await state(), open, 1);
    expect(r.data.choices).toEqual([]);
    expect(fetchImpl).toHaveBeenCalledTimes(2);
  });

  it("maps a 429 to a retryable rate_limited error without retrying", async () => {
    const fetchImpl = vi.fn<typeof fetch>(async () => err(429, "Quota exceeded"));
    const e = await provider(fetchImpl).sample(await state(), open, 0).catch((x) => x);
    expect(e).toBeInstanceOf(EngineError);
    expect(e).toMatchObject({ code: "rate_limited", retryable: true });
    expect(e.message).toContain("Quota exceeded");
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it("waits out a short rate-limit delay once on a required stage, but not on samples", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const sleep = vi.fn(async () => {});
    const analysis = await new MockProvider().analyse(await state());
    const fetchImpl = vi.fn<typeof fetch>().mockResolvedValueOnce(err(429, "Quota exceeded", "12s")).mockResolvedValueOnce(ok(JSON.stringify(analysis.data)));
    const r = await provider(fetchImpl, sleep).analyse(await state(), "AI app builder");
    expect(r.data.family).toBe(analysis.data.family);
    expect(sleep).toHaveBeenCalledWith(12_000);
    expect(fetchImpl).toHaveBeenCalledTimes(2);

    const tooLong = vi.fn<typeof fetch>(async () => err(429, "Quota exceeded", "90s"));
    await expect(provider(tooLong, sleep).analyse(await state(), "AI app builder")).rejects.toMatchObject({ code: "rate_limited" });
    expect(tooLong).toHaveBeenCalledTimes(1);

    const sampleSleep = vi.fn(async () => {});
    await expect(provider(vi.fn<typeof fetch>(async () => err(429, "Quota exceeded", "5s")), sampleSleep).sample(await state(), open, 0)).rejects.toMatchObject({ code: "rate_limited" });
    expect(sampleSleep).not.toHaveBeenCalled();
    warn.mockRestore();
  });

  it("includes the provider's reason on a 400 and flags bad credentials", async () => {
    const bad = await provider(async () => err(400, "Invalid JSON schema")).sample(await state(), open, 0).catch((x) => x);
    expect(bad).toMatchObject({ code: "provider_failed", retryable: false });
    expect(bad.message).toContain("(400): Invalid JSON schema");
    const denied = await provider(async () => err(403, "API key not valid")).sample(await state(), open, 0).catch((x) => x);
    expect(denied).toMatchObject({ code: "provider_unavailable" });
    expect(denied.message).toContain("GEMINI_API_KEY");
  });

  it("gives up with a retryable error after two server errors", async () => {
    const quiet = vi.spyOn(console, "error").mockImplementation(() => {});
    const fetchImpl = vi.fn<typeof fetch>(async () => err(503, "overloaded"));
    const e = await provider(fetchImpl).sample(await state(), open, 0).catch((x) => x);
    expect(e).toMatchObject({ code: "provider_failed", retryable: true });
    expect(fetchImpl).toHaveBeenCalledTimes(2);
    quiet.mockRestore();
  });
});

describe("geminiJsonSchema", () => {
  it("drops keys outside Gemini's schema subset, at every depth", () => {
    for (const schema of [SampleOutput, PromptIR]) {
      const text = JSON.stringify(geminiJsonSchema(schema));
      expect(text).not.toContain('"$schema"');
      expect(text).not.toContain('"additionalProperties"');
      expect(text).toContain('"properties"');
    }
  });
});

describe("resolveProviderId", () => {
  const anthropic = "sk-ant-api03-realLookingKeyValue000000";
  it("prefers Anthropic, then Gemini, then the mock when nothing is chosen", () => {
    expect(resolveProviderId({ ANTHROPIC_API_KEY: anthropic, GEMINI_API_KEY: KEY }).id).toBe("anthropic");
    expect(resolveProviderId({ ANTHROPIC_API_KEY: "your-key-here", GEMINI_API_KEY: KEY }).id).toBe("gemini");
    expect(resolveProviderId({}).id).toBe("mock");
  });
  it("honours SUBTEXT_PROVIDER, and falls back to the mock with a reason when its key is missing", () => {
    expect(resolveProviderId({ SUBTEXT_PROVIDER: "gemini", ANTHROPIC_API_KEY: anthropic, GEMINI_API_KEY: KEY }).id).toBe("gemini");
    expect(resolveProviderId({ SUBTEXT_PROVIDER: "gemini", ANTHROPIC_API_KEY: anthropic })).toMatchObject({ id: "mock", reason: expect.stringContaining("GEMINI_API_KEY") });
    expect(resolveProviderId({ SUBTEXT_PROVIDER: "openai", GEMINI_API_KEY: KEY })).toMatchObject({ id: "mock", reason: expect.stringContaining("unknown") });
    expect(resolveProviderId({ SUBTEXT_MOCK: "true", GEMINI_API_KEY: KEY }).id).toBe("mock");
  });
});
