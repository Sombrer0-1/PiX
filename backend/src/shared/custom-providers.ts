import type { CustomProviderConfig, FetchedProviderModel } from "./protocol.js";
export { SENTINEL, type CustomApi, type CustomModelConfig, type CustomProviderConfig, type FetchedProviderModel } from "./protocol.js";

export interface ModelsJson {
  providers: Record<string, CustomProviderConfig>;
}

/**
 * Result of the fetch_provider_models RPC command. Failure carries a
 * user-facing (Chinese) error; the apiKey never appears in it.
 */
export type FetchProviderModelsResult =
  | { success: true; models: FetchedProviderModel[] }
  | { success: false; error: string };
