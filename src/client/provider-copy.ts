/** Which AI provider the server uses, as reported by GET /api/session. */
export type AiProvider = "anthropic" | "gemini" | "mock";

/** Who processes the user's text, for privacy and consent copy. */
export function providerApiName(p: AiProvider): string {
  return p === "gemini" ? "Google’s Gemini API" : "Anthropic’s API";
}

/** Whether the provider may train on the text. Must stay factual: it appears in the privacy note. */
export function providerTrainingNote(p: AiProvider): string {
  return p === "gemini"
    ? "This test build uses the Gemini API’s free tier, where Google may use your text to improve its products."
    : "Under Anthropic’s commercial terms, API data isn’t used to train models by default.";
}
