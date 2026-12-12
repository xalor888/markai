# 对外接口：一句提示词，让任意 AI Agent 操作书签

MarkAI 的对外接口让 Claude Code、Codex、Cursor 等任意能执行命令的外部 Agent 在**你授权后**
读取与整理 Chrome 书签。

**推荐方式只需一步**：在 MarkAI 设置页点「**复制给 AI 的提示词**」，直接粘贴给你的 AI Agent 即可。
原有 MCP / CLI / Skills 三种接入方式同样完整保留；所有方式走同一条队列、同一个 token、
同一份审计日志——不存在第二条绕过安全模型的路径。

## 方式一（首选）：一句提示词，粘贴给任意 AI Agent

1. 打开 MarkAI → 设置 → **对外接口**；
2. 点击 **「复制给 AI 的提示词」**（中英双语，默认跟随界面语言，也可一键切换）；
   - 如果此前未开启对外接口或未生成 token，按钮会自动生成本机 token 并开启**只读**模式（写操作仍保持关闭，需你另行显式开启）；
3. 直接粘贴发给 Claude Code / Codex / Cursor 等任意能跑终端命令的 Agent。

提示词里已经自动填好运行时的**真实脚本路径、真实端口和真实 token**（没有任何占位符），包含：

- **首行一键启动与保活命令**：使用 `node <真实路径>/markai-bridge.mjs --ensure --token <真实token> --port <真实端口> && curl -sf http://127.0.0.1:<端口>/health`。`--ensure` 会检测端口是否已有同 token 的桥在运行，未运行则以 detached 进程后台常驻并等待 `/health` 就绪后立刻返回，重复执行幂等安全；
  > 为什么仍需首行这一条命令：Chrome MV3 扩展无法在未预先安装系统级 Native Messaging Host 的前提下直接拉起本机进程；把启动 + 后台常驻 + 健康检查合并进提示词首行，是目前零额外安装的最小闭环。
- **全部 11 个工具清单与权限标注**（明确标注只读 / 写操作 / 删除只提议）；
- **安全边界与依赖前提**（只监听 `127.0.0.1`、删除只提议、写操作需显式开启、Chrome 与扩展需处于打开状态）；
- **常见故障排查**（桥未起 / `401` token 不一致 / 扩展未开超时 / `403` 写操作未开启）；
- **末尾只读自检闭环**：要求 Agent 先执行一次 `stats` 只读自检，汇报书签总数与文件夹数确认链路畅通，再继续后续操作。

## 安全模型

| 边界 | 做法 |
| --- | --- |
| 监听地址 | 只监听 `127.0.0.1`，不监听 `0.0.0.0`，局域网/公网无法访问 |
| 鉴权 | 每个请求都要 `Authorization: Bearer <token>`；token 只存在本机 storage |
| 工具白名单 | 桥与扩展各校验一次，白名单外的工具直接拒绝 |
| 写操作 | 默认关闭；要在设置里显式打开「允许写操作」 |
| **删除** | **永远只提议，不执行**。即使你给聊天 Agent 开了「无需确认」，外部调用也强制走确认 |
| 审计 | 每次调用记「谁、何时、什么工具、结果摘要」，上限 200 条，可清空 |

为什么删除要单列：`deleteMode: 'auto'` 是你对**聊天里的 Agent** 的授权，
不等于授权本机上任何一个拿到 token 的进程。这条差异由 `ToolContext.external`
在工具层强制，并有测试守着（`tests/cli-skill.test.mjs` C4）。

## 工作原理与手动起桥（高级方式前置）

MV3 扩展不能监听 TCP 端口，所以端口由本机桥持有，扩展用长轮询领活：

```
AI Agent / MCP / CLI ──▶ tools/markai-bridge.mjs（持有 127.0.0.1:8787）──队列──▶ 扩展 ──▶ chrome.bookmarks
```

手动后台启动并确认就绪（推荐 `--ensure`）：

```bash
node tools/markai-bridge.mjs --ensure --token <TOKEN> --port 8787 && curl -sf http://127.0.0.1:8787/health
```

或前台常驻运行（MCP stdio 客户端使用此模式）：

```bash
node tools/markai-bridge.mjs --token <TOKEN> --port 8787
```

桥和扩展必须**同时运行**。桥挂了，调用会超时并提示检查扩展状态。

## 方式二：MCP

打印可直接粘贴的配置：

```bash
node tools/markai-bridge.mjs --print-mcp-config --token <TOKEN>
```

输出形如：

```json
{
  "mcpServers": {
    "markai": {
      "command": "/path/to/node",
      "args": ["/path/to/tools/markai-bridge.mjs", "--token", "<TOKEN>", "--port", "8787"]
    }
  }
}
```

桥在 stdio 上实现 `initialize` / `tools/list` / `tools/call` / `ping`，
未知方法返回 `-32601`。它不实现 `resources` / `prompts`——职责就是操作书签。

## 方式三：CLI

```bash
export MARKAI_TOKEN=<TOKEN>

node tools/markai.mjs stats
node tools/markai.mjs search "react 文档"
node tools/markai.mjs folders
node tools/markai.mjs list --folder <id> --limit 100
node tools/markai.mjs path <id>
node tools/markai.mjs propose-delete <id> <id> --reason "重复链接"
```

退出码：`0` 成功；`1` 调用失败（含桥不可达）；`2` 用法或 token 错误。
`--json` 输出原始 JSON，便于脚本解析。

## 方式四：Skills

Skill 是给外部 Agent 读的操作手册，让它知道「先检查前置、删除只提议、写操作要先被授权」。

```bash
node tools/install-skill.mjs              # 自动探测 ~/.codex/skills 等目录
node tools/install-skill.mjs --to <dir>   # 装到指定目录
node tools/install-skill.mjs --print      # 只打印目标路径
```

源文件在 `skills/markai-bookmarks/SKILL.md`。安装后外部 Agent 通过
`tools/markai.mjs` 操作书签，仍受同一套 token / 白名单 / 删除闸门约束。

## 工具清单

只读（`allowWrites=false` 时也可用）：

| 工具 | 作用 |
| --- | --- |
| `list_bookmarks` | 列出书签/文件夹（可指定 `folderId`、`limit`） |
| `search_bookmarks` | 按标题/URL 搜索 |
| `get_folder_path` | 解析完整路径 |
| `list_all_folders` | 列出所有文件夹与每根书签数 |
| `stats` | 书签库统计 |

写操作（需在设置里打开「允许写操作」）：

| 工具 | 作用 |
| --- | --- |
| `create_folder` | 新建文件夹 |
| `create_bookmark` | 新建书签 |
| `move_bookmark` | 移动书签或文件夹 |
| `rename_bookmark` | 重命名 |
| `update_url` | 修改书签 URL |
| `propose_deletions` | 提交删除提议（**只进待确认队列**） |

## HTTP 接口（脚本/curl）

```bash
curl -s http://127.0.0.1:8787/health                  # 不需要 token
curl -s -H "Authorization: Bearer $MARKAI_TOKEN" \
     http://127.0.0.1:8787/v1/tools
curl -s -X POST -H "Authorization: Bearer $MARKAI_TOKEN" \
     -H 'Content-Type: application/json' \
     -d '{"tool":"search_bookmarks","args":{"query":"react"}}' \
     http://127.0.0.1:8787/v1/call
```

## 排错

| 现象 | 原因 | 处理 |
| --- | --- | --- |
| `401 token 不正确` | token 与设置页不一致（轮换过） | 重新复制给 AI 的提示词，停止旧桥并以新 token 重启 |
| `连不上桥` | 桥没启动 / 端口不对 | 运行提示词首行的 `--ensure` 命令，确认 `--port` 与设置页一致 |
| 调用超时 | 扩展没开、对外接口没启用 | 打开 Chrome 与 MarkAI，确认开关为「已启用」 |
| 写操作被拒绝 | 没开「允许写操作」 | 设置页打开；这是预期行为 |
| 删除没发生 | 正常：外部调用只提议 | 到 MarkAI 界面确认待删卡片 |
