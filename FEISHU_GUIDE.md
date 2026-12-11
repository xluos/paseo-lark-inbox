# 飞书收件箱（`paseo-lark-inbox`）使用与安装指南

> 在 Paseo（Mac 桌面端 / 手机端）里直接接管个人飞书消息：**实时监听不消未读红点 → 防抖合批 → 按人/群独立 AI 拟稿 → 人工一键确认或改写后再发送**。
>
> 💡 **懒人用法**：直接把本篇文档扔给你的 AI Coding Agent（Paseo Agent / Claude Code / Codex / Antigravity 等），说一句「**按这篇文档帮我安装飞书收件箱插件**」即可自动完成部署（仅飞书扫码登录一步需本人扫一下）。

---

## 一、它能做什么

| 能力 | 说明 |
| --- | --- |
| **类飞书分栏收件箱** | 左侧按联系人/群聚合（仅展示进过收件箱的会话），右侧展示完整聊天记录与底部 AI 草稿确认区，支持桌面端与手机端自适应。 |
| **不消未读红点** | 后台托管 `LarkAgentX` 的 `lark listen`，强制 `LARKX_MARK_READ=false`，不影响原飞书客户端未读状态。 |
| **按人 / 群独立 AI 会话** | 默认「按人/群独立（后台静默）」模式：每个联系人/群独立上下文、不串台、不占 Paseo 左侧边栏；点会话顶部「打开助手」可随时查看推理过程。 |
| **默认人工把关，安全防误发** | AI 严禁直发飞书，所有回复先以草稿进入收件箱，支持编辑、切换直接/引用/话题回复、群聊自动 `@原发送者`、让 AI 按意见重写、忽略或一键屏蔽发送者。 |
| **可选白名单自动回复** | 默认关闭；开启后仅命中指定**纯数字 `chat_id` / 发送者 / 关键词**白名单时自动代发，并可在末尾附带署名（默认 `— 由 AI 助手自动回复`）。 |
| **智能降噪** | 默认仅监听私聊与群聊 `@我`、自动过滤飞书机器人与告警号、多条连发消息 8 秒防抖合批。 |

---

## 二、先确认你的运行形态（Mac 本机 vs 远程 Linux 开发机）

**核心原则：插件和 `LarkAgentX` 必须装在运行 Paseo Daemon 的那台机器上。**

| 你的使用方式 | 安装目标机器 | 客户端怎么用 |
| --- | --- | --- |
| **方案 A：Mac 本机直接跑 Paseo** | **你的 Mac 本机** | 安装完重载后，Mac 桌面端与手机端（通过 Relay）直接出现「飞书收件箱」。 |
| **方案 B：Mac / 手机 Paseo 直连 Linux 开发机** | **远程 Linux 开发机** | 只装在开发机即可，Mac / 手机 App 会自动拉取远程插件 UI，**无需在 Mac 本机重复安装**。 |

---

## 三、前置环境要求（目标机器上）

1. **Paseo `>= 0.18.0`**（推荐 `0.19+`）
   - **Mac 本机**：更新 Paseo Desktop App 到最新；建议顺手装 CLI（`npm install -g @getpaseo/cli`）方便命令行热重载。
   - **Linux 开发机**：确认 `paseo --version` ≥ `0.18.0`；若偏旧，按原安装方式升级 `@getpaseo/cli@latest`（如 `npm install -g --prefix ~/.local @getpaseo/cli@latest`）并重启 `paseo` 守护进程。
2. **Node.js `>= 22.5`**（推荐 Node 24，插件使用内置 `node:sqlite`，免编译原生依赖）。
3. **Python `>= 3.9`**（推荐 3.11 / 3.12，用于运行 `LarkAgentX` 虚拟环境）。
4. **代码仓库权限**：
   - `LarkAgentX`：需提前准备好本地或私有 `LarkAgentX` 仓库
   - 插件源码仓库：`https://github.com/xluos/paseo-lark-inbox.git`

---

## 四、🤖 丢给你的 AI Agent 一键安装（推荐）

> 以下步骤同时作为**人类手动安装指南**与 **AI Agent 执行规范**。把本文档发给 Agent 时，若你是远程开发机用户，只需附带告诉它你的 SSH 别名（例如「帮我装到 `remote-host` 上」）。

### Agent 执行规则（请严格遵守）
- 先确认目标机器是「本机 Mac」还是「远程 Linux 开发机」（若用户未说明，先问一句）。
- **严禁重启正在承载你当前会话的 Paseo Daemon**（如远程 `paseo.service`）；如果发现 Daemon 版本 `< 0.18.0` 必须升级重启，只安装新包后提示用户自己在独立终端重启。
- **严禁替用户扫码登录**；安装完插件后，把扫码命令交还给用户本人执行。
- 仅在用户明确要求时才修改系统级环境变量或现有进程。

### Step 1：检查目标机器基础环境

```bash
node -v          # 需 >= v22.5.0（支持 node:sqlite）
python3 --version # 需 >= 3.9
paseo --version  # 需 >= 0.18.0（Mac 若未装 CLI，可执行 npm install -g @getpaseo/cli）
paseo daemon status
```

### Step 2：安装 `LarkAgentX` 到默认探测目录

插件会自动探测 `~/.local/share/larkagentx`、`~/project/LarkAgentX`、`~/LarkAgentX`，推荐直接装到 `~/.local/share/larkagentx`：

```bash
mkdir -p ~/.local/share
if [ ! -d ~/.local/share/larkagentx ]; then
  git clone <LARKAGENTX_REPO_URL> ~/.local/share/larkagentx
fi

python3 -m venv ~/.local/share/larkagentx/.venv
~/.local/share/larkagentx/.venv/bin/pip install --upgrade pip
~/.local/share/larkagentx/.venv/bin/pip install -e ~/.local/share/larkagentx

# 验证 CLI 可用
~/.local/share/larkagentx/.venv/bin/lark --help | head -n 5
```

> **Mac 提示**：如果 `git clone` 走 SSH 报权限错误，可改用 HTTPS 地址或检查 SSH Key；若系统自带 `python3` 较老，建议 `brew install python@3.12` 后用 `/opt/homebrew/bin/python3.12 -m venv ...`。

### Step 3：拉取并安装 `paseo-lark-inbox` 插件

用本地目录安装，后续可随时自定义改代码并热重载：

```bash
if [ ! -d ~/.local/share/paseo-lark-inbox ]; then
  git clone https://github.com/xluos/paseo-lark-inbox.git ~/.local/share/paseo-lark-inbox
fi

# 通过 CLI 安装并启用（Mac 若无 CLI，也可在 Paseo App → 设置 → 插件 中直接选择 ~/.local/share/paseo-lark-inbox 目录）
paseo plugin install ~/.local/share/paseo-lark-inbox
paseo plugin reload lark-inbox
paseo plugin ls
```

**验收标准**：`paseo plugin ls` 中出现 `lark-inbox`，`STATUS` 为 `running`，`ENABLED` 为 `yes`，`ERROR` 列为空。

### Step 4：本人飞书扫码登录（仅需一次）

在**目标机器终端**（Linux 开发机需先 SSH 上去）运行：

```bash
# 国内飞书（默认）
~/.local/share/larkagentx/.venv/bin/lark auth qr

# 如果是国际版 Lark，加 --region lark
# ~/.local/share/larkagentx/.venv/bin/lark auth qr --region lark
```

用手机飞书扫码确认即可。登录态保存在 `~/.larkx/credentials.json`，**无需手动运行 `lark listen`**——插件检测到登录态后会自动在后台拉起并托管。

---

## 五、首次使用与推荐配置

打开 Paseo（Mac 桌面端或手机端），在左侧边栏进入「**飞书收件箱**」，并在 **设置 → 插件 → 飞书收件箱** 中确认以下几项：

1. **选择 AI 模型**：点选「默认 AI 模型」，先选 Provider 再选具体 Model（支持搜索）。
2. **AI 会话隔离模式**：保持默认「**按人/群独立（后台静默，不占侧边栏）**」即可。
3. **默认助手工作目录**（强烈推荐）：填你的日常代码/文档目录（支持 `~`，如 `~/project/my-workspace`），AI 起草回复时可顺手查你本地资料；输入后自动保存。
4. **我的飞书显示名 / 别名**：插件会自动从发信记录学习你的飞书名，如有常用英文名/昵称也可手动补充（逗号分隔），用于群聊精准识别 `@我`。
5. **快速测试**：
   - 在设置中打开「允许给自己发消息 / 群里 @自己 触发」（默认已开）；
   - 用飞书给**自己**发一条消息，或在一个群里 `@自己`；
   - 约 8 秒（防抖窗口）后，Paseo 左侧「飞书收件箱」会出现红点数字，点进去即可看到聊天记录与 AI 草稿。
6. **如需开启白名单自动回复**：
   - 先点进收件箱里对应会话，点击顶部标题下方的 `ID: xxxxxxxxxx（点击复制）` 获取**纯数字 `chat_id`**（注意不是开放平台的 `oc_xxx`）；
   - 将纯数字 ID 填入「自动回复会话白名单」，再打开「启用白名单自动回复」开关。

---

## 六、自己动手定制 & 二次开发

插件以本地源码目录方式运行在 `~/.local/share/paseo-lark-inbox`，**改完任何文件后只需执行一行命令即可秒级热更新**（无需重启 Paseo Daemon）：

```bash
paseo plugin reload lark-inbox
paseo plugin logs lark-inbox   # 查看运行日志与排查问题
```

### 核心文件速查

| 文件 | 负责什么 | 常见定制场景 |
| --- | --- | --- |
| `shared/contracts.ts` | 设置项 Schema、RPC 与订阅类型 | 新增配置开关或字段 |
| `index.server.ts` | 服务端入口、Hook、RPC 路由 | 调整工具权限放行、生命周期钩子 |
| `server/bridge.ts` | 消息轮询、过滤规则、防抖合批、Prompt 拼接 | 修改触发条件、调整给 AI 的手递 Prompt |
| `server/tools.ts` | 注入给 AI 的飞书工具 & **系统提示词** | **调整 AI 回复人设、语气、拟稿规范** |
| `server/chat-agents.ts` | 按人/群独立 AI 会话路由与生命周期 | 修改会话命名、隔离或归档策略 |
| `server/sqlite-reader.ts` | 只读查询 `~/.larkx/messages.db` | 调整 `@我` 识别或聊天记录解析 |
| `server/store.ts` | 草稿存储与白名单自动回复判定 | 自定义自动回复匹配逻辑 |
| `client/inbox-screen.tsx` | 左侧会话列表与顶部状态栏 | 修改筛选 Tab、排序逻辑 |
| `client/chat-pane.tsx` | 右侧聊天记录气泡与底部草稿区 | 调整气泡样式、交互按钮、快捷指令 |
| `client/feishu-theme.ts` | 飞书明暗配色与 `@人` 蓝色高亮 | 自定义主题色 |

> 💡 **进阶玩法**：你可以直接把 `~/.local/share/paseo-lark-inbox` 当作工作目录交给你的 AI Agent，直接提需求（例如「把回复语气改得更正式一点」「增加一个快捷回复模板按钮」），改完让它跑 `paseo plugin reload lark-inbox` 就能立刻看到效果！

---

## 七、常见问题排查

| 现象 | 排查方式 |
| --- | --- |
| 收件箱提示「待扫码登录」 | 在安装机器终端重新执行 `~/.local/share/larkagentx/.venv/bin/lark auth qr`，然后在收件箱点「校验凭证」。 |
| 群里 `@我` 没触发 | 检查设置中「我的飞书显示名 / 别名」是否包含你的飞书名；如果是自己 `@自己`，确认开启了「允许给自己发消息 / 群里 @自己 触发」。 |
| 自动回复没生效 | 确认白名单填的是**纯数字 `chat_id`**（不是 `oc_...`），且 AI 判定为建议回复而非「建议忽略」。 |
| 看不到插件或报错 | 在目标机器执行 `paseo plugin ls` 与 `paseo plugin logs lark-inbox` 查看具体报错；确认 Paseo `>= 0.18.0` 且 Node `>= 22.5`。 |
