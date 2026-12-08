# Third-Party Notices (`web/`)

This frontend workbench directly depends on the following pinned open-source packages (see `web/package.json` and `web/pnpm-lock.yaml`):

- **elkjs** (`0.12.2`): Dual-licensed under `EPL-2.0 OR GPL-3.0-or-later`. CodeMentor elects the **Eclipse Public License 2.0 (EPL-2.0)** and uses the unmodified upstream npm distribution (`https://github.com/kieler/elkjs`). Full license text is preserved in `node_modules/elkjs/LICENSE.md`.
- **@xyflow/react** (`13.0.3`): MIT (`https://github.com/xyflow/xyflow`).
- **monaco-editor** (`0.58.0`): MIT (`https://github.com/microsoft/monaco-editor`).
- **@tanstack/react-query** (`5.108.4`): MIT (`https://github.com/TanStack/query`).
- **react** / **react-dom** (`19.3.1`): MIT (`https://github.com/facebook/react`).
- **tailwindcss** / **@tailwindcss/vite** (`4.3.5`): MIT (`https://github.com/tailwindlabs/tailwindcss`).
- **vite** (`8.4.1`) & **@vitejs/plugin-react** (`6.3.1`): MIT (`https://github.com/vitejs/vite`).
- **typescript** (`5.9.3`): Apache-2.0 (`https://github.com/microsoft/TypeScript`).
- **playwright-core** (`1.65.2`, dev/verification only): Apache-2.0 (`https://github.com/microsoft/playwright`).

Design references: React Flow official layouting docs (`https://reactflow.dev/learn/layouting/layouting`) and Understand Anything Dashboard (`Egonex-AI/Understand-Anything`, MIT, commit `b232f356446295e4eaa05b9b285e08ce5cd5e8a0`) were consulted for graph selection coupling and worker-based layout patterns; all code in `web/src/` is authored specifically for CodeMentor's local snapshot contracts.
