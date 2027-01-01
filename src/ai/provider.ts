import type { z } from "zod";
import { UserError } from "../errors.js";
import { promptTokens, type Budget } from "./pricing.js";

export class ProviderError extends UserError {
  constructor(message: string, readonly usage?: TokenUsage) {
    super(message);
  }
}

export interface StructuredRequest<T> {
  system: string;
  prompt: string;
  schema: z.ZodType<T>;
  schemaName: string;
  maxOutputTokens: number;
  /** Number of requested suites sharing the output budget during generation. */
  targetCount?: number;
}

export interface TokenUsage {
  inputTokens: number;
  outputTokens: number;
}

export interface StructuredResponse<T> {
  data: T;
  model: string;
  usage: TokenUsage;
}

export type GenerationMode = "fast" | "quality";

/** A model that returns JSON validated against a Zod schema. Implement this to add a provider. */
export interface LLMProvider {
  readonly generationMode?: GenerationMode;
  readonly name: string;
  readonly model: string;
  generateStructured<T>(request: StructuredRequest<T>): Promise<StructuredResponse<T>>;
}

/** Account for the raw request even when its output cannot be used. */
export async function requestStructured<T>(provider: LLMProvider, budget: Budget | undefined,
  request: StructuredRequest<T>): Promise<StructuredResponse<T>> {
  try {
    const response = await provider.generateStructured(request);
    budget?.add(response.usage);
    return response;
  } catch (error) {
    if (error instanceof ProviderError && error.usage) budget?.add(error.usage);
    else budget?.reserve({ inputTokens: promptTokens(request.system, request.prompt), outputTokens: request.maxOutputTokens });
    throw error;
  }
}
