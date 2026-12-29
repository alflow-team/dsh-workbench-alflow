# dsh-workbench-alflow（开源版）

AlFlow 工作台插件的开源版：在 [DeepSeek Harness](https://www.deepseek.com)（DSH）里跑本地优先的多 Agent 工单协作。
本仓库是**只读镜像**，由私有仓库通过导出脚本自动生成，请不要提交 PR（见 [CONTRIBUTING.md](CONTRIBUTING.md)）。

> 本项目是第三方 DSH 工作台插件，与 DeepSeek 及其关联方**无隶属关系**，也未获其背书；相关名称与商标归各自所有者。

## 1. 功能范围

装上就能用，不需要登录：

- **工单**：项目 / 任务 / 子任务、优先级、标签、描述与富文本、附件引用
- **workflow 节点驱动状态**：流程模板、节点流转、gate 判定、轮次与执行记录
- **main 会话协调**：任务主会话派发节点子代理、回收结果、留言与收件箱
- **每票 worktree**：按票准备隔离 worktree、提交、合并助手（合并检查 / 合并 / 回滚）
- **收件箱**：本地提醒与留言
- **角色 / 模板**：角色定义、角色 skill、流程模板导入导出
- **环境与 secrets**：项目环境模板、设备登记、secrets 本机存储（明文 `secrets.json`，`0600` 权限，不联网）与导出 / 导入（导出文件用 passphrase 加密）
- **打开本地产出文档**：任务 worktree → 已合并主仓 → 裸文件名解析后用 DSH 文档预览或系统应用打开

## 2. 不含登录与跨设备

开源版**不含**下列能力，本仓库也不含它们的实现，更不含同步服务：

- 账号登录
- 飞书登录 / 绑定
- 跨设备同步与接手
- 跨设备文档中转
- 诊断上报
- 收件箱上云

界面里没有账号登录或跨设备功能入口（只有「完整版」官网的说明链接，见第 3 节）；插件不要求登录、不收集遥测、不上报诊断。

## 3. 完整版与官网

需要登录、跨设备协作、飞书集成的用户请使用**完整版**：官网 <https://alflow.cn>。

开源版面板的「⋯」→「完整版」→「需要登录 / 跨设备协作？了解完整版…」也会打开官网。

完整版与开源版**同包名、同数据目录**，不能在同一个 DSH 环境里同时安装；后装的会覆盖先装的，数据目录共用。

## 4. 自动更新

开源版保留自动更新，更新源仍是同一份清单：
`https://alflow.cn/sync/workbench/update.json`

- 检查频率：约每 5 分钟一次（启动 20 秒后首次检查）
- **必须用户确认**才会下载；下载后校验 SHA-256，再让你选择立即重启或等任务空闲后重启
- 开源版**只接受清单里的开源版产物**（`oss` 字段）：清单缺 `oss` 或 `oss` 非法时视为无更新（不提示、不报错、不下载），
  **绝不会**把你升级成需要登录的完整版
- 手动安装 tgz 的热更新工具 `alflow_install_workbench_update` 不受变体限制（它是你显式执行的操作）

关闭自动更新：

```bash
export ALFLOW_WORKBENCH_AUTO_UPDATE=0
```

更换更新源（例如指向本地测试清单）：

```bash
export ALFLOW_WORKBENCH_UPDATE_FEED=http://127.0.0.1:8080/workbench/update.json
```

## 5. 前置条件与平台矩阵

| 系统 | Harness | 计划基线（随发版更新） |
|---|---|---|
| macOS | DSH Desktop | DSH Desktop 0.16.0 / Harness 0.3.0-rc.2 |
| Windows | DSH NEXT | DSH NEXT 2.0.29-next / Harness 0.3.0-rc.3 |

- Node.js：`>=20`（DSH 内置 Node 已满足）
- 未在上表列出的组合不做承诺
- 上表是**计划基线**：每次发版按实测回填（发版记录里写实际安装的 Harness 版本与验收结果）。

## 6. 构建 / 安装 / 测试

```bash
npm ci
npm run verify        # build + tsc --noEmit + vitest + 包自检
npm pack              # 产出 dsh-workbench-alflow-<version>.tgz
```

仓库里已提交构建产物 `dsh/server.js` 与 `lib/client.js`（与源码同 commit、版本一致），所以也可以直接从 Git 安装：

```bash
dsh plugin add https://github.com/alflow-team/dsh-workbench-alflow
```

改源码后请重新 `npm run build` 再提交产物。

安装到 DSH：在 DSH 会话里调用 `install_local_workbench`，传入 tgz 的**绝对路径**；覆盖同包名的已装版本时传 `replace=true`。

从完整版切到开源版（或反向）：同版本 / 更低版本不能用 `alflow_install_workbench_update`（它要求版本更高），
请用 `install_local_workbench` + `replace=true`，或卸载后安装另一个 tgz。切换后旧数据继续可用。

## 7. 权限边界

插件在 DSH 内会：

- 读写工作区文件（任务 worktree、产出文档）
- 执行 git / worktree 操作（准备 worktree、提交、合并）
- 启动子代理（节点派发）
- 读写 DSH 数据目录（工单、角色、secrets、运行时状态）
- 打开本地产出文档；密钥命名的文件（`.env*`、证书 / 私钥、`id_rsa*`、凭据配置）一律拒绝，按「不存在」处理
  （判断依据是**文件名**：中间目录段叫 `.env` 的普通文件、以及指向同一 inode 的硬链接不在此列）

插件自身只主动联网一处：自动更新访问 `https://alflow.cn`（可用 `ALFLOW_WORKBENCH_AUTO_UPDATE=0` 关闭）；
此外只按你自己的配置访问你填写的交付目标 / 环境健康检查地址与 git 远端。没有遥测、没有诊断上报。
secrets 以明文存放在本机数据目录的 `secrets.json`（`0600` 权限，不进 `state.json`、不联网；同一用户下的其它进程——
包括拥有 danger-full-access 的 agent——能读到它）；导出 / 导入文件用你提供的 passphrase 做 AES-256-GCM + scrypt 加密。

## 8. 数据位置与卸载

数据目录由 `cordis.patch.yml` 的 `dshHomePath('alflow-workbench')` 决定，卸载插件不删数据：

- macOS：`~/Library/Application Support/dsh-desktop/harness/alflow-workbench/`
- Windows：DSH NEXT 的 harness 数据目录下同名目录

彻底清除：卸载插件后手动删除该目录。

## 9. 许可证与第三方声明

本项目以 **MIT** 许可发布（版权行见 [LICENSE](LICENSE)）。宿主入口打包了若干 MIT 第三方包，
版权声明与许可全文见 [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md) 与 `licenses/`。

## 10. 与 DeepSeek 无隶属声明

本项目是第三方 DSH 工作台插件，与 DeepSeek 及其关联方**无隶属关系**，未获其背书，也未获其任何形式的支持或担保；
文中出现的名称与商标归各自所有者。

## 11. 已知限制与反馈方式

- 只开 issue，不接受外部 PR；本仓库由私有仓库自动导出
- 不含第 2 节列出的能力
- 反馈：请按 [CONTRIBUTING.md](CONTRIBUTING.md) 提交 issue；安全漏洞走 [SECURITY.md](SECURITY.md)
- 本项目授权 [DSH Plugin](https://dsh-plugin.org/) 收录本仓库，并在该站展示插件信息。

## 12. 从 DSH 市场安装

DSH 的 **Discover** 页（插件 → 实验性插件 → 自定义插件索引）可以添加社区索引源，添加后搜索 `alflow` 即可找到并安装本插件：

- awesome-dsh-plugin：`https://awesome-dsh-plugin.com/index.json`
- dshopen.org：`https://dshopen.org/index.json`

也可以直接在插件页用 Git 地址安装本仓库：`dsh plugin add git+https://github.com/alflow-team/dsh-workbench-alflow.git`
