import OpenAI from "openai";
import { zodTextFormat } from "openai/helpers/zod";
import { ProviderError, type GenerationMode, type LLMProvider, type StructuredRequest, type StructuredResponse } from "./provider.js";

export const DEFAULT_OPENAI_MODEL = "gpt-6-luna";

const MODE_MODELS: readonly string[] = [DEFAULT_OPENAI_MODEL, "gpt-5.4-mini"];

export class OpenAIProvider implements LLMProvider {
  readonly name = "openai";
  private readonly client: OpenAI;
  readonly generationMode?: GenerationMode;

  constructor(
    readonly model: string = DEFAULT_OPENAI_MODEL,
    apiKey: string | undefined = process.env.OPENAI_API_KEY,
    mode?: GenerationMode,
  ) {
    if (mode && !MODE_MODELS.includes(model)) {
      throw new ProviderError("Generation modes require an OpenAI model from " + MODE_MODELS.join(", ") + ".");
    }
    if (MODE_MODELS.includes(model)) this.generationMode = mode ?? "quality";
    if (!apiKey) {
      throw new ProviderError(
        "OPENAI_API_KEY is not set. Create a key at https://platform.openai.com/api-keys and set it as an environment variable.",
      );
    }
    // Retries would bill a request the spending limit only approved once.
    this.client = new OpenAI({ apiKey, timeout: 120_000, maxRetries: 0 });
  }

  async generateStructured<T>(request: StructuredRequest<T>): Promise<StructuredResponse<T>> {
    let response;
    try {
      const checkExpectations = this.generationMode !== undefined && request.schemaName === "assertloom_tests";
      // Reasoning tokens share the output limit with every generated suite.
      const effort = this.generationMode === "fast" ? "none" : (request.targetCount ?? 1) > 4 ? "low" : "medium";
      response = await this.client.responses.create({
        model: this.model,
        // Keep repairs, syntax retries and other models on their provider defaults.
        ...(checkExpectations ? { reasoning: { effort } } : {}),
        input: [
          { role: "system", content: request.system },
          { role: "user", content: request.prompt },
        ],
        text: { format: zodTextFormat(request.schema, request.schemaName) },
        max_output_tokens: request.maxOutputTokens,
        store: false,
      }, checkExpectations ? { timeout: 300_000 } : undefined);
    } catch (error) {
      if (error instanceof OpenAI.APIError) {
        throw new ProviderError(`OpenAI request failed (${error.status ?? "no status"}): ${error.message}`);
      }
      throw new ProviderError(`OpenAI request failed: ${(error as Error).message}`);
    }

    const usage = response.usage && {
      inputTokens: response.usage.input_tokens ?? 0,
      outputTokens: response.usage.output_tokens ?? 0,
    };
    if (response.status === "incomplete") {
      throw new ProviderError(`OpenAI response was cut off (${response.incomplete_details?.reason ?? "unknown reason"}).`, usage);
    }
    // Parse only after reading usage, including truncated or malformed responses.
    let output: unknown;
    try {
      output = JSON.parse(response.output_text);
    } catch {
      throw new ProviderError("OpenAI returned no structured output (the model may have refused the request).", usage);
    }
    const parsed = request.schema.safeParse(output);
    if (!parsed.success) {
      throw new ProviderError(`OpenAI returned output that does not match the ${request.schemaName} schema: ${parsed.error.message}`, usage);
    }

    return {
      data: parsed.data,
      model: response.model,
      usage: usage ?? { inputTokens: 0, outputTokens: 0 },
    };
  }
}
