# Contributing

本仓库是**只读镜像**：内容由私有仓库通过导出脚本自动生成。

- ✅ 可以：提 issue（缺陷 / 提问）
- ❌ 不接受外部 PR：任何 PR 都会被关闭，改动请以 issue 形式描述

## 提交有效 issue

请在 issue 里写清：

1. 插件版本（AlFlow 面板「关于」或 `package.json` 的 `version`）
2. DSH 版本与形态（DSH Desktop / DSH NEXT / 其它）与操作系统
3. 复现步骤（做了什么 → 期望什么 → 实际什么）
4. 相关日志位置：
   - DSH 宿主日志（macOS：`~/Library/Logs/dsh-desktop/`；Windows：DSH NEXT 的日志目录）
   - 插件数据目录（见 README 第 8 节）里的 `runtime/` 与 `tickets/`
5. 是否关闭了自动更新（`ALFLOW_WORKBENCH_AUTO_UPDATE=0`）

请不要在 issue 里贴 secrets、token 或私有仓库地址。

## 安全漏洞

不要公开提 issue，走 [SECURITY.md](SECURITY.md) 的私密渠道。

## 想要完整版能力

登录、跨设备协作等能力只在完整版提供，见 <https://alflow.cn>。
