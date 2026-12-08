import { ApiError } from "./client.ts";

export const RESOURCE_BUSY_CODE = "RESOURCE_BUSY";
export const RESOURCE_BUSY_MESSAGE = "资源占用，可重试";

export function isResourceBusyError(error: unknown): boolean {
  return (
    error instanceof ApiError &&
    error.status === 429 &&
    error.code === RESOURCE_BUSY_CODE
  );
}

export function shouldRetryQueryError(failureCount: number, error: Error): boolean {
  if (isResourceBusyError(error)) {
    return false;
  }
  if (error instanceof ApiError && error.status >= 400 && error.status < 500) {
    return false;
  }
  return failureCount < 1;
}

export function importRecoveryHint(code: string | null | undefined): string | null {
  switch (code) {
    case "DIRTY_TREE":
      return "请先处理目标仓库的未提交改动（提交、暂存清理或还原）后重试导入。";
    case "INPUT_BOUNDARY":
      return "请检查目标仓库路径、tsconfig 配置及软链接归属，并确认数据目录位于目标仓库外部。";
    case "IMPORT_MEMORY_LIMIT":
      return "旧正式快照仍可阅读。请停止当前服务，使用同一数据目录运行 ./scripts/start --analyzer-jobs 1 后重新导入。";
    case "INVALID_REPO":
      return "请确认输入的是本机已初始化且包含已提交 HEAD 的干净 Git 仓库绝对路径。";
    default:
      return null;
  }
}
