# CodeMentor

CodeMentor 是一个本地优先、Git 原生的 TypeScript 代码理解与演进工作台，帮你回答两个核心问题：谁调用了这段代码，以及版本演进后之前记下的哪条业务规则需要重读？工作台从本机干净的 Git 提交建立快照，支持 1–3 层跨包调用图探索、测试代码过滤、行内/并排 Diff 与全宽阅读、以及带版本源码证据绑定的个人工程主张与变更召回。

## 启动工作台

在 macOS 上先准备 Git、uv、本机 Python 3.12、Node.js `>=24.22.1 <25` 和 pnpm `12.10.1`。进入 CodeMentor 源码根目录运行：

```sh
./scripts/start
```

看到 `CodeMentor running on http://127.0.0.1:…` 和 `Application startup complete` 后，用浏览器打开终端打印的地址。默认端口为 8765。按 **Ctrl-C** 停止，再运行同一命令即可读回快照。默认数据保存在 `~/.codementor`，也可用 `--data-dir DIR` 指定目录，或设置 `CODEMENTOR_DATA_DIR`。重启时沿用同一目录。端口占用时加 `--port 0`，打开新输出的地址。

首次准备可能需要联网下载 CodeMentor 的锁定依赖。运行 `./scripts/start --check` 可以离线检查工具版本和构建状态。缓存齐全时用 `UV_OFFLINE=1 ./scripts/start` 离线准备。准备完成后可断网重启、导入和审阅。导入真实项目时，请先自行备好目标项目的 TypeScript 依赖，然后输入其干净 Git 仓库的绝对路径。

## 用两个提交走一遍

下面的命令创建演示专用临时数据目录和一个独立的双包 Git 仓库。先停止前面的服务，再在同一个终端执行：

```sh
TRIAL=$(mktemp -d)
./scripts/demo prepare "$TRIAL/delivery-demo"
./scripts/start --data-dir "$TRIAL/demo_test" --port 0
```

1. 打开打印的工作台地址，将准备脚本输出的**第一版仓库路径**填入导入框。进入 Explore，搜索 `deliveryFee`。在跨包调用图中选 `orderTotal → deliveryFee` 的调用点，源码定位到 `packages/checkout/order.ts` 第 4 行。
2. 选回 `deliveryFee` 的声明。打开 Knowledge，新建“配送费”单元，填写主张“订单小计达到 50 时免配送费”，以直接实现绑定当前符号，保存。在“审阅与召回”选中该项并确认审阅，建立第一版基线。
3. 在另一终端执行准备脚本打印的**第二版切换命令**，在工作台手动刷新仓库。进入 Changes 选择第一版和第二版，打开 `deliveryFee` 的双侧源码，比较阈值 50 和 75。
4. 在 Knowledge 召回中打开这条主张的变更理由，检查新证据。若要记录新规则，手动修订主张并单独审阅。

演示录屏将在公开位置确认后补入。实现细节见[架构导读](docs/architecture.md)。

## 导入资源与平台

macOS 默认最多并行分析两个 Program。进程树 RSS 采样达到 3584 MiB 后降为单槽，达到 4608 MiB 后中止本次导入并保留旧快照。这是采样护栏，采样间隔内内存仍可能增长。遇到内存压力，可以停止服务，在同一数据目录用 `./scripts/start --analyzer-jobs 1` 重启后手动重试。非 macOS 使用单槽；本版启动与恢复的验证平台为 macOS。

## 在终端查询快照

完成上述准备后，在 CodeMentor 根目录执行。用实际仓库路径替换 `REPO`，根据返回结果填写后续命令中的 ID。使用演示库时，把 `CODEMENTOR_DATA_DIR` 设为前面使用的 `"$TRIAL/demo_test"`。

```sh
.venv/bin/codementor --json import "$REPO"
.venv/bin/codementor repos
.venv/bin/codementor history "$REPO_ID"
.venv/bin/codementor search "$SNAPSHOT_ID" "$SYMBOL_NAME"
.venv/bin/codementor graph "$SNAPSHOT_ID" "$SYMBOL_ID" --direction in --cross-package
.venv/bin/codementor compare "$REPO_ID" "$BASE_SNAPSHOT_ID" "$HEAD_SNAPSHOT_ID" --list symbols
.venv/bin/codementor impact "$REPO_ID" "$BASE_SNAPSHOT_ID" "$HEAD_SNAPSHOT_ID" "$CHANGE_ID" --depth 2
.venv/bin/codementor knowledge recall "$REPO_ID" "$HEAD_SNAPSHOT_ID" --base "$BASE_SNAPSHOT_ID"
.venv/bin/codementor source "$SNAPSHOT_ID" "$EVIDENCE_ID"
.venv/bin/codementor serve --host 127.0.0.1 --port 8765
```

HTTP 接口位于 `/api/v1`，本机服务的 `/docs` 提供 OpenAPI 文档。以同源 `Origin` 和 JSON 正文 `{"path":"<仓库绝对路径>"}` 请求 `POST /api/v1/imports`，从响应的 `Location` 查询进度。CLI 和 HTTP 导入共用仓库锁。使用本地 Vite 开发代理时，给底层 `serve` 加 `--dev-origin http://127.0.0.1:5173`。

## 可选 AI 能力配置

以上所有核心功能均在本机离线运行，无需 API Key。如需启用 AI 入口说明、变更语义复核或只读调查 Agent：

1. 启动 `./scripts/start` 后，点击工作台顶栏右上角的 **「AI 配置」**；
2. 填入 DeepSeek API Key、选择模型（默认 `deepseek-flash`，可切换其他 DeepSeek 模型）并打开所需开关，点击保存立即生效，无需重启；
3. 本地配置保存在数据目录 `<data-dir>/ai_config.json`（`0600` 权限，绝不写入目标仓库），也兼容环境变量 `DEEPSEEK_API_KEY` 与 `DEEPSEEK_MODEL`。每次模型外发前均会展示预览并由你确认，保存主张与推进审阅由你决定。
