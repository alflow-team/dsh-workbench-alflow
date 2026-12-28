# Third-Party Notices

`dsh-workbench-alflow` 把下列第三方包打包进宿主入口 `dsh/server.js`（由 `scripts/build.mjs` 用 esbuild 生成）。
它们全部是 MIT 许可，许可全文在 `licenses/` 目录里随包分发。

| Package | Version | License | Copyright | License text |
|---|---|---|---|---|
| `@deepseek-ai/cordis` | 4.0.5 | MIT | Copyright (c) 2021-present Shigma | `licenses/cordis-LICENSE.txt` |
| `@deepseek-ai/dsh-brand` | 0.2.0-rc.2 | MIT | Copyright (c) 2026 DeepSeek | `licenses/dsh-brand-LICENSE.txt` |
| `@deepseek-ai/dsh-llm` | 0.2.0-rc.2 | MIT | Copyright (c) 2026 DeepSeek | `licenses/dsh-llm-LICENSE.txt` |
| `@deepseek-ai/dsh-sandbox` | 0.2.0-rc.2 | MIT | Copyright (c) 2026 DeepSeek | `licenses/dsh-sandbox-LICENSE.txt` |
| `@deepseek-ai/dsh-scope` | 0.2.0-rc.2 | MIT | Copyright (c) 2026 DeepSeek | `licenses/dsh-scope-LICENSE.txt` |
| `@deepseek-ai/dsh-timeout` | 0.2.0-rc.2 | MIT | Copyright (c) 2026 DeepSeek | `licenses/dsh-timeout-LICENSE.txt` |
| `@deepseek-ai/dsh-tools` | 0.2.0-rc.2 | MIT | Copyright (c) 2026 DeepSeek | `licenses/dsh-tools-LICENSE.txt` |
| `@deepseek-ai/dsh-typert-protocol` | 0.2.0-rc.2 | MIT | Copyright (c) 2026 DeepSeek | `licenses/dsh-typert-protocol-LICENSE.txt` |
| `@deepseek-ai/dsh-util-crypto` | 0.2.0-rc.2 | MIT | Copyright (c) 2026 DeepSeek | `licenses/dsh-util-crypto-LICENSE.txt` |
| `@deepseek-ai/dsh-util-values` | 0.2.0-rc.2 | MIT | Copyright (c) 2026 DeepSeek | `licenses/dsh-util-values-LICENSE.txt` |

## 说明

- 版本号以 `package-lock.json` 为准；`scripts/check-third-party-notices.mjs` 会用 esbuild `metafile` 重新构建一次，
  把**实际被内联进 `dsh/server.js` 的包集合**与上表逐一比对，缺项 / 多项即失败。
- 客户端产物 `lib/client.js` 把 `react` / `react-dom` 保持为 external（由宿主在运行时提供），且构建时 `legalComments: "none"`，
  **不含第三方代码**，因此不在上表里。
- 运行时依赖 `@deepseek-ai/schemastery` 在宿主入口里保持 external，由 DSH 运行环境解析，同样不随本包分发。
- 开发依赖（TypeScript / esbuild / vitest / React 类型等）只在构建与测试时使用，不随产物分发，不约束本项目许可证。

## 本项目

`dsh-workbench-alflow` 本身以 MIT 许可发布，版权声明见 `LICENSE`。
