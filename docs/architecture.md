# CodeMentor 架构导读

从工作台点击一个调用点时，浏览器带着快照 ID 和证据 ID 查询 SQLite 中保存的源码与范围。即使工作区后来切到了另一版，读到的仍是建立该快照时保存的证据。

```mermaid
flowchart TD
    Git["本地 Git 仓库 · 干净的已提交 HEAD 与已备依赖"]
    Core["Python Core · 校验边界、锁定输入、规划 Program"]
    TS["Node Analyzer · 按 tsconfig 建立 TS Program"]
    Publish["Python Core · 验证事实、复核输入、事务发布"]
    DB[("SQLite · 快照、源码、证据与审阅历史")]
    API["本机 FastAPI · 按版本查询、比较与确定性召回"]
    UI["浏览器 · Explore / Changes / Knowledge"]
    Send["可选外发 · 精确预览或实验调查作用域确认"]
    AI["获准的模型服务"]
    Review["用户核对证据、保存主张、确认审阅"]
    Git -->|只读| Core --> TS -->|结构化分析结果| Publish --> DB
    DB --> API --> UI
    UI --> Review -->|校验版本和基线| DB
    UI --> Send --> AI -->|校验证据引用后展示候选| UI
```

## 跟随一次导入读源码

1. **输入。** CLI 和 HTTP 共用导入流程。Core 确认 Git 根、已提交的 HEAD、工作区状态及配置和链接的归属。目标仓的依赖由使用者准备，分析器只读取文件。[repository.py](../backend/src/codementor/repository.py) · [importer.py](../backend/src/codementor/importer.py)
2. **提取。** Python 启动工具侧 Node 子进程。Analyzer 读取 tsconfig，使用 TypeScript Compiler API 提取声明、调用、观察和源码范围。工具协议与提取逻辑分开，可沿一个调用点追到证据 ID。[analyzer.py](../backend/src/codementor/analyzer.py) · [config.ts](../analyzer/src/config.ts) · [extract.ts](../analyzer/src/extract.ts)
3. **发布。** Core 检查协议、路径和范围，按 Program 接收分析事实，按内容哈希复用源码。成功复核输入后在事务中发布新快照、切换当前版本。失败或取消时继续提供原正式快照。[ingest.py](../backend/src/codementor/ingest.py) · [store.py](../backend/src/codementor/store.py)
4. **阅读和比较。** FastAPI 按快照查询图、声明、调用点及源码。比较服务对已发布版本中的符号与关系做匹配，返回带新旧证据的变化项。React 工作台按需加载图、布局 Worker 和源码编辑器。[api.py](../backend/src/codementor/api.py) · [comparison.py](../backend/src/codementor/comparison.py) · [Workbench.tsx](../web/src/app/Workbench.tsx)
5. **召回与审阅。** 主张绑定特定版本的证据。实现、契约或关系发生变化时，召回结果给出理由和对应位置，用户决定是否修订主张或推进审阅基线。保存前检查版本，避免旧页面覆盖新审阅。[knowledge_recall.py](../backend/src/codementor/knowledge_recall.py) · [knowledge.py](../backend/src/codementor/knowledge.py)
6. **可选外发。** 语义复核要求用户确认外发预览，多步调查要求确认作用域和预算。Python 校验模型返回的证据引用。模型可以提出候选，写入正式主张和审阅记录由用户触发。[semantic.py](../backend/src/codementor/semantic.py) · [investigation_policy.py](../backend/src/codementor/investigation_policy.py) · [investigation_candidates.py](../backend/src/codementor/investigation_candidates.py)

## 读结果时要留意什么

- 分析范围为 TS/TSX 与可静态解析的关系。动态分派可能只留下未解析观察。跨版本符号映射含歧义时会显示证据不足。
- 导入由用户手动发起。每份正式快照来自干净提交的全量程序分析。比较需要两个已经导入的版本。受限证据只提供允许展示的引用信息。
- macOS 默认最多双槽。进程树 RSS 采样达到 3584 MiB 后，后续调度降至单槽；达到 4608 MiB 后中止导入，保留旧快照。两个阈值都是采样护栏，实际峰值可在采样间隔内越过阈值。非 macOS 使用单槽。工作台面向本机单用户，前台服务只监听回环地址。[resources.py](../backend/src/codementor/resources.py) · [cli.py](../backend/src/codementor/cli.py)
