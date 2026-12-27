<p align="center">
  <img src="./icon.svg" width="56" height="56" alt="本会话历史查询图标" />
</p>

<h1 align="center">@imlyzh/dsh-self-session-query</h1>

<p align="center">
  <strong>专为 DeepSeek Harness 打造的严格单会话历史回查插件——在模型选择菜单直出一键会话级开关。</strong>
</p>

<p align="center">
  <a href="./README.md">English</a> | 简体中文
</p>

<p align="center">
  <img src="https://img.shields.io/badge/DSH-%5E0.4.0--rc.1-4A84EC" alt="DSH ^0.4.0-rc.1" />
  <img src="https://img.shields.io/badge/%E8%BF%90%E8%A1%8C%E4%BE%9D%E8%B5%96-0-3CD4A6" alt="零依赖" />
  <img src="https://img.shields.io/badge/license-MIT-blue" alt="MIT 协议" />
</p>

---

## 为什么要做这个插件

DeepSeek Harness 的自动上下文压缩（`@deepseek-ai/dsh-compaction-basic`）在长对话里会把早期历史替换为「摘要 + 最近消息摘录」，本身不向模型提供压缩前原文索引；而官方实验包 `@deepseek-ai/dsh-tool-session-query` 只要在同一工作目录下，就会放行同目录内**所有历史会话**的跨会话检索，且没有“仅限本会话”的配置开关。

`@imlyzh/dsh-self-session-query` 正好补齐这一空白：

- **按需回查压缩前原文**：模型可直接检索、追踪并精确读取**当前会话**的早期无损事件日志。
- **硬隔离其他会话**：接口与后端两层彻底锁死本会话，无任何 `session_id` 参数，绝不触碰其他会话。
- **模型菜单直出开关**：在底部模型选择菜单的「智能体团队协作」旁直接显示开关（无二级弹窗），关闭时**零工具定义 token 开销**。

## 核心特性

- **模型菜单直出开关**：直接注入 `conversation.input.model.options`（紧邻「智能体团队协作」），单行整行可点、支持键盘导航，一键开关。
- **默认关闭、零 Token 负担**：默认 `defaultEnabled: false`。未开启的会话通过 `agent.ctx.tools.restrict()` 完整隐藏全部 3 个工具，不占用任何提示词 schema token。
- **会话级持久化**：开关状态通过 DSH 内置 `storage-json` KV 持久化（`self_session_query`），刷新页面或重启应用后各会话仍保持各自状态，且不向会话日志写入非标准自定义事件。
- **纵深单会话硬隔离**：
  - 所有工具 schema 均不含 `session_id`，且设置 `additionalProperties: false` 并配合运行时 `Reflect.ownKeys` 严格参数白名单。
  - 所有查询强制绑定 `exec.agent.session.id`，并在返回前二次校验结果中的会话 ID 与事件序号。
  - 全文检索自动将范围封顶在 `lastStepStartSeq - 1`，排除当前执行步的同时完整覆盖早期与被压缩历史。
- **零依赖、免构建、双端兼容**：纯 ESM 宿主模块（`index.js`）与浏览器模块（`client.js`），不依赖第三方 npm 包或 DSH 私有前端包；通讯走相对路径 `api/self-session-query.state`，同时兼容 **Electron 桌面端 IPC** 与 **Web GUI HTTP**。

## 架构示意

```text
输入框模型选择菜单 (conversation.input.model.options)
  └── 本会话历史查询 [Switch]  (client.js, order: 1)
        │
        │  GET / POST api/self-session-query.state  (仅 owner 可访问的 Fetch 路由)
        ▼
Host 插件 (@imlyzh/dsh-self-session-query / index.js)
  ├── 持久化 KV 存储 (storage-json unit: self_session_query)
  ├── 按 Agent 动态工具闸门 (agent.ctx.tools.restrict + 执行层兜底拦截)
  └── 3 个只读工具（严格锁死 exec.agent.session.id）
        ├── current_session_search       ──▶ ctx.sessionSearch.searchSession
        ├── current_session_event_read   ──▶ ctx.sessionQuery.readEvent
        └── current_session_event_trace  ──▶ ctx.sessionQuery.traceEvent
```

## 提供的工具（开启后可见）

| 工具名 | 作用 | 主要参数 |
| --- | --- | --- |
| `current_session_search` | 在本会话更早历史（含已被压缩遮蔽的原文，不含当前执行步）中执行全文检索。 | `query`（必填）、`fields`、`seq_from`、`seq_to`、`time_from`、`time_to` |
| `current_session_event_read` | 按事件序号 `seq` 读取本会话单条事件的完整原始 JSON，并可附带前后相邻事件摘要。 | `seq`（必填）、`before`、`after` |
| `current_session_event_trace` | 追踪本会话某条事件的压缩/替换与派生链（`replacedBy`、`replacementChain`、`replacedEventSeqs`）。 | `seq`（必填） |

### 典型回查流程

1. 当对话经历过压缩、需要确认早期细节时，模型调用 `current_session_search` 搜索关键词定位候选事件 `seq`。
2. 调用 `current_session_event_read` 读取对应 `seq` 的完整原始记录（以及前后相邻事件摘要）。
3. 如需查看某条压缩检查点替换了哪些原始事件，调用 `current_session_event_trace` 查看完整替换链。

## 安装

### 环境要求

- **DeepSeek Harness** `^0.4.0-rc.1`
- 宿主已启用 `ctx.sessionQuery`（`dsh-base` 默认启用）用于事件读取与追踪
- 宿主已启用 `ctx.sessionSearch`（`dsh-base` 默认启用）用于全文检索

### 从 GitHub 克隆安装（免构建）

无需 `pnpm install` 或编译步骤，直接克隆即可安装：

```bash
git clone https://github.com/imlyzh/dsh-self-session-query.git
```

随后任选一种方式安装到当前 DSH profile：

1. **桌面端 / Web 界面**：打开 **Plugins（插件）→ Add plugin（添加插件）**，选择克隆下来的 `dsh-self-session-query` 目录。
2. **`plugin_manager` 工具**：
   ```json
   { "action": "install_bundle", "target": "/absolute/path/to/dsh-self-session-query" }
   ```

> **提示**：DSH 会直接链接本地插件目录，安装后请勿删除或移动该目录；安装完成后**新开一个会话**即可在模型选择菜单中看到开关（旧会话沿用启动时的插件快照）。

## 使用方式

1. 点击输入框左下方的**模型选择菜单**。
2. 在「**智能体团队协作**」旁直接点击「**本会话历史查询**」开关即可开启或关闭。
3. 开关仅作用于当前会话，从下一次模型请求起即时生效，并跨刷新/重启持久化保存。

## 配置说明

可在插件 `cordis.patch.yml` 或个人 profile 的 `cordis.patch.yml` 中覆盖 `self-session-query` 节点配置：

```yaml
- id: self-session-query
  name: '@imlyzh/dsh-self-session-query'
  config:
    defaultEnabled: false
    maxSearchResults: 50
    searchTimeoutMs: 30000
```

| 配置项 | 类型 | 默认值 | 说明 |
| --- | --- | ---: | --- |
| `defaultEnabled` | `boolean` | `false` | 未单独设置过开关的会话默认状态；设为 `true` 则新会话默认开启。 |
| `maxSearchResults` | `integer` | `50` | 单次 `current_session_search` 返回的最大命中数（正整数，受宿主上限约束）。 |
| `searchTimeoutMs` | `integer` | `30000` | 单次检索、读取或追踪的超时毫秒数（`1`–`2147483647`）。 |

## 安全与隔离保障

- **参数白名单隔离**：所有工具均不暴露 `session_id`，启用 `additionalProperties: false` 并通过 `Reflect.ownKeys` 在调用后端前拒绝未知键、Symbol 键、不可枚举键与 getter 访问器。
- **返回结果二次校验**：对 `sessionSearch` 与 `sessionQuery` 的每条返回数据都再次核对所属会话 ID 与目标 `seq`。
- **Owner 专属状态接口**：`/api/self-session-query.state` 通过 `ctx.connection.fetch.register` 注册，自动由宿主拦截非 owner 请求（返回 `403`），严格校验参数（`400`）并附带 `cache-control: no-store`。
- **错误信息脱敏**：后端异常仅通过静态白名单错误码映射，不透传堆栈或任何跨会话信息。

## 开发与测试

在 DSH Desktop 环境下运行全部 59 条自动化测试（覆盖真实 DSH `0.4.0-rc.1` JSON Schema 校验、Cordis `ToolsService` 限制、JSON KV 跨重启持久化与 Client UI 沙箱测试）：

```bash
ELECTRON_RUN_AS_NODE=1 "$DSH_NODE_EXECUTABLE" --test test/self-session-query.test.mjs
```

## 开源协议

[MIT](./LICENSE) © 2026 imlyzh
