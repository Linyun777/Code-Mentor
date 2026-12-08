import { useQueryClient } from "@tanstack/react-query";
import { useEffect, useRef, useState, type FormEvent } from "react";
import { ApiError, updateAiSettings } from "../../api/client";
import { queryKeys, useAiSettingsQuery } from "../../api/queries";
import type { AiSettingsResponse } from "../../api/types";
import {
  buildUpdateAiSettingsPayload,
  formatApiKeySourceLabel,
  formatProviderName,
  PRESET_AI_MODELS,
} from "./aiSettingsModel";

export interface AiSettingsDialogProps {
  open: boolean;
  onClose: () => void;
  onSaved?: (settings: AiSettingsResponse) => void;
}

export function AiSettingsDialog({ open, onClose, onSaved }: AiSettingsDialogProps) {
  const queryClient = useQueryClient();
  const settingsQuery = useAiSettingsQuery();
  const { data: settings, refetch } = settingsQuery;

  const [semanticEnabled, setSemanticEnabled] = useState(false);
  const [investigationsEnabled, setInvestigationsEnabled] = useState(false);
  const [model, setModel] = useState("deepseek-flash");
  const [apiKey, setApiKey] = useState("");
  const [dirty, setDirty] = useState(false);

  const [saving, setSaving] = useState(false);
  const [clearingKey, setClearingKey] = useState(false);
  const [saveNotice, setSaveNotice] = useState<string | null>(null);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);

  const wasOpenRef = useRef(false);

  useEffect(() => {
    const justOpened = open && !wasOpenRef.current;
    wasOpenRef.current = open;
    if (!justOpened) return;

    setApiKey("");
    setSaveNotice(null);
    setErrorMessage(null);
    setDirty(false);
    void refetch();
  }, [open, refetch]);

  useEffect(() => {
    if (!open || dirty || !settings) return;
    setSemanticEnabled(settings.semanticEnabled);
    setInvestigationsEnabled(settings.investigationsEnabled);
    setModel(settings.model);
  }, [open, dirty, settings]);

  if (!open) return null;

  const applySavedSettings = (updated: AiSettingsResponse, notice: string) => {
    queryClient.setQueryData(queryKeys.aiSettings(), updated);
    void queryClient.invalidateQueries({ queryKey: ["knowledge"] });
    setSemanticEnabled(updated.semanticEnabled);
    setInvestigationsEnabled(updated.investigationsEnabled);
    setModel(updated.model);
    setApiKey("");
    setDirty(false);
    setErrorMessage(null);
    setSaveNotice(notice);
    onSaved?.(updated);
  };

  const handleSubmit = async (event: FormEvent) => {
    event.preventDefault();
    if (!model.trim()) {
      setErrorMessage("请输入模型名称");
      return;
    }
    setSaving(true);
    setErrorMessage(null);
    setSaveNotice(null);
    try {
      const payload = buildUpdateAiSettingsPayload({
        semanticEnabled,
        investigationsEnabled,
        model,
        apiKey,
      });
      const updated = await updateAiSettings(payload);
      applySavedSettings(updated, "已保存，立即生效");
    } catch (error) {
      setErrorMessage(
        error instanceof ApiError || error instanceof Error ? error.message : "保存 AI 配置失败",
      );
    } finally {
      setSaving(false);
    }
  };

  const handleClearApiKey = async () => {
    setClearingKey(true);
    setErrorMessage(null);
    setSaveNotice(null);
    try {
      const updated = await updateAiSettings({ clearApiKey: true });
      applySavedSettings(updated, "已保存，立即生效");
    } catch (error) {
      setErrorMessage(
        error instanceof ApiError || error instanceof Error ? error.message : "清除本地 Key 失败",
      );
    } finally {
      setClearingKey(false);
    }
  };

  const busy = saving || clearingKey;
  const providerDisplay = settings
    ? `${formatProviderName(settings.provider)} · ${settings.baseUrl}`
    : "DeepSeek · https://api.deepseek.com";

  return (
    <div
      data-testid="ai-settings-backdrop"
      onClick={(event) => {
        if (event.target === event.currentTarget) {
          onClose();
        }
      }}
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/45 p-4 backdrop-blur-[2px]"
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-labelledby="ai-settings-title"
        data-testid="ai-settings-dialog"
        className="cm-panel-enter cm-shadow-float cm-optical-top w-full max-w-md rounded-xl border border-hairline-strong bg-surface text-ink"
      >
        {/* Header */}
        <div className="flex items-center justify-between gap-2 border-b border-hairline px-4 py-3">
          <h2 id="ai-settings-title" className="text-sm font-semibold tracking-tight text-ink">
            AI 配置
          </h2>
          <button
            type="button"
            data-testid="ai-settings-close-btn"
            aria-label="关闭 AI 配置"
            onClick={onClose}
            className="cm-pressable rounded-md border border-hairline-strong bg-stage px-2 py-0.5 text-[11px] text-muted hover:text-ink"
          >
            关闭
          </button>
        </div>

        {/* Body */}
        {settingsQuery.isLoading && !settings ? (
          <div className="px-4 py-8 text-center text-xs text-muted">正在加载 AI 配置...</div>
        ) : settingsQuery.isError && !settings ? (
          <div className="space-y-3 p-4 text-xs">
            <div className="rounded-md border border-danger-border bg-danger-tint px-3 py-2 text-danger">
              {settingsQuery.error instanceof Error
                ? settingsQuery.error.message
                : "加载 AI 配置失败"}
            </div>
            <div className="flex justify-end gap-2">
              <button
                type="button"
                onClick={onClose}
                className="cm-pressable rounded-md border border-hairline-strong bg-stage px-3 py-1.5 text-xs text-muted hover:text-ink"
              >
                取消
              </button>
              <button
                type="button"
                onClick={() => void settingsQuery.refetch()}
                className="cm-pressable rounded-md bg-accent px-3 py-1.5 text-xs font-medium text-white hover:bg-accent-hover"
              >
                重试
              </button>
            </div>
          </div>
        ) : (
          <form onSubmit={(e) => void handleSubmit(e)} className="space-y-4 p-4 text-xs">
            {/* Missing LLM SDK Warning */}
            {settings && settings.llmSdkInstalled === false && (
              <div
                data-testid="ai-sdk-missing-warning"
                className="rounded-lg border border-warn-border bg-warn-tint px-3 py-2 text-[11px] font-medium text-warn"
              >
                未检测到 llm 依赖，请运行 <code className="font-mono">./scripts/start</code> 或{" "}
                <code className="font-mono">uv sync --extra llm</code>
              </div>
            )}

            {/* 1. Feature Toggles */}
            <fieldset className="space-y-2">
              <legend className="text-[11px] font-medium text-muted">功能开关</legend>
              <div className="space-y-1.5 rounded-lg border border-hairline bg-stage p-2.5">
                <label className="flex cursor-pointer items-center justify-between gap-2 py-0.5">
                  <span className="text-xs text-ink">AI 语义说明与变更复核</span>
                  <input
                    type="checkbox"
                    data-testid="ai-semantic-toggle"
                    checked={semanticEnabled}
                    disabled={busy}
                    onChange={(e) => {
                      setSemanticEnabled(e.target.checked);
                      setDirty(true);
                      setSaveNotice(null);
                    }}
                    className="cm-checkbox"
                  />
                </label>
                <div className="border-t border-hairline" />
                <label className="flex cursor-pointer items-center justify-between gap-2 py-0.5">
                  <span className="text-xs text-ink">AI 调查 Agent</span>
                  <input
                    type="checkbox"
                    data-testid="ai-investigations-toggle"
                    checked={investigationsEnabled}
                    disabled={busy}
                    onChange={(e) => {
                      setInvestigationsEnabled(e.target.checked);
                      setDirty(true);
                      setSaveNotice(null);
                    }}
                    className="cm-checkbox"
                  />
                </label>
              </div>
            </fieldset>

            {/* 2. Provider & Model */}
            <div className="space-y-2">
              <div className="flex items-center justify-between gap-2">
                <label htmlFor="ai-model-input" className="text-[11px] font-medium text-muted">
                  供应商与模型
                </label>
                <span className="truncate font-mono text-[10px] text-faint">{providerDisplay}</span>
              </div>
              <input
                id="ai-model-input"
                type="text"
                data-testid="ai-model-input"
                value={model}
                disabled={busy}
                onChange={(e) => {
                  setModel(e.target.value);
                  setDirty(true);
                  setSaveNotice(null);
                }}
                placeholder="deepseek-flash"
                className="w-full rounded-md border border-hairline-strong bg-stage px-2.5 py-1.5 font-mono text-xs text-ink placeholder:text-faint"
              />
              <div className="flex flex-wrap gap-1.5">
                {PRESET_AI_MODELS.map((preset) => {
                  const selected = model.trim() === preset;
                  return (
                    <button
                      key={preset}
                      type="button"
                      data-testid={`ai-model-chip-${preset}`}
                      disabled={busy}
                      onClick={() => {
                        setModel(preset);
                        setDirty(true);
                        setSaveNotice(null);
                      }}
                      className={`cm-pressable rounded-md border px-2 py-0.5 font-mono text-[10px] ${
                        selected
                          ? "border-accent-border bg-accent-tint text-accent font-medium"
                          : "border-hairline-strong bg-stage text-muted hover:text-ink"
                      }`}
                    >
                      {preset}
                    </button>
                  );
                })}
              </div>
            </div>

            {/* 3. API Key */}
            <div className="space-y-2">
              <div className="flex items-center justify-between gap-2">
                <label htmlFor="ai-apikey-input" className="text-[11px] font-medium text-muted">
                  API Key
                </label>
                <div
                  data-testid="ai-apikey-status"
                  className="flex items-center gap-1.5 text-[11px]"
                >
                  {settings?.hasApiKey ? (
                    <>
                      <span className="font-mono text-ink">
                        已配置 {settings.maskedApiKey ?? "****"}
                      </span>
                      <span className="rounded border border-hairline-strong bg-stage px-1.5 py-0.25 text-[10px] text-muted">
                        {formatApiKeySourceLabel(settings.apiKeySource)}
                      </span>
                    </>
                  ) : (
                    <span className="text-faint">未配置</span>
                  )}
                </div>
              </div>
              <div className="flex items-center gap-2">
                <input
                  id="ai-apikey-input"
                  type="password"
                  autoComplete="off"
                  spellCheck={false}
                  data-testid="ai-apikey-input"
                  value={apiKey}
                  disabled={busy}
                  onChange={(e) => {
                    setApiKey(e.target.value);
                    setDirty(true);
                    setSaveNotice(null);
                  }}
                  placeholder={
                    settings?.hasApiKey
                      ? "留空保持当前 Key，输入新 Key 覆盖"
                      : "输入 DeepSeek API Key (sk-...)"
                  }
                  className="min-w-0 flex-1 rounded-md border border-hairline-strong bg-stage px-2.5 py-1.5 font-mono text-xs text-ink placeholder:font-sans placeholder:text-faint"
                />
                {settings?.apiKeySource === "config" && (
                  <button
                    type="button"
                    data-testid="ai-clear-apikey-btn"
                    disabled={busy}
                    onClick={() => void handleClearApiKey()}
                    className="cm-pressable shrink-0 rounded-md border border-danger-border bg-danger-tint px-2.5 py-1.5 text-[11px] font-medium text-danger hover:opacity-90 disabled:opacity-40"
                  >
                    {clearingKey ? "清除中..." : "清除本地 Key"}
                  </button>
                )}
              </div>
            </div>

            {/* Feedback Banners */}
            {errorMessage && (
              <div
                data-testid="ai-settings-error"
                className="rounded-md border border-danger-border bg-danger-tint px-2.5 py-1.5 text-[11px] text-danger"
              >
                {errorMessage}
              </div>
            )}
            {saveNotice && (
              <div
                data-testid="ai-settings-save-success"
                className="rounded-md border border-ok-border bg-ok-tint px-2.5 py-1.5 text-[11px] font-medium text-ok"
              >
                {saveNotice}
              </div>
            )}

            {/* Footer Actions */}
            <div className="flex items-center justify-end gap-2 border-t border-hairline pt-3">
              <button
                type="button"
                data-testid="ai-settings-cancel-btn"
                onClick={onClose}
                className="cm-pressable rounded-md border border-hairline-strong bg-stage px-3 py-1.5 text-xs text-muted hover:text-ink"
              >
                取消
              </button>
              <button
                type="submit"
                data-testid="ai-settings-save-btn"
                disabled={busy || !model.trim()}
                className="cm-pressable rounded-md bg-accent px-3.5 py-1.5 text-xs font-medium text-white hover:bg-accent-hover disabled:opacity-40"
              >
                {saving ? "保存中..." : "保存"}
              </button>
            </div>
          </form>
        )}
      </div>
    </div>
  );
}
