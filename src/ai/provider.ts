import type { z } from "zod";
import { UserError } from "../errors.js";

export class ProviderError extends UserError {}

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
