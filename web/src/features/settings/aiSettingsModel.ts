import type {
  AiApiKeySource,
  AiSettingsResponse,
  InvestigationPreviewResponse,
  SemanticPreviewResponse,
  UpdateAiSettingsRequest,
} from "../../api/types.ts";

export const PRESET_AI_MODELS = [
  "deepseek-flash",
  "deepseek-chat",
  "deepseek-reasoner",
] as const;

export interface AiSettingsDraft {
  semanticEnabled: boolean;
  investigationsEnabled: boolean;
  model: string;
  apiKey: string;
}

export function isAiFeatureActive(
  settings:
    | Pick<
        AiSettingsResponse,
        "semanticEnabled" | "investigationsEnabled" | "hasApiKey" | "llmSdkInstalled"
      >
    | null
    | undefined,
): boolean {
  if (!settings) return false;
  return (
    (settings.semanticEnabled || settings.investigationsEnabled) &&
    settings.hasApiKey &&
    settings.llmSdkInstalled
  );
}

export function formatProviderName(provider: string): string {
  if (provider.toLowerCase() === "deepseek") return "DeepSeek";
  return provider;
}

export function formatApiKeySourceLabel(source: AiApiKeySource): string {
  switch (source) {
    case "config":
      return "本地配置";
    case "env":
      return "环境变量";
    case "none":
      return "未配置";
  }
}

export function formatDailyLimit(
  dailyLimit: number | null | undefined,
  suffix = " 次/UTC日",
): string {
  if (typeof dailyLimit !== "number" || !Number.isFinite(dailyLimit)) {
    return "不限";
  }
  return `${dailyLimit}${suffix}`;
}

export function buildUpdateAiSettingsPayload(draft: AiSettingsDraft): UpdateAiSettingsRequest {
  const payload: UpdateAiSettingsRequest = {
    semanticEnabled: draft.semanticEnabled,
    investigationsEnabled: draft.investigationsEnabled,
  };
  const trimmedModel = draft.model.trim();
  if (trimmedModel) {
    payload.model = trimmedModel;
  }
  const trimmedKey = draft.apiKey.trim();
  if (trimmedKey) {
    payload.apiKey = trimmedKey;
  }
  return payload;
}

export function shouldShowSemanticAiSettingsLink(
  preview: Pick<SemanticPreviewResponse, "disposition" | "reason">,
): boolean {
  return (
    preview.disposition === "local_only" &&
    (preview.reason === "disabled" || preview.reason === "not_configured")
  );
}

export function shouldShowInvestigationAiSettingsLink(
  preview: Pick<InvestigationPreviewResponse, "provider" | "localOnlyReason">,
): boolean {
  return preview.provider === "local" && Boolean(preview.localOnlyReason);
}
