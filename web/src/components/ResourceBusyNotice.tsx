import { RESOURCE_BUSY_CODE, RESOURCE_BUSY_MESSAGE } from "../api/resourceBusy";

export interface ResourceBusyNoticeProps {
  onRetry?: () => void;
  retrying?: boolean;
  detail?: string;
  compact?: boolean;
}

export function ResourceBusyNotice({
  onRetry,
  retrying = false,
  detail,
  compact = false,
}: ResourceBusyNoticeProps) {
  return (
    <div
      data-testid="resource-busy-notice"
      data-error-code={RESOURCE_BUSY_CODE}
      className={`rounded-md border border-warn-border bg-warn-tint text-ink ${
        compact ? "px-2.5 py-1.5 text-[11px] space-y-1" : "px-3 py-2 text-xs space-y-1.5"
      }`}
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-1.5">
          <span className="h-1.5 w-1.5 shrink-0 rounded-full bg-warn" />
          <span className="font-mono font-semibold text-warn cm-tabular">
            429 {RESOURCE_BUSY_CODE}
          </span>
          <span className="font-medium text-ink">{RESOURCE_BUSY_MESSAGE}</span>
        </div>
        {onRetry && (
          <button
            type="button"
            data-testid="resource-busy-retry-btn"
            disabled={retrying}
            onClick={onRetry}
            className="cm-pressable shrink-0 rounded border border-hairline-strong bg-surface px-2.5 py-0.5 text-[11px] font-medium text-ink hover:border-accent hover:text-accent disabled:opacity-45"
          >
            {retrying ? "重试中..." : "重试"}
          </button>
        )}
      </div>
      {detail && <div className="text-[11px] text-muted">{detail}</div>}
    </div>
  );
}
