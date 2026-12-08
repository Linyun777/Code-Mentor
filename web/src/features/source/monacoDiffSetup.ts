import "monaco-editor/editor/browser/widget/diffEditor/diffEditor.contribution";
import { ensureMonacoSetup, type MonacoNamespace } from "./monacoSetup";

export function ensureMonacoDiffSetup(): MonacoNamespace {
  return ensureMonacoSetup();
}
