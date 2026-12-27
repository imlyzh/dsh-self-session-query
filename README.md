# @local/self-session-query

A DeepSeek Harness Host and Web client bundle for DSH `^0.4.0-rc.1`. It lets an agent search, read and trace events in its own session, including history hidden by compaction. All three tools are read-only.

## Install from a local directory

In **Plugins > Add plugin**, select the directory containing this bundle’s `package.json`. Alternatively, call `plugin_manager` with the absolute path to that directory.

```json
{ "action": "install_bundle", "target": "/absolute/path/to/self-session-query" }
```

DSH links the directory, so keep it in place.

## Turn queries on for one session

Open the model selection menu in the composer. The **Current session query** switch sits next to **Agent teamwork** (Agent Teams). One click turns the tools on or off for this session. The three tools are off by default (`defaultEnabled: false`), so their definitions cost zero tokens until enabled.

After enabling the tools, ask the agent to find a distinctive phrase from an earlier message. The updated tool list applies to the next model request. Full-text search requires an enabled `ctx.sessionSearch`. Reading and tracing a known event number use `ctx.sessionQuery`.

DSH saves your choice across restarts when the Host provides persistent storage. Hosts without storage keep it in memory until restart.

在输入框的模型选择菜单里，点击 **智能体团队协作** 旁的 **本会话历史查询**，即可一键开启或关闭。该设置只影响当前会话，从下一次模型请求起生效。默认关闭（`defaultEnabled: false`），关闭时三个工具的定义不占用任何 token。

## Configure the tools

Set these options under `config` on the `self-session-query` row in the bundle’s `cordis.patch.yml`.

| Option | Default | Effect |
| --- | ---: | --- |
| `defaultEnabled` | `false` | Set to `true` to enable the tools in sessions without a saved choice. An explicit session setting always takes precedence. |
| `maxSearchResults` | `50` | Maximum hits per search. Use a positive safe integer. The host may impose a lower limit. |
| `searchTimeoutMs` | `30000` | Timeout in milliseconds for each search, read or trace call. Valid values range from `1` to `2147483647`. |

## Run the local tests

Run this command from the bundle source directory in a DSH Desktop shell.

```sh
ELECTRON_RUN_AS_NODE=1 "$DSH_NODE_EXECUTABLE" --test test/self-session-query.test.mjs
```
