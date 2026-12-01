# AnswerMaker 架构与开发状态

> 版本：0.2.0（PRD 基线 V1.1） · 更新：2026-11-26 · 平台：Windows P0（已验证）/ macOS P1（未实测）
>
> 本文档描述当前代码的真实状态，区分「已实现」「占位/模拟」「待开发」。

---

## 1. 总览

AnswerMaker 是本地 AI 中枢桌面应用：加密保险库 + RAG 知识库 + 本地文件管理 + MCP/CLI 网关 + 可切换模型的聊天区。

```
┌──────────────────────────── React 18 + TypeScript (WebView) ────────────────────────────┐
│ App.tsx                                                                                │
│  ├─ Chat（BM25/RAG、Ollama、Agent CLI、保险库卡片、文件卡片、轮次列表、纸飞机发送）        │
│  ├─ Vault（WebCrypto 加密、MCP 密钥请求授权）                                              │
│  ├─ Knowledge（文件/链接/POPO 导入、切块、溯源、导出）                                      │
│  ├─ Files（RAG/仅登记/单独新增 Tab、手动归档）                                             │
│  ├─ Mcp（真实启停、Token、自检、工具清单）                                                  │
│  └─ Settings（OpenID 状态、Ollama/Agent 环境、存储信息）                                   │
└───────────────┬───────────────────────────────┬────────────────────────────────────────┘
                │ Tauri invoke                  │ fetch
┌───────────────▼──────────────────┐   ┌────────▼─────────┐
│ Rust 后端（Tauri 2）              │   │ Ollama 11434     │
│ db.rs / mcp.rs / popo.rs          │   └──────────────────┘
│ ollama.rs / agent.rs / lib.rs     │
└──┬──────────┬──────────┬──────────┘
   │          │          └───────────── popo-cli（OpenID）/ 本地 Agent CLI
   │          │
   │          └────────── SQLite：%APPDATA%/AnswerMaker/answermaker.db（WAL）
   │
   └────────── server/data/*.json（自动导出快照）
                         │
               ┌─────────▼──────────┐        ┌────────────────────┐
               │ Node MCP 服务 :7361 │◄──────►│ 外部 AI / Agent     │
               │ 16 个工具 / Token   │        │ MCP 客户端          │
               └─────────┬──────────┘        └────────────────────┘
                         │
               ┌─────────▼──────────────────────────────┐
               │ 临时密钥文件 %TEMP%/answermaker-secrets │
               │ 需应用内授权 + 保险库解锁，TTL 自动删除  │
               └────────────────────────────────────────┘
```

### 进程与端口

| 组件 | 形态 | 地址 / 路径 |
| --- | --- | --- |
| 桌面应用 | Tauri 2 + WebView2 | 开发端口 `127.0.0.1:5173`（1420 被 Windows 保留段占用） |
| Rust 后端 | 应用内进程 | 无网络监听 |
| MCP 服务 | 独立 Node 进程（零依赖） | 默认 `0.0.0.0:7361/mcp`，占用自动 +1（最多 20 次） |
| SQLite | 应用内 rusqlite（bundled） | `%APPDATA%/AnswerMaker/answermaker.db`（WAL） |
| MCP 数据快照 | 文件 | `server/data/knowledge.json`、`vault-refs.json` |
| 密钥请求队列 | 文件 | `server/data/secret-requests/`、`secret-responses/` |
| 临时密钥文件 | 文件 | `%TEMP%/answermaker-secrets/<requestId>.json` |
| popo-cli | 外部 CLI | 由用户安装，凭据由 CLI 管理 |
| Ollama | 外部服务 | `127.0.0.1:11434` |

---

## 2. 技术栈

- **前端**：React 18、TypeScript 5、Vite 5、Font Awesome 7（solid）
- **桌面**：Tauri 2、Rust（edition 2021）、tauri-plugin-dialog
- **数据库**：SQLite（rusqlite bundled，WAL）
- **加密**：双实现双读单写——WebCrypto PBKDF2-SHA256（210,000 次）+ AES-256-GCM（浏览器与存量数据，cryptoVer=web-pbkdf2）；桌面端 Rust Argon2id（m=64MiB/t=3/p=4）派生 KEK + 每条目随机 DEK 的 AES-256-GCM 信封加密（cryptoVer=rust-argon2id，`vault_crypto.rs` 已实现并接线，KEK 只存 Rust 进程内存）。解密按条目 cryptoVer 分发，存量密文永远可读；不强制迁移，桌面端新写入优先 Rust、编辑重存自然升级；整库 rust 主格式仅在桌面端首次建库时产生（浏览器打不开，会明确报错）
- **检索**：本地 BM25（中文单字 + 双字 bigram；英文/数字按词）；k1=1.5、b=0.75；其上有本地召回反馈闭环（项3b，±15% 封顶调整，见 §4.3）
- **MCP**：Node 标准库实现 Streamable HTTP JSON-RPC 子集（initialize / ping / tools/list / tools/call），Bearer Token
- **CLI**：Node 标准库，入口 `cli/answermaker.mjs`（`am` / `answermaker`）
- **本地模型**：Ollama HTTP API（非流式）
- **本地 Agent**：CodeMaker / Claude Code / Codex / Gemini CLI 非交互调用

---

## 3. 目录与模块职责

```
src/
├─ App.tsx                 布局、启动加载、搜索合并、聊天发送、MCP 密钥请求轮询、Toast
├─ db.ts                   SQLite 仓储 + localStorage 首次迁移 + 浏览器回退
├─ crypto.ts               保险库 WebCrypto；密文入 SQLite；会话密钥仅内存
├─ search.ts               切块（512/80）+ 切块内存缓存 + BM25
├─ feedback.ts             召回反馈（项3b）：采集存储、查询相似度、±15% 封顶调整
├─ mcpSync.ts              应用数据 → server/data 自动同步（供 MCP/CLI）
├─ files.ts                文件归档去重、名称/地址检索
├─ bridge.ts               Tauri 命令封装与浏览器降级
├─ types.ts                领域类型、旧版 load/save 工具
├─ styles.css              主题（#7f71f1）、布局、滚动条、组件样式
└─ modules/
   ├─ Chat.ts              检索回复、RAG 回退、Ollama 请求、模式/模型定义
   ├─ Vault.tsx            保险库 UI、复制 JSON、改名、迁移、MCP 请求授权
   ├─ vaultSearch.ts       保险库检索（锁定仅元数据；解锁含 value/account）
   ├─ VaultHitCard.tsx     保险库命中卡片
   ├─ Knowledge.tsx        文件/链接入库、切块与 BM25、溯源、导出
   ├─ PopoImport.tsx       POPO 个人/团队空间浏览与导入（loading/重试/取消保护）
   ├─ Files.tsx            文件管理 Tab（RAG/仅登记/单独新增）+ 手动新增
   ├─ FileHitCard.tsx      文件卡片（打开/复制地址/移除）
   ├─ Mcp.tsx              MCP 控制面板（启停/Token/自检/配置/工具）
   ├─ OllamaBootstrap.tsx  启动检测、自动安装、拉起、推荐模型下载
   └─ Settings.tsx         OpenID 登录、Ollama/Agent 环境、数据与安全

src-tauri/src/
├─ lib.rs                  数据目录、vault/knowledge/chat 旧桩命令、通用命令、注册
├─ db.rs                   SQLite schema 与 9 个 db_* 命令
├─ mcp.rs                  MCP 启停/状态/Token/自检/数据同步/密钥请求（含单测）
├─ popo.rs                 popo-cli 封装（CLI_LOCK 串行、45s 超时、JSON 解析）
├─ ollama.rs               检测/安装/启动/拉模型/硬件推荐
├─ agent.rs                Agent 探测与非交互执行（白名单、240s 超时、ANSI 清理）
└─ vault_crypto.rs         Argon2id + AES-256-GCM 信封加密（已实现：derive/encrypt/decrypt/bytes/lock 命令 + 会话 KEK 状态；本机无 cargo 未编译，待 Windows cargo check）

server/
├─ mcp-server.mjs          MCP 服务端（16 工具、Token、CORS、批量、端口顺延、密钥请求）
├─ popo-lib.mjs            POPO/KM 读取与空间浏览
└─ data/                   快照、Token、runtime、密钥请求队列（gitignored 敏感项）

cli/answermaker.mjs        CLI：vault/search/knowledge/files/link/popo/mcp
scripts/mcp-smoke.mjs      MCP 冒烟测试（20 项 / POPO 22 项）
scripts/make-icons.py      图标生成
docs/                      本文档等
```

> `src/components/` 目前为空；`types.ts` 的 `load/save` 仅剩历史兼容用途。

---

## 4. 数据架构

### 4.1 SQLite（主存储）

路径：Windows `%APPDATA%/AnswerMaker/answermaker.db`；macOS `~/Library/Application Support/AnswerMaker/answermaker.db`。WAL 模式，单连接 Mutex 串行写。

| 表 | 字段 | 说明 |
| --- | --- | --- |
| `docs` | id, data(JSON), imported_at | KnowledgeDoc 完整 JSON（含在线正文 `content`） |
| `chunks` | doc_id, idx, text | 文档切块正文，BM25 输入 |
| `files` | id, data(JSON), imported_at | 文件/链接归档 |
| `vault_meta` | id=1, data(JSON) | PBKDF2 参数、salt、校验块 |
| `vault_items` | id, data(JSON), created_at | 加密条目（value/account 为密文；含 expiresAt/env/lastUsedAt 健康元数据） |
| `projects` / `entity_links` | id, data(JSON) | 项目空间与实体↔项目关联（WF1，JSON 整行存） |
| `systems` | id, data(JSON), created_at | 系统导航条目（WF1） |
| `notes` / `todos` / `events` | id, data(JSON), created_at | 速记 / 待办 / 日程（WF2） |
| `vault_attachments` | id, data(JSON), created_at | 保险库加密附件密文（WF3，每条目一个，≤5MB） |
| `accounts` | id, data(JSON), created_at | 授权账号（WF5：personal-cloud / doc-source / popo 隔离） |
| `doc_vectors` | chunk_id PK, doc_id/idx/model/dim/vec(base64) | 文档切块向量（项3，向量检索开启时生成） |
| `retrieval_feedback` | id, query, chunk_id, doc_id, signal, kind, bm25_score, vec_score, created_at | 召回反馈（项3b，列式存储；见 §4.3） |
| `meta` | key, value | 迁移标记 `migrated_from_localstorage=1` |

启动流程：

1. `db_load_all` 读取 docs/files/chunks/vault/meta
2. 若未迁移且 localStorage 有旧数据 → 逐项导入 → 写入迁移标记（localStorage 原键保留备份）
3. 切块注入 `search.ts` 内存；保险库注入 `crypto.ts` 内存
4. 渲染 UI；文档/文件变化写回 SQLite（去抖由 React 状态驱动），同时自动同步 `server/data`

### 4.3 召回反馈闭环（项3b）

纯本地反馈回路，不依赖任何外部资源；实现在 `src/feedback.ts`，排序钩子在 `src/search.ts` 的 `bm25Search` 最终排序前，项3 向量通道开启后基础分换成 hybrid 分即可、反馈层不变。

**采集点**

- 聊天/仅搜索/RAG 的结果片段卡片（`App.tsx` HitCard）上 👍/👎：显式反馈，signal ±1；同 (query, chunkId) 再次点击同向撤销、反向覆盖，只保留最新一条。
- 展开片段或打开来源：弱正反馈 kind=`open`、signal +0.3（同 query+chunk 只留一条；已有显式反馈时不记，避免叠加）。
- 反馈发生时的 bm25Score / vecScore 一并落库（vecScore 在向量通道未开启时为 null），供排查。

**排序公式**

```
finalScore = baseScore + baseScore * 0.15 * clamp(raw, -1, 1)
raw = Σ_{该 chunk 的历史反馈, sim >= 0.3} sim(query, fb.query) * fb.signal * (kind=explicit ? 1 : 0.5)
sim = token 集合 Jaccard（复用 BM25 的 tokenize，含中文 bigram；相同 query 时 sim=1）
```

**封顶与防误杀**

- 调整封顶 ±15%（MAX_ADJ_RATIO=0.15）：反馈只能微调名次，不能把不相关片段顶上来，也不能把相关片段压没。
- 累计 raw ≤ -0.6（DEMOTE_LINE）视为「降权」而非删除：命中仍会出现，只是排序靠后；结果卡片标注「因你的反馈加权/降权」（标注阈值 |raw| ≥ 0.2）。
- 查询相似度阈值 SIM_THRESHOLD=0.3：与当前查询不相似的历史反馈不参与，避免反馈污染无关查询。

**体检面板**：设置页「召回反馈」——总数与 👍/👎/打开分布、最近 10 条（可单条删除）、受影响文档 Top5（按净加权绝对值）、导出反馈 JSON、一键清空。清空/删除后排序即时恢复无反馈状态。

**自查**：`npm run feedback:check`（scripts/feedback-check.mjs，esbuild 打包真实 search/feedback 模块）：基线 → 👍 后相似查询分数与排名上升且调整 ≤15% → 👎 后分数下降但不消失 → 撤销恢复基线 → 无关查询不受影响。

### 4.2 localStorage

- **仅作为**：首次迁移的备份、浏览器预览（无 Tauri）的存储、V0.1 明文 `am_vault`（待用户迁移）
- 桌面端正常运行时不再读写 `am_docs` / `am_chunks_v2` / `am_files` / 保险库键
- 例外：POPO 浏览偏好等纯 UI 状态未迁移

### 4.3 server/data 快照

应用变化后自动写 `knowledge.json`（docs + chunks + files + projects/links/systems/notes/todos/events/accounts 元数据）与 `vault-refs.json`（仅 id/key/ref/type/url/hasAttachment，无明文与附件内容）。MCP 与 CLI 读取该快照，保证与聊天检索同一份数据、同一套 BM25。MCP 写工具（notes/todos/events）经 `ingest-requests/` 请求文件队列由应用轮询导入落库并 ack，形成闭环。

### 4.4 临时密钥文件

- 位置：`%TEMP%/answermaker-secrets/<requestId>.json`（Unix 0600）
- 内容：单条目的 `id/key/type/account/value/url/ref` 明文 JSON
- 生命周期：用户授权时创建；TTL 15–300 秒（默认 60）；服务端与应用双向清理；`vault_secret_release` 可立即删除
- 协议响应只给路径，不给明文

---

## 5. 核心流程

### 5.1 知识入库与检索

```
文件/链接/POPO → 读取正文 → chunkText(512/80) → SQLite docs + chunks + files
                                                   │
                                      内存切块 → BM25（聊天 / 仅搜索 / RAG）
                                                   │
                                      server/data/knowledge.json → MCP/CLI
```

- 文本类：`.txt .md .csv .json .html` 真实读取；HTML 去标签
- KM/POPO：经 popo-cli 拉正文
- PDF：pdfjs 逐页抽文本层真实入库；无文本层（扫描件）仅登记并提示
- Office（优化项4）：`.docx` 经 mammoth（`src/office.ts`，动态 import 懒加载）抽正文纯文本真实入库；`.xlsx/.xls` 经 SheetJS 只读解析逐工作表转文本（「## 工作表：名」标题行 + 制表符拼行、纯空行压缩）真实入库。只用 read/sheet_to_csv 等只读 API，不执行公式/宏（xlsx 包有已知原型污染告警，故只读使用、不写回）。抽取为空（正文有效字符 < 20）或失败时降级仅登记，文档状态如实写明原因，与扫描 PDF 同口径。状态文案：「已入库（Word 解析）」「已入库（表格解析，N 个工作表）」。自查 `npm run office:check`（jszip 手工拼最小 OOXML docx + SheetJS 写出双表 xlsx，断言抽出文本）。
- 其他格式：仅登记元数据（无切块）
- 每条保留 `origin` 与 `importedAt`，可复制/编辑来源

### 5.2 保险库

```
主密码 → PBKDF2(210k) → AES-GCM key（仅内存）
条目 → value/account 分别加密（独立 IV）→ SQLite vault_items
检索：锁定 → key/type/url；解锁 → 额外解密 value/account
复制：本地解密 → JSON 写入剪贴板（明文不上屏）
```

### 5.3 MCP 检索对齐

- 聊天与 MCP 使用同一份 docs/chunks；BM25 实现三处一致（前端 / Node / CLI）
- `knowledge_search` 与聊天分数、顺序一致
- `search_all` = 文件 + 保险库引用 + 知识库，顺序与聊天卡片一致

### 5.4 MCP 临时取用密钥

```
Agent: vault_get_secret(id|ref, purpose, ttlSec)
  → server/data/secret-requests/<id>.json
  → 应用 2s 轮询 → Toast / 保险库请求卡
  → 用户允许（需解锁）→ 前端解密 → mcp_secret_fulfill
  → 写临时文件 + secret-responses/<id>.json（path/expiresAt）
Agent: vault_secret_status → path（无明文）
Agent: 读取文件使用 → vault_secret_release → 删除文件
```

拒绝 → `denied`；锁定 → 保持 `pending`；10 分钟未响应自动失效。

### 5.5 在线鉴权

- 复用网易 OpenID（CodeMaker 同款），由 `popo-cli` 托管登录/刷新/登出
- AnswerMaker 不保存 token；仅调用 CLI
- popo-cli 调用在应用内串行 + 45s 超时，避免并发锁

### 5.6 本地模型与 Agent

- 启动检测 Ollama：未安装 winget/brew 安装；未运行 `ollama serve`；推荐模型按 VRAM/RAM（8G→7B，4G/16G→3B，其他→1.5B）
- Agent 非交互：CodeMaker `run`、Claude `-p`、Codex `exec -o`、Gemini `-p`；白名单 + 240s 超时 + ANSI 清理
- 聊天把 BM25 片段作为上下文；保险库只传引用

### 5.7 MCP 生命周期

- 应用 `mcp_start` 拉起 `server/mcp-server.mjs`，日志 `server/data/mcp-server.log`
- 端口占用自动顺延；写 `mcp-runtime.json`
- Token：`ANSWERMAKER_MCP_TOKEN` 或 `mcp-token.txt`；轮换后自动重启
- 自检：`initialize` + `tools/list`
- **随主进程关闭（可选，默认勾选）**：MCP 面板勾选「关闭应用时同时停止 MCP 服务」；勾选时 Tauri `RunEvent::Exit` 调用 `stop_if_following` 停止服务，取消勾选则服务继续在后台运行。偏好存 localStorage，启动时通过 `mcp_set_follow_main` 同步给 Rust
- 外部部署可单独运行 MCP 与 CLI，读取同一 `server/data`

---

## 6. 对外接口

### 6.1 MCP 工具（23）

| 工具 | 作用 | 含明文 |
| --- | --- | --- |
| `server_info` / `server_status` | 版本/工具；运行状态与数据量 | 否 |
| `vault_list_refs` / `vault_search` | 保险库引用与元数据 | 否 |
| `vault_get_secret` | 申请临时使用条目，返回临时文件路径 | 否（协议层） |
| `vault_secret_status` / `vault_secret_release` | 查询请求/立即删除临时文件 | 否 |
| `knowledge_search` / `knowledge_list` / `knowledge_get_doc` | 知识库 BM25 / 列表 / 全文切块 | 是（知识库正文） |
| `search_all` | 文件 + 保险库引用 + 知识库 + 系统/笔记/待办统一检索（结果带来源账号标注） | 否（保险库）/是（知识） |
| `files_list` / `files_search` | 文件归档列表 / 名称地址检索 | 否 |
| `link_read` | popo-cli 读取 KM/POPO 正文；可选 `accountId`（归属标注+审计，会话由 popo-cli 托管） | 是（在线文档） |
| `popo_spaces` / `popo_list` | 团队空间 / 云空间目录；可选 `accountId` | 否 |
| `notes_list` / `notes_add` | 速记列表 / 新增（写经 ingest 队列由应用落库） | 否 |
| `todos_list` / `todos_add` / `todos_done` | 待办列表 / 新增 / 完成（写经 ingest 队列） | 否 |
| `events_list` / `events_add` | 日程列表 / 新增（写经 ingest 队列） | 否 |

### 6.2 CLI

```
am vault list|search
am search
am knowledge list|get
am files list|search
am link read <url> [--account <id>]
am popo spaces|ls [--account <id>]
am notes list|add
am todos list|add|done
am events list|add
am mcp status|config|start
am token list|add|revoke
am audit tail [n]
```

### 6.3 Tauri 命令（主要）

- 存储：`db_load_all` `db_load_vault` `db_save_docs` `db_save_chunks` `db_delete_chunks` `db_save_files` `db_save_vault` `db_save_projects` `db_save_links` `db_save_systems` `db_save_notes` `db_save_todos` `db_save_events` `db_save_accounts` `db_save_vault_attachments` `db_mark_migrated` `db_info`
- MCP：`mcp_status` `mcp_start` `mcp_stop` `mcp_rotate_token` `mcp_self_test` `mcp_sync_data` `mcp_secret_pending` `mcp_secret_deny` `mcp_secret_fulfill` `mcp_ingest_pending` `mcp_ingest_ack` `mcp_set_lan` `mcp_tokens_list` `mcp_token_add` `mcp_token_revoke` `mcp_audit_tail`
- POPO：`popo_auth_status/login/refresh/logout` `link_read` `popo_team_spaces` `popo_space_children`
- Ollama：`ollama_status/install/start/pull`
- Agent：`agent_probe/run`
- 通用：`read_text_file` `read_binary_file_base64` `write_text_file` `open_url` `open_path`
- **旧桩（未使用，待清理/实现）**：`vault_list` `vault_upsert` `vault_get_ref` `knowledge_ingest` `chat_send`

---

## 7. 安全模型

- 保险库：WebCrypto 加密后再落库；密钥不可导出、只存内存，锁定即清除；无明文落盘
- MCP：默认无 Token 拒绝；保险库只暴露 `vault://` 引用；密钥取用需应用内逐次授权 + 临时文件 + TTL
- 密钥文件：随机 id、路径校验、Unix 0600；服务端只删除自身目录内文件
- 在线鉴权：凭据由 popo-cli 管理，应用不接触 token
- 已知风险：CSP 为 null（未处理）；临时文件为明文。MCP 暴露面已收敛（V0.3 安全组）：默认只绑定 127.0.0.1、本机模式 CORS 仅限本机来源、局域网需显式开启（开启时 CORS 为 *，靠多客户端 Token + 审计约束）

---

## 8. 已完成功能（V0.2）

- [x] 保险库真实加密、解锁/锁定、复制 JSON、改名、旧明文迁移、自查
- [x] 知识库真实读取/切块/BM25、来源与导入时间、导出
- [x] SQLite 全量迁移（docs/chunks/files/vault），WAL，冷启动验证
- [x] MCP 与聊天检索数据/算法对齐；`search_all`
- [x] MCP 控制面板：真实启停、状态、Token 轮换、自检、配置 JSON、工具清单、随主进程关闭开关
- [x] MCP 临时密钥取用（请求/授权/状态/释放，TTL 清理）
- [x] POPO 个人/团队空间浏览与一键导入（loading/重试/请求序号保护）
- [x] 文件管理：自动归档、溯源、打开、复制、Tab 分组、手动新增不同步 RAG
- [x] Ollama 检测/自动安装/启动/推荐模型下载
- [x] 本地 Agent CLI 嵌入（4 种）
- [x] 聊天：智能检索合并、折叠 RAG 卡片、保险库卡片、轮次列表、纸飞机发送按钮与完整 hover/focus/active
- [x] 主题色 #7f71f1、Font Awesome 图标、无全页滚动 + 自定义滚动条
- [x] 设置：OpenID 状态、Ollama/Agent、SQLite 路径与数据量
- [x] MCP smoke 20/20（POPO 22/22）；Rust 密钥写入单测；`npm run build` 通过
- [x] **项目空间 + 系统导航 + 全局命令面板**（WF1）：projects/entity_links/systems 表；项目聚合文档/文件/密钥/系统/笔记/待办，删除只解关联；导航卡片一键打开/复制凭据（走保险库解锁 + 30 秒清剪贴板）；Ctrl+K/Cmd+K 命令面板聚合 BM25/文件/保险库引用/系统/项目/笔记/待办；聊天命中系统返回系统卡片
- [x] **笔记/待办/日程 + 今日简报 + MCP 写工具**（WF2）：「事务」三 Tab；聊天智能创建（中文相对日期解析器，自查 8/8）；今日简报卡；MCP 新增 7 工具（共 23），写工具经 ingest 队列应用落库闭环；CLI notes/todos/events；smoke 37/37
- [x] **跨设备加密同步 + 密钥健康 + 加密附件**（WF3）：.amsync 零知识同步包（独立同步口令 PBKDF2+AES-GCM，文件头无明文；Node 自查 4/4）；通道三类——本地文件夹（已实现）、同步盘/Git 文件夹（同机制）、自托管服务器端点（已实现：默认端点 https://heytiger.cn/amsync 写死预填、可改自建；账号登录为主路径——POST /auth/register、/auth/login（已有账号后再注册需邀请码）、/auth/logout、GET /auth/me，会话 Token Bearer 鉴权、服务器按账号隔离存储、会话 401 客户端清本地会话提示重登；手动设备 Token 收进高级折叠区作兼容；客户端按契约接通 PUT /package、GET /package/latest、GET /packages、GET /health，推送前断言包体为加密格式拒绝明文，拉取走既有解密+合并；Node mock server 自查 13/13（设备 Token 兼容路径））；按 id+updatedAt 合并、保险库按本地主密码重加密；expiresAt/env/lastUsedAt 健康标注（7 天黄/过期红，简报汇总）；加密附件（会话密钥，≤5MB，MCP 只标 hasAttachment）
- [x] **PDF 正文解析**（WF4）：pdfjs-dist 本地打包 worker；逐页抽文本层真实入库，状态「已入库（PDF 解析，N 页）」；无文本层明确提示「未抽到文本（可能是扫描件）」仅登记；Node 实测抽取通过。Word(.docx) 仍仅登记
- [x] **账号隔离**（WF5）：accounts 表与三类 kind 分组管理；旧 POPO 数据迁移补 accountId 到默认账号「网易 POPO（工作）」；导入前选当前账号、列表徽标与按账号筛选；断开只清该账号（可选移除其文档，默认保留）；聊天/search_all/knowledge_search 结果带账号标注；MCP 在线工具可选 accountId 且审计带 accountId；CLI --account。隔离自查 6/6（迁移/筛选/断开互不影响）。**边界：POPO 会话由 popo-cli 统一托管，多账号会话隔离受 CLI 限制**（数据层隔离已实现，会话层不假装）
- [x] **V0.3 安全组第一批**：MCP 默认本机绑定 + 局域网显式开关与 CORS 收敛（server_status/health 带 bind/lan）；多客户端 Token 与撤销（tokens.json 热加载，CLI 与面板可管理）；密钥取用/鉴权审计（audit.log JSONL + 面板最近 20 条 + CLI audit tail）；剪贴板 30 秒比对后自动清空；保险库闲置 5 分钟自动锁定（可关）；MCP smoke 扩至 28/28

---

## 9. 待开发清单

### P0 — 安全 / 正确性

1. **Rust 保险库实现**：`vault_crypto.rs` 已实现 Argon2id + AES-256-GCM 信封加密并接线（双读单写、按条目 cryptoVer 分发、不强制迁移）；待 Windows `cargo check` 验证编译；后续目标 OS 钥匙串托管 KEK。
2. **MCP 密钥取用审计**：✅ V0.3 已落地：服务端 append-only 写 `server/data/audit.log`（JSONL：ts/client/event/tool/ref/purpose/result），覆盖鉴权失败、工具调用、密钥申请/状态查询/释放；应用授权/拒绝经 Rust 回写同一日志；MCP 面板有最近 20 条只读列表，CLI 有 `audit tail`；绝不记录 Token 值与密钥明文。
3. **多 Token / 按客户端授权与撤销**：✅ V0.3 已落地：`server/data/tokens.json` 多客户端存储（{id,name,token,createdAt,lastUsedAt,revoked}），旧 env / mcp-token.txt 兼容为 default 客户端；服务端按文件 mtime 热加载，撤销即时生效、lastUsedAt 60 秒节流落盘；CLI `token list|add|revoke` 与 MCP 面板均可管理，Token 只在新增时完整显示一次。
4. **临时文件安全加固**：Windows ACL 收紧、应用/服务退出清理、崩溃残留扫描；可选「一次性读取即删除」。
5. **CSP 与 MCP 暴露面**：MCP 暴露面 ✅ V0.3 已落地：默认只监听 127.0.0.1；局域网模式显式开启（`ANSWERMAKER_MCP_LAN=1` / `ANSWERMAKER_MCP_HOST` / 面板开关，开启时启动日志与面板有风险提示）；本机模式 CORS 仅允许 127.0.0.1/localhost 来源，局域网模式保留 *。Tauri CSP ✅ 优化项9 已落地（最小策略 + devCsp，见「优化清单第二批」项9节）；**剩余：CSP 真机回归**——需在真实 Tauri 窗口逐项验证语义模型下载（HF/镜像/CDN）、Ollama 聊天与模型拉取、在线 API 流式、同步推送/拉取、更新检查、主题防闪烁脚本加载，任一被拦需按实际域名精确放宽 connect-src；自定义下载源/自定义同步端点的域名不在白名单内（已知边界）。
6. **崩溃场景的 MCP 回收**：当前仅正常退出时按勾选停止；强杀/崩溃会留下服务进程，需 Job Object（Windows）或父进程看护。
7. **打包可用性**：`server/` 与 Node 运行时未随安装包分发；需 resources/sidecar 打包或内置服务，并在缺 Node 时给出可用方案。
8. **数据库运维**：备份/恢复 UI ✅ 优化项10 已落地（一键 .ambak 整包备份/恢复，见「优化清单第二批」项10节）；剩余：schema 版本迁移、损坏检测与恢复提示。

### P1 — 功能

9. **OpenAI / Claude 真实接入**：✅ 优化项5 已落地（Key 管理入保险库、流式响应、失败回退标注，见「在线模型 API」节）；剩余真实 Key 联调与错误重试策略细化。
10. **流式输出**：Ollama 与 Agent 目前非流式；改为逐 token/逐行展示与可取消。
11. **向量/混合检索**：bge-m3 embedding + sqlite-vec / LanceDB；当前 BM25 全量载入内存，数据量大时内存与延迟上升。
12. **PDF / Word / Excel 解析**：PDF ✅ WF4 已落地（文本层抽取入库，扫描件仅登记）；Word(.docx)/Excel ✅ 优化项4 已落地（mammoth/SheetJS 抽正文入库，见 §5.1）；剩余表格/页级溯源细化。
13. **在线文档自动同步**：ETag/版本校验、权限与删除同步；目前仅手动读取入库。
14. **MCP 能力扩展**：notes/todos/events 写工具 ✅ WF2 已落地（ingest 队列落库）；剩余受控 `knowledge_ingest`、resources/prompts、GET/SSE 与会话、协议版本升级。
15. **保险库匹配识别真实化**：当前候选为模拟结果；需实际扫描 `.ssh`、`.env` 等并预览/去重。
16. **MCP 密钥策略**：可选「已解锁时自动授权（限定 ref/时长）」、按用途模板、一次性凭据、使用后自动 `release`。
17. **设置项**：MCP 监听地址/端口、自动启动、临时文件 TTL 默认值、日志级别 UI。
18. **macOS 适配与打包**：`icon.icns`、权限、Ollama/Agent 路径、SQLite 路径验证。

### P2 — 技术债 / 质量

19. **检索实现去重**：`search.ts` / `mcp-server.mjs` / `cli` 三份 BM25 与分词；抽共享规范 + 黄金用例，防漂移。
20. **DB 写入优化**：`db_save_docs` 每次全表删插；改为增量 upsert + 去抖；命令移出主线程（`spawn_blocking`）；批量导入事务。
21. **文档数据规范化**：`docs.content` 与 `chunks` 重复存储；评估只保留 chunks 或独立镜像表。
22. **错误可见性**：多处 `catch {}`（同步、轮询、存储）静默；增加状态页/重试与结构化日志。
23. **旧代码清理**：`src/components/` 空目录；`types.ts` 旧 `load/save`；`lib.rs` V0.1 桩命令与过时注释；未使用依赖 `aes-gcm`/`argon2`/`base64`（cargo 警告）。
24. **测试与 CI**：仅 MCP smoke + 1 个 Rust 单测；缺前端单测/E2E、密钥授权端到端、迁移回归；建议 CI 跑 `tsc`、`cargo test`、smoke。
25. **localStorage 清理策略**：迁移后旧键长期保留；提供「确认后清除备份」入口。
26. **可访问性与窄屏**：键盘导航、`focus-visible` 已部分覆盖；<1100px 隐藏轮次列表，需平板布局。
27. **依赖与体积**：Node 侧零依赖是优点；前端 Font Awesome 仅 solid；评估图标子集化。

---

## 10. 里程碑建议

### V0.3（安全与可发布）
- P0 全部：Rust 保险库/钥匙串、密钥审计、多 Token、CSP、打包 server、DB 备份与迁移
- PDF/Word 解析、在线文档自动同步
- 流式输出（Ollama/Agent）
- macOS 打包验证

### V1.0（能力与规模）
- 向量/混合检索（bge-m3 + sqlite-vec/LanceDB）
- OpenAI/Claude 真实接入与统一模型层
- MCP 写能力与资源/提示词、协议完整度
- 多客户端授权与审计面板

---

## 11. 已知限制（如实）

- OpenAI / Claude 已接真实 API（优化项5），未配置 Key/失败时回退模拟并标注；**尚未用真实 Key 联调**
- 保险库匹配识别为模拟候选
- `vault_crypto.rs`、`vault_*`/`knowledge_ingest`/`chat_send` 为旧桩
- Word/Excel 已可解析正文（优化项4）；扫描版 PDF 无文本层仅登记；抽不到正文的 Office 文件仅登记
- POPO 多账号**会话**隔离受 popo-cli 限制：登录态由 CLI 统一托管，应用只做数据归属/筛选/断开/审计层隔离
- 同步服务器通道默认端点已上 HTTPS（https://heytiger.cn/amsync）并改为账号登录（会话 Token 按账号隔离）；自建端点若用 HTTP 明文，链路上 Token 明文可见，只建议可信网络使用。浏览器预览下文件夹同步降级为手动导出/导入文件
- 本批新增 Rust 命令（db_save_projects/links/systems/notes/todos/events/accounts/vault_attachments、mcp_ingest_pending/ack、write_text_file、read_binary_file_base64）未在 VM 编译（无 cargo），需 Windows cargo check
- 在线文档仅 KM/POPO 可读；非 KM/POPO 域名仅登记
- BM25 为关键词检索，无 embedding
- MCP 局域网 HTTP 明文传输（Token 鉴权）；CSP 未设置
- 打包版未内置 Node 与 `server/`
- 仅 Windows 实机验证；macOS 未实测
- 「关闭应用时同时停止 MCP」仅在正常退出时生效；强杀/崩溃不触发清理

---

## 12. 快速运行与验证

```bash
npm install
npm run tauri dev          # 桌面端（127.0.0.1:5173）
npm run build              # tsc + vite
npm run mcp:start          # 单独启动 MCP
npm run mcp:smoke          # 39 项；SMOKE_POPO=1 额外测 POPO 在线项
node scripts/sync-check.mjs  # 同步包加解密自查 4/4
npm run cli -- search 关键词
cargo test --manifest-path src-tauri/Cargo.toml   # 含密钥写入单测
```


## 向量检索（项3，已落地）

- 模型：transformers.js ONNX 量化版，本地运行（WASM 推理，无需服务/API Key）。模型目录见下「本地模型管理」节，默认推荐 `Xenova/bge-small-zh-v1.5`（512 维，量化版约 25MB）；查询/文档前缀按各模型官方用法（目录 `queryPrefix`/`docPrefix`，如 bge-zh 查询侧加检索指令前缀、文档侧不加；e5 系列查询 `query: `、文档 `passage: `）。
- 开关：设置「本地模型 / 语义检索（实验）」，默认关；关或模型未就绪时检索与纯 BM25 完全一致。开启时新入库切块自动生成向量（search.saveChunks 钩子），已有文档由设置页回填。
- 存储：SQLite `doc_vectors`（chunk_id + Float32 base64，带 model 字段，不同模型向量互不混用），浏览器回退 localStorage；与 chunks 同生命周期（删文档/删切块同步删向量，db_save_docs 有孤儿清理兜底）。
- 混合排序：候选 = BM25 命中 ∪ 余弦 ≥ 0.35 的向量命中；`hybrid = 0.5 * (bm25/本次最大bm25) + 0.5 * clamp(余弦, 0, 1)`；hybrid 作为 baseScore 进入召回反馈层（项3b 公式/面板不变）。聊天与搜索模式走 `searchKnowledge` 异步入口；命令面板仍用同步 BM25（快速跳转场景，不等模型）。
- 自查：`npm run embedding:check`（Node + transformers.js 实测：cos(相近句)=0.6782 > cos(不相干句)=0.3426，PASS）。

## 本地模型管理（模型管理区，已落地）

- 实现：`src/models.ts`（目录 + 注册表 + 进度聚合 + 状态机，纯逻辑）、`src/modelManager.ts`（下载/取消/删除）、`src/modules/ModelManager.tsx`（设置页 UI）、`src/embeddings.ts`（多模型运行时）。目录（体积为量化版实测：onnx/model_quantized.onnx + tokenizer.json 的 content-length 之和取整，另有少量小文件，以实际下载为准）：

  | 模型 | 维度 | 约体积 | 语言 | 说明 |
  |---|---|---|---|---|
  | Xenova/bge-small-zh-v1.5（默认推荐） | 512 | 25MB | 中文为主 | 速度最快，日常知识库够用；MIT |
  | Xenova/bge-base-zh-v1.5 | 768 | 103MB | 中文为主 | 精度/体积平衡；MIT |
  | Xenova/bge-large-zh-v1.5 | 1024 | 328MB | 中文为主 | 系列精度最高、最慢，建议内存 ≥ 8GB；MIT |
  | Xenova/multilingual-e5-small | 384 | 135MB | 100+ 语言 | 多语言/跨语言；MIT |
  | Xenova/multilingual-e5-base | 768 | 296MB | 100+ 语言 | 多语言精度更高；MIT |

  原计划的 m3e-small/base 在 Xenova 名下无转换版（HF API 401、作者搜索为空，2026-11-27 核对），以同级 multilingual-e5-small/base 替代。各模型卡片在 UI 展示简介、维度、语言、体积、磁盘/内存要求、速度与精度特点、许可证。
- 【手动下载原则】模型只能由用户在模型管理区点「下载」触发，程序绝不自动下载：开启语义检索时若启用模型未下载，`embeddings.ensureModel` 的注册表门禁会拒绝加载、状态置 `not-downloaded`，检索保持纯 BM25，UI 提示去下载。下载用 pipeline 的 progress_callback 聚合成总体进度（百分比/已下载/总大小/滑动平均速度/预计剩余，约 200ms 节流通知 UI）。
- 下载状态近似：transformers.js 的浏览器缓存（Cache Storage `transformers-cache`）没有可靠的枚举/计量 API，「是否已下载/占用大小」以 localStorage 注册表 `am_model_registry` 为准（完成时按各文件 total 汇总 sizeBytes）；注册表与真实缓存不一致时（如手动清过缓存），对该模型删除后重新下载即可恢复。页面重启时残留的 downloading 状态按中断处理回未下载。
- 取消语义（如实）：transformers.js v2 不支持 AbortSignal，取消 = 置取消标志 + UI 立即回未下载 + 按 URL 含模型 id 尽力清 `transformers-cache` 部分缓存；底层请求可能仍在后台跑完，但迟到的进度/完成一律忽略、结果丢弃，不会改回已下载。
- 删除：清该模型缓存条目 + 注册表回未下载；删的是当前启用模型时 extractor 丢弃、语义状态回退 `not-downloaded`（开启时）并提示检索已降级纯 BM25。
- 切换与重建：同一时间只启用一个模型（设置 `am_semantic_settings {enabled, modelId}`，旧格式只有 enabled 时 modelId 缺省回默认）。切换后内存索引按新模型重新过滤（doc_vectors 的 model 字段隔离），新模型向量数 < 全部切块数时模型区顶部出现提示条 + 「一键重建索引」：先 `db_clear_vectors` 清空全部向量（浏览器回退清 localStorage），再用当前模型 backfill 全量重建（带进度）。旧维度向量不会被混用——维度不同余弦无意义，索引不完整期间语义通道只用已有部分、其余走 BM25。
- 下载源（优化项2）：设置存 `am_download_source { hf, hfCustom?, ollamaPrefix? }`（`src/downloadSource.ts`）。语义侧在 pipeline 加载前（`embeddings.ensureModel` 与 `modelManager.downloadModel` 两处）动态 import 后把 `env.remoteHost` 设为所选源：官方 `https://huggingface.co` / 镜像 `https://hf-mirror.com` / 自定义。切换只影响后续下载，已缓存模型不受影响。镜像为第三方站点（与 HF 官方无关），文件一致性由 transformers.js 加载校验兜底，本应用不对镜像可信度背书，UI 已注明。
- 机器适配徽标（优化项3）：与聊天侧同一套机器信息（`machineInfo.ts`）与徽标样式，判定在 `modelFit.assessEmbeddingFit`：运行内存无目录基准，按经验公式估算 `estRamGB = 量化体积(GB)×4 + 0.3GB 基础开销`（明示经验估算）——内存 ≥ estRam 过关、≥ estRam×0.7 为 tight、低于为 no、未知封顶 tight；磁盘按体积直比（剩余不足直接 no）；向量维度与速度只写说明行、不参与判定。机器信息完全取不到（内存与磁盘均未检测到）时徽标显示「未检测到机器信息」，不假判。自查并入 `npm run fit:check`（低配/高配两档 × small/large + 磁盘不足 + 未检测到）。
- 自查：`npm run models:check`（目录完整性/进度聚合数学/状态机/注册表往返/下载源映射 + bge-small 真实 pipeline 加载，PASS）。

## 聊天本地模型管理（Ollama 模型管理区，已落地）

- 实现：`src/chatModels.ts`（目录 + pull 进度聚合 + tag 匹配 + 当前模型持久化，纯逻辑）、`src/ollamaModels.ts`（已安装列表/拉取/取消/删除/回退，运行时）、`src/modules/ChatModelManager.tsx`（设置页 UI，紧跟语义模型管理区之后）、`src/modules/Chat.ts` 的 `ollamaChat` 与管理层共用基础地址常量 `OLLAMA_BASE=http://localhost:11434`。目录以 Qwen 为主（体积为 Ollama 官方库常见约数、统一标「约」，以实际拉取为准；许可证不确定的条目写「以 Ollama 模型页为准」）：

  | 模型 tag | 参数量 | 约体积 | 建议内存 | 说明 |
  |---|---|---|---|---|
  | qwen2.5:0.5b | 0.5B | 0.4GB | ≥2GB | 极轻量，简单问答/摘要 |
  | qwen2.5:1.5b | 1.5B | 1.0GB | ≥4GB | 入门平衡点 |
  | qwen2.5:3b（默认推荐） | 3B | 1.9GB | ≥4GB | 默认聊天模型，中文好、体积小 |
  | qwen2.5:7b | 7B | 4.7GB | ≥8GB | 主力对话，长文 RAG 更强 |
  | qwen2.5:14b | 14B | 9.0GB | ≥16GB | 高质量长文分析 |
  | qwen2.5:32b | 32B | 19GB | ≥32GB | 系列最强，仅大内存/大显存 |
  | qwen2.5-coder:7b | 7B | 4.7GB | ≥8GB | 代码生成/补全/排错 |
  | qwen3:4b | 4B | 2.5GB | ≥6GB | Qwen3，思考模式可切换 |
  | qwen3:8b | 8B | 5.2GB | ≥10GB | Qwen3 中坚，推理均衡 |
  | llama3.1:8b | 8B | 4.7GB | ≥8GB | 英文/通用生态基线 |
  | gemma3:4b | 4B | 3.3GB | ≥6GB | 轻量多模态（可识图） |

- 状态来源（与语义模型不同）：「已下载/占用大小/已安装列表」一律以 Ollama 服务 `GET /api/tags` 的真实数据为准，不做本地注册表近似；服务未运行时整区提示并给出启动指引（下方「本地模型（Ollama）」卡片一键安装/启动，或手动 `ollama serve`），不假装能下载。不在目录内的已安装模型在「其他已安装模型」小列表里给大小与选用/删除。
- tag 匹配与 `OllamaBootstrap.hasModel` 同一规则：已安装名等于 tag 或等于 `tag + ":latest"`（反向亦然），目录状态、当前模型判定、删除回退都走这条规则。
- pull 进度与真取消：`POST /api/pull {stream:true}` 逐行解析 NDJSON，多 digest 按最新 completed/total 汇总不重复计数，percent 历史最大值兜底保证单调不减，带速度/ETA 与状态文案中文化（pulling manifest→正在获取模型清单、verifying→正在校验文件完整性等），约 200ms 节流通知 UI；流中出现 `error` 字段即置下载失败。取消用 AbortController **真中断** fetch（与语义模型的「取消意图」不同）：UI 立即回未下载；Ollama 服务端可能残留部分层，由 Ollama 自行管理、重拉时可续传复用，本应用不额外清理。
- 当前模型持久化：localStorage `am_chat_model`（默认 `qwen2.5:3b`），`setChatModel` 广播 `am:chat-model-changed`，聊天区监听同步；聊天区工具栏改为已安装模型下拉（来自 /api/tags，含「自定义…」手输项与当前未安装值的提示项，列表拉不到时退回原文本输入）+「管理模型」入口（切到设置页本区）。启动时的硬件推荐值只在用户从未保存过选择时套用（会话内、不落盘），OllamaBootstrap 的就绪回填也不落盘。删除当前聊天模型后自动回退到任一剩余已安装模型（都没有时回默认 qwen2.5:3b）并广播，UI 给提示。`ollamaChat` 调用与失败模拟回退逻辑不变。
- 仓库前缀（优化项2，高级）：Ollama 官方没有公共镜像机制，不虚构镜像地址。设置 `am_download_source.ollamaPrefix` 非空时，pull 的模型名拼为 `<prefix>/<tag>`（私有仓库 / hf.co 风格路径的兼容仓库），状态仍按目录 tag 跟踪；带前缀拉到的模型名不与目录 tag 匹配，会出现在「其他已安装模型」里选用/删除。ChatModelManager 顶部有输入框与如实说明，默认留空走官方。
- 自查：`npm run chatmodels:check`（目录完整性/进度聚合数学/tag 匹配/持久化往返/仓库前缀拼接，PASS；本机无 Ollama 时真实 /api/tags 探测 SKIP 不算失败）。
- 机器适配比对（`src/machineInfo.ts` + `src/modelFit.ts`）：每张目录卡片按本机配置给出 ✓适合 / ⚠勉强 / ✗不建议 徽标与原因行（内存/磁盘/GPU/速度各一行，含本机数值与要求数值对比），区域顶部有一行「本机配置」摘要。机器信息来源：桌面端 Rust `machine_info` 命令——内存/显存/GPU 名复用 `ollama.rs` 与 `ollama_status` 相同的 `hardware()` 探测口径（CIM 内存、CIM GPU 名、nvidia-smi 显存），另加 CIM CPU 物理核数/名称与模型目录所在盘剩余空间（DriveInfo / df）；浏览器预览回退为 `hardwareConcurrency`、`deviceMemory`（Chrome 上限 8，近似值）、WebGL renderer GPU 名，显存/磁盘为 null，UI 明示「浏览器环境下为近似值」。判定口径（`assessModelFit` 纯函数）：以目录 `ramGB`/`sizeGB` 为基准——内存 ≥ ramGB 过关；≥ sizeGB×1.3（最低线）但 < ramGB 为 tight；低于最低线为 no；freeDiskGB 已知且 < sizeGB 直接 no；检测到显存 ≥ sizeGB 标「可 GPU 加速」，否则按 CPU 推理按参数量分档给 tok/s 经验预估（文案明示经验值）；内存未知时整体封顶 tight。限制如实：显存只探测 NVIDIA 独显（nvidia-smi），AMD/Intel 独显与核显共享内存场景无法给出显存数、按 CPU 估算；「其他已安装模型」不在目录内、缺 ramGB 基准，不做判定、只注明体积。自查：`npm run fit:check`（三档假机器 × 多模型判定矩阵 + 磁盘不足/未检测到兜底）。


## 在线模型 API（优化项5，已落地代码侧，未做真实联调）

- 实现：`src/apiProviders.ts`（配置/Key 存储/流式调用）+ `src/modules/ApiProvidersPanel.tsx`（设置页「在线模型 API」卡片）+ `src/streaming.ts` 的 SSE 解析（与 Ollama 的 NDJSON 解析同文件共用增量渲染机制 `App.streamAssistant`）。
- 配置：localStorage `am_api_providers { openai?, anthropic? }`，每家 baseUrl + 模型名；默认 openai = `https://api.openai.com` + `gpt-4o-mini`，anthropic = `https://api.anthropic.com` + `claude-sonnet-4-5`，设置页可改（兼容自建/中转 baseUrl）。
- Key 存储口径：优先保险库——已设主密码且已解锁时存为保险库条目（type=`api key`，key 名 `openai-api-key` / `anthropic-api-key`，加密落盘，读取时现场解密），设置页只显示「已存入保险库」；保险库不可用（未设置/已锁定）时回退 localStorage `am_api_keys` 明文，设置页红字明示「本机明文存储，风险自担」。Key 绝不写日志/审计。保险库里有 Key 但当前锁定时，聊天回退模拟并标注原因（解锁后可用）。
- 调用：OpenAI `POST {baseUrl}/v1/chat/completions`（Bearer，stream:true，SSE 解析 `choices[0].delta.content`、`[DONE]` 收尾）；Anthropic `POST {baseUrl}/v1/messages`（`x-api-key` + `anthropic-version: 2023-06-01` + `anthropic-dangerous-direct-browser-access: true`，stream:true，解析 `content_block_delta` 的 `text_delta`；消息先经净化：去开头 assistant、合并连续同 role 以满足交替要求）。RAG context 注入与 ollamaChat 同一拼法（user 消息插在最后一条用户消息之前）。
- 失败语义（诚实标注传统）：无 Key → 模拟回复 + 标注「未配置 API Key，当前为模拟回复」；保险库锁定 → 标注锁定原因；请求开始前失败 → 回退模拟 + 标注「请求失败（原因），已回退模拟」；流中途失败 → 保留已生成部分 + 尾部标注「（连接中断，已保留部分回复）」，不回退。
- 自查：`npm run stream:check` 中 SSE 部分（OpenAI/Anthropic fixture 事件流拼接、跨 chunk 切分、error 抽取）。
- **未做真实 API 联调**：开发环境无真实 Key，上述链路只过了类型/构建与解析器自查；待用户在设置页填入 Key 后实测（重点看 Anthropic 浏览器直连头与两家 SSE 实际事件形状）。

## 聊天记录持久化（优化项6，已落地；Rust 侧待 cargo check）

- 存储：桌面端 SQLite 新表 `chat_sessions`（id/title/created_at/updated_at/model/mode）与 `chat_messages`（session_id/idx/role/kind/text/created_at + `data` 列）。核心字段列存供列表/搜索，消息完整 JSON 存 `data` 保真恢复（命中卡片等附加字段都在里面——取舍：不为每个附加字段建列）；消息本身无独立时间戳，`created_at` 记会话创建时间（近似，仅供排序/排查）。命令 `db_save_chats`（整表替换，照 `db_save_feedback` 模式）。浏览器回退 localStorage `am_chats`（db.ts KEYS 同步扩展，快照含 `chats`）。
- 行为：会话 id 在首次发送时生成，标题取首条用户消息前 30 字（`src/chats.ts` 纯函数）；消息变化后防抖 800ms 落盘（流式增量合并保存）；启动恢复最近一次会话（按 updatedAt 倒序第一条）；仅 `send()` 产生的变更触发落盘，恢复/打开历史本身不重写 updatedAt。
- UI：聊天区右侧轮次栏加「新建对话」（归档当前、开新会话）与「历史会话」面板：列表含标题/时间/轮数/模型，支持按标题或消息内容关键词搜索过滤（`filterChatSessions`）、点开恢复（连同模型/模式）、删除单条（二次确认）。
- **同步包（.amsync）默认不纳入聊天记录**：避免同步包随对话增长膨胀、且聊天内容多为临时问答；优化项8 起提供可选开关（同步面板「同步聊天记录」，默认关），开启后整会话随包同步并按 id+updatedAt 合并，见「优化清单第二批」项8节。
- 自查：`npm run chats:check`（标题截断/搜索过滤/序列化往返与容错/合并排序）。Rust 新命令 `db_save_chats` 与建表语句仅源码级审查，**列入待用户 Windows cargo check 清单**。

## 聊天流式输出（优化项1，已落地）

- Ollama 聊天改流式：`Chat.ollamaChatStream`（`POST /api/chat stream:true`，`src/streaming.ts` 的 `NdjsonParser` 处理跨 chunk 半行）逐 token 回调；非流式 `ollamaChat` 保留作代码回退路径。App 发送流程先插入空占位消息，增量经共用 `streamAssistant` 按 ~50ms 节流刷新；流开始前失败走原有本地回退（标注不变），流中途失败抛 `StreamPartialError` 保留部分回复并标注「（连接中断，已保留部分回复）」。RAG/仅搜索模式行为不变。自查 `npm run stream:check`（NDJSON 部分）。
- 回复展示（Markdown + 停止生成 + 滚动跟随）：assistant 正文经 `src/markdown.ts` 渲染（marked 解析 → DOMPurify 消毒后注入；链接统一补 `target="_blank" rel="noopener noreferrer"`，与 HitCard 打开来源口径一致；用户消息保持纯文本）。流式半成品容错：marked 按 EOF 自然收尾，另对渲染副本在代码围栏为奇数时临时补闭合（不改原文）。流式中的尾部消息带 CSS 闪烁块光标。停止生成：`ollamaChatStream`/`streamApiChat` 接受可选外部 `AbortSignal`，经 `streaming.linkExternalAbort` 与内部超时合并，任一触发即中断；用户停止抛 `StreamPartialError(stopped=true)`，尾注「（已停止生成）」且已生成部分照常保留落盘；非流式回退路径（ollamaChat/Agent/mock）不提供停止。滚动改为「贴底才跟随」（距底 < 80px 判定）：流式增量仅在贴底时拉底，用户上翻后出现「回到底部」圆钮恢复跟随，发送新消息强制恢复贴底。自查 `npm run md:check`（渲染结构/半成品容错/消毒剥离）。
- 参考来源收纳（`src/modules/MessageRefs.tsx`，HitCard 及高亮辅助自 App.tsx 迁入、交互未改）：每条 assistant 消息的文档片段/文件/保险库/系统四类命中与来源文档名合并为可折叠的「参考来源」区，标题行带分类计数摘要（按总数计）；默认展开规则 `refsDefaultOpen`：`kind==="search"` 默认展开（命中即答案本体），其余默认收起，总数为 0 不渲染；展开状态按消息独立、组件内保存，历史恢复后按同一规则取默认。展开区按系统/文件/保险库/文档片段分组渲染原卡片，来源 badges 置于展开区顶部；createdItems 与保险库锁定提示不收纳、保持原位置。文档片段组带 Top-N 收束：组标题行右侧下拉（Top 1 / Top 3 / Top 5 / 全部，`topOptions` 按总数裁剪——只保留小于总数的档位并恒加「全部」，总数 ≤ 1 不显示），默认 Top 1（hits 已按综合分排序、按原顺序截断），按消息独立不落盘、历史恢复回默认；组标题区分「共 N 条 · 展示 M 条」（M<N 时）。其余三组整组展示。自查并入 `npm run md:check`（refsDefaultOpen / topOptions / defaultTopN 断言）。

## 暗色模式（界面批·项1，已落地）

- 主题偏好（`src/theme.ts`）：`system | light | dark`，存 localStorage `am_theme`（默认 system）；纯函数 `resolveTheme(pref, systemDark)` 计算实际主题，写入 `<html data-theme>`；system 时经 `watchSystemTheme` 监听 `matchMedia("(prefers-color-scheme: dark)")` 实时切换。入口两处：侧栏底部主题按钮（循环 system → light → dark，title 显示当前态）与设置页「外观」三选一单选，共用 `useThemePref`（广播 `am:theme-changed` 同步）。防闪烁：主题脚本在 CSS 加载前按同一逻辑（key 同为 am_theme）先定 data-theme；该脚本原内联于 index.html，优化项9（CSP）起外置为 `public/theme-init.js`，与 theme.ts 两处修改需同步（文件头已注释）。
- 样式收敛（styles.css）：核心表面色收敛到变量（--bg/--surface/--surface-2/--border/--border-soft/--border-strong/--text/--text-2/--hint/--muted/--code-bg/--overlay，浅色值即原硬编码值），`:root[data-theme="dark"]` 给整套暗色值（含 accent 提亮与 color-scheme: dark）；顶栏/侧栏、聊天区与 Markdown（.msg .md 的 pre/code/表格/引用）、卡片、弹窗、同步面板、设置区、命中卡片均走变量。语义 pastel（错误/警告/成功底色、vault-hit、stop 按钮、徽标变体、命中高亮 mark、滚动条）不走表面变量，暗色下以 `[data-theme="dark"]` 覆盖块逐项压暗。少数零散硬编码保留：阴影 rgba(31,45,90,…)、命令面板（设计上恒为深色面板，--panel 回退值）、焦点描边 #a99cf7/#b9b0fa、占位符灰 #a7aec1、品牌渐变 #a78bfa 等，两主题下均可读。
- 自查 `npm run theme:check`：resolveTheme 四组合、偏好读取容错、styles.css 暗色核心变量齐全、index.html 引用外置 theme-init.js 的顺序断言（项9 后由内联断言适配为外置脚本断言）。

## 回复操作条（界面批·项2，已落地）

- assistant 消息底部（参考来源区之后）低调操作条 `.msg-actions`（灰字小按钮、容器 hover/focus 才全显）：复制全文（复制原始 Markdown 文本，「已复制」短反馈，口径同 HitCard）、导出 Markdown（文件名由 `chats.exportReplyFileName` 生成：优先会话标题、其次回复首行，清洗非法字符并截断 40 字；桌面端 `@tauri-apps/plugin-dialog` 的 save 对话框 + `write_text_file` 写出，浏览器回退 Blob 下载；取消对话框不报错）、重新生成（仅最后一条 assistant 且其前存在 user 消息时显示）。
- 发送流程抽出共用入口：原 `send()` 主体改为 `runConversation(q, base, sendMode)`，composer 发送与重新生成共用同一条路径（分流/回退/落盘逻辑一份）；重新生成以原 user 消息文本与该消息记录的 kind（当时模式）调用，base 为截断到该 user 消息之前的数组，新回复替换旧回复。纯逻辑在 `src/chats.ts`：`prevUserIndex`（定位原问题）、`truncateAt`（截断）、`exportReplyFileName`，断言并入 `npm run chats:check`。
- user 消息「编辑重发」：截断该消息及其之后全部消息，文本回填 composer 并聚焦，用户改完自行 Enter；截断同样置 chatDirtyRef，防抖落盘保存的是截断后数组（与发送同一条落盘路径）。流式/发送中（sending）操作条按钮禁用，正在流式生成的最后一条回复整条操作条隐藏；不干扰参考收纳区与 Top-N 交互。

## 首次启动向导（界面批·项3，已落地）

- 组件 `src/modules/Onboarding.tsx`：全屏遮罩向导（走主题变量，暗色可读），步骤条 ① 保险库主密码 ② 聊天模型 ③ 数据同步 ④ 完成；每步可「跳过这一步」，头部 × 与底部「跳过整个向导」随时退出。触发：localStorage `am_onboarded` 未设置时 App 在数据加载完成（ready 且无 bootError）后自动打开；关闭（完成/跳过同一出口）写 `am_onboarded=1` 不再自动弹；设置页「重新打开设置向导」按钮手动打开不受 flag 限制（经 App 的 onOpenOnboarding 回调）。
- ① 主密码：已初始化（hasVaultMeta）显示已设置状态（附当前是否解锁）直接下一步；未设置时内嵌表单（密码 + 确认，至少 8 位、两次一致，与保险库页同一校验口径），调用 `crypto.setupMasterPassword` 既有函数完成设置与解锁，不另写加密。
- ② 聊天模型：进入本步时经 `ollamaModels.fetchInstalled` 探测 Ollama 与已装模型，已装时给下拉选择、选择即 `setChatModel` 落既有 `am_chat_model` 并广播同步聊天区；服务不可用/无模型时如实提示可跳过、稍后配在线 API 或在设置页下载，本步不阻塞。
- ③ 同步：只读 `loadSyncSettings()` 的登录态（sessionToken/accountEmail），已登录显示账号，未登录给「去设置页登录」按钮（关闭向导并跳设置页），不新写登录逻辑。④ 完成页汇总三步状态（已设置/未设置、当前模型、同步登录态）与补做入口说明，「开始使用」关闭。

## 优化清单第二批（项4–11）与两项界面修复（已落地）

### 生成信息小字（项4）

- `ChatMessage.meta?: GenMeta { model, durationMs, tokens?, tokPerSec? }`（types.ts），随消息 JSON 落盘、恢复后照常显示。数据来源：Ollama 流末帧 `eval_count`/`eval_duration`（`streaming.ollamaStreamStats` 回收，tok/s = count/(duration/1e9)）；OpenAI 请求带 `stream_options.include_usage` 取末帧 usage 的 completion_tokens，Anthropic 取 `message_delta` 的 usage.output_tokens，两家速度按流全程耗时折算（`streamApiChat`/`consumeSseStream` 的 onStats 回调）；无 usage 的提供方/非流式路径（本地 Agent、本地检索、回退）只记 model + durationMs（从发送到落字计时）。`runConversation` 统一组装，流式在 `streamAssistant` 落字后补到最后一条消息。
- 展示：assistant 气泡底部（操作条上方）一行小字，`chats.formatGenMeta` 格式化为「模型 · 耗时 · 速度」，缺失项省略、全缺不渲染。自查并入 `npm run chats:check`（格式断言 + meta 序列化往返）与 `npm run stream:check`（三家统计抽取）。

### 保险库匹配识别做真（项5）

- 新纯函数模块 `src/vaultParse.ts`：`parseVaultCandidates(text, sourceName?)` 在本地解析粘贴文本/密钥文件文本，替代原 Vault 页的写死模拟候选（模拟代码与文案已删除）。支持：① .env 键值对（注释/空值/纯配置噪声过滤、引号剥离、按名推断类型与建议 key）；② JSON 对象（字符串键值展平、嵌套下钻一层）；③ 中英文标签行（账号/密码/密钥/令牌/网址 + 冒号或等号），账号行与相邻（≤4 行）密码行配对为一条 account 候选（account+value 不可拆分），孤立密码行产待补账号候选，孤立账号行不产候选，网址行吸附到相邻候选；④ 强格式启发式（sk-/ghp_/github_pat_/AKIA/xox/AIza/JWT）与 PEM 私钥/证书块。每候选带 confidence（high/medium/low）、来源行号与识别依据 note。
- UI：保险库页「匹配识别录入」改为粘贴文本框 + 文件选择（读文本本地解析），候选可勾选并可改 key/类型/账号后确认导入（key+type 去重，低置信默认不勾选）；解析为空时如实提示「未识别出候选」。安全：解析器无日志/审计副作用，value 只在内存候选里流转，列表不上屏明文（只显示字符数）。自查 `npm run vaultparse:check`（四类 fixture + 配对 + 空/噪声）。

### 保险库健康检查（项6）

- 新纯函数模块 `src/vaultHealth.ts`：`analyzeVaultHealth(items, now?)`，仅在保险库解锁后由用户手动点击触发，对 `decryptAllItems()` 的内存明文运行，结果只存组件内存、不落盘。检查四类：① 同值复用（account/api key/token 类按值分组，≥2 条互报对方 key 名，high）；② 弱口令（`assessStrength` 分档：<12 位/字符集单一/命中常见弱口令词表为 weak 才报，命中词表或 <8 位为 high）；③ 过期/临期（expiresAt 已过 high、≤7 天 medium，沿用简报口径）；④ 空值（high）/疑似占位符（medium）。**安全红线：Finding 只含条目 key 名与问题描述，绝不含 value**，自查有专门断言（结果序列化后不得出现任何 fixture 值）。UI 在保险库页「健康检查」卡：未解锁提示先解锁，解锁后手动开始、按等级列出条目名+问题+建议；锁定即清结果。自查 `npm run health:check`。

### 命令面板语义检索（项7）

- Ctrl+K 面板文档类结果改两段式：BM25 同步即时出（行为不变）；语义启用且模型就绪时，输入防抖 250ms 后异步跑 `searchKnowledge` 混合检索，回来后经 `src/paletteSearch.ts` 的 `mergePaletteDocHits` 合并重排（混合顺序优先、带 vecScore 的结果打「语义」徽标、BM25 独有项补后、截断 5）。竞态用 `QueryGuard` 序号守卫（旧查询结果不得覆盖新查询；面板关闭 invalidate 在途请求），且组件只采纳与当前 query 一致的异步结果。语义未就绪/失败静默保持 BM25。其它分类（系统/文件/保险库/项目/笔记/待办）行为不变。自查并入 `npm run models:check`（QueryGuard + 合并断言）。

### 聊天记录纳入同步（项8，可选开关）

- 同步面板 ②「同步通道」卡加开关「同步聊天记录」，存独立键 `am_sync_include_chats`（默认关；`sync.loadIncludeChats/saveIncludeChats`）。开时 `buildPayload` 附带 `chats`（全部会话，`SyncPayload.chats?`），包头 counts 含 chats；关时 payload 不带该字段，与此前行为完全一致。导入合并（App `mergeSyncPayload`）：包内有 chats 时按会话 id + updatedAt 经 `mergeById` 合并（新者胜、同 id 不重复追加）并整表落盘；旧包无 chats 字段则完全不动现有会话。自动同步的数据签名仅在开关开时计入 chats。聊天记录仍走同一零知识加密通道；默认不同步的理由（包体积）与开关文案在面板内明示。自查并入 `npm run syncpanel:check`（开关往返、开关关时包无 chats、开时往返保真、合并去重/新者胜、远端较旧不覆盖）。

### Tauri CSP 收紧（项9）

- `src-tauri/tauri.conf.json` 的 `app.security.csp` 由 null 改为最小策略，`devCsp` 保持宽松供 Vite HMR。逐指令理由：
  - `default-src 'self'`：默认只信本机打包资源，兜底收紧未单列的指令。
  - `script-src 'self' 'wasm-unsafe-eval'`：脚本只许本地文件；`'wasm-unsafe-eval'` 是 onnxruntime-web（语义模型推理）编译 WASM 的必需项，不放行普通 eval。**配套改动**：主题防闪烁脚本原内联在 index.html，CSP 下会被拦，已外置为 `public/theme-init.js`（逻辑与 theme.ts 同步的注释保留在该文件头），`theme:check` 断言已同步适配。
  - `style-src 'self' 'unsafe-inline'`：现有组件大量使用内联 style 属性与 style 标签（React 样式、字体），只能放行 inline 样式（样式注入风险远低于脚本）。
  - `img-src 'self' data: blob: https:`：文档图片/头像含远程 https 图与 data/blob 本地图。
  - `font-src 'self' data:`：Font Awesome 字体随包本地加载（含 data 兜底）。
  - `connect-src`：`'self'`（Tauri 内部/本地资源）、`http://127.0.0.1:*` 与 `http://localhost:*`（Ollama 11434、MCP 7361 等本机服务，端口不限）、`ws://127.0.0.1:* ws://localhost:*`（本地 ws 与 dev 残留）、`https://api.openai.com`、`https://api.anthropic.com`（在线模型）、`https://huggingface.co`、`https://hf-mirror.com`、`https://cdn-lfs.huggingface.co`、`https://*.hf.co`（HF 模型文件与 LFS CDN 的实际下载链路）、`https://heytiger.cn`（同步服务与 updater 端点）。
  - `worker-src 'self' blob:`：transformers.js 的推理 worker 由 blob 创建。
  - `object-src 'none'`、`base-uri 'self'`、`frame-ancestors 'none'`：禁插件对象、禁 base 篡改、禁被内嵌。
  - **已知边界**：自定义下载源（任意 HF 镜像域名）与自定义同步端点（非 heytiger.cn 的自建端点）不在白名单内，使用这些高级项时需同步放宽 connect-src；这是「精确放行」取舍下的已知限制。
  - **未在真实 Tauri 窗口验证**：CSP 只过了配置与前端构建，真机回归清单见待开发清单 P0 与本节末尾说明。

### 一键本地备份/恢复（项10）

- 新模块 `src/backup.ts`（纯逻辑）+ `src/modules/BackupPanel.tsx`（设置页「数据与备份」分类）。导出一个 `.ambak` JSON（format=`answermaker-backup`、version=1、exportedAt），覆盖：业务数据（项目/关联/系统/笔记/待办/日程/账号）、知识库文档 + 切块正文（**向量不备份**，恢复后经 `search.saveChunks` 写回时触发重建）、文件索引、聊天记录、保险库密文存储（`crypto.exportVaultStore` 出 meta + 密文条目，未解锁也能备，明文永不进备份）、保险库附件（密文记录）、设置快照（白名单 `SETTINGS_SNAPSHOT_KEYS`）。
- **排除清单**（docs 与 UI 同口径）：`am_sync_pass`（记住的同步口令）、`am_api_keys`（明文 API Key 回退存储）、`am_sync_settings` 内的 sessionToken/serverToken/sessionExpiresAt（快照时剥离）、`am_vault`（V0.1 旧版明文）、`am_doc_vectors`（向量可重建）。备份文件本身未加密，UI 提示存放在可信位置。
- 恢复：选文件 → `parseBackupFile` 校验（format/version 不符拒绝、缺段按空补齐）→ 展示摘要（导出时间 + 各部分条数）→ 二次确认覆盖 → App `restoreBackup` 按各存储既有保存路径写回（状态 setter 的落盘 effect、chats 整表保存、切块 initChunks + 逐文档 saveChunks、保险库 `crypto.restoreVaultStore` 整库替换密文并锁定——恢复后需用备份来源主密码解锁、设置快照只写白名单键）。取舍：保险库缺批量密文写入入口，故在 crypto.ts 新增整库导出/恢复两个函数而非逐条 importVaultItem（后者会用本机口令重加密、改变密文归属）；部分设置（如同步登录态被剥离、主题）在恢复后需重启应用完全生效，恢复结果文案有明示。自查 `npm run backup:check`（组装/摘要/快照白名单与脱敏/排除键/解析校验）。

### 分区懒加载（项11）

- App.tsx 中非聊天分区（Vault/Knowledge/Files/Systems/Projects/Tasks/Mcp/Settings）改 `React.lazy` + 统一 `Suspense` 占位（「正在加载该分区…」）。主 chunk（dist 入口）由 1,037,739 B 降至 361,418 B（−65%）；拆出 chunk：Knowledge ≈530KB（含 pdf/mammoth 等重依赖）、Settings ≈88KB、Vault ≈27KB、Mcp ≈12KB、Tasks ≈9KB、Projects ≈6KB、Files ≈6KB（Systems 较小并入共享 chunk）。
- 自动同步触发点核查：自动推送与挂载比对逻辑在 SyncPanel 内，本就只在进入设置页（Settings 挂载）时运行，懒加载只把首次进入的挂载推迟到 chunk 到达（毫秒级），触发点不变，故未向 App 层搬移；`syncSession` 等模块级单例是独立模块、不受组件懒加载影响。切页首次加载闪烁由 Suspense 占位兜住。全量自查无回归（各 check 均直打包叶子模块，不依赖 App 的导入方式，无需适配）。

### 界面修复：历史会话卡片布局

- 现象（用户真机截图）：历史面板会话卡片把标题/时间元信息/删除按钮挤在一行 flex 里，元信息被压成窄列逐字断行、删除按钮被压成一字宽。修复：卡片改两行结构（第一行标题 flex:1+min-width:0+省略号、删除按钮 flex-shrink:0+nowrap 并保留原二次确认；第二行元信息整行小字、min-width:0、overflow-wrap 合理设置），新类名 `.history-item/.history-item-top/.history-open/.history-del/.history-meta`，不再复用 `.round-item` 的单行布局；顺带给搜索框（width:100%+box-sizing+min-width:0）与「新建对话/收起历史」按钮行（`.rounds-actions` flex-wrap + 按钮 nowrap）做同类防护。纯 CSS/结构修复，数据与交互逻辑未动；暗色走既有主题变量。**代码审查级修复，真机观感待用户复核。**

### 设置页分类标签重排

- 设置页改左右布局：左侧分类导航（粘性定位；窄窗口 <900px 改顶部横向滚动条），右侧只显示当前分类（组件 state，不落盘）。分类与归属：① 外观（主题三选一 + 重开向导）② 账号与数据（账号隔离面板 + POPO/KM 在线内容登录）③ 同步（SyncPanel 整体 + 聊天记录同步开关在面板 ② 卡内）④ 模型（语义模型 + 聊天模型 + Ollama 运行时（CollapsibleSection 默认折叠，沿用）+ 在线 API + 本地 Agent CLI）⑤ 检索与反馈（召回反馈体检）⑥ 数据与备份（备份/恢复）⑦ 系统与关于（应用更新 + 本地数据与安全）。全部既有区块无一遗漏，功能与数据流零改动。
- 状态保持：同步分类采用「首次打开后保持挂载」——`syncVisited` 置真后 SyncPanel 常驻、仅以 display:none 隐藏，面板临时状态与自动同步挂载比对不因切分类丢失；其余分类正常卸载重挂（其状态本就在各自数据层/单例中）。视觉：分类标题（.settings-cat-title）+ 卡片标题 + 说明小字三级层次，分类内卡片统一 margin-bottom。暗色走主题变量。**纯布局重排，真机观感待用户复核。**

## 安装包与自动更新（项4，已落地代码侧）

- bundle.resources 打包 server/ 与 cli/；mcp.rs 路径候选打包内优先、开发回退；数据目录可写探测，安装目录只读时回退 %APPDATA%/AnswerMaker/mcp-data 并以 ANSWERMAKER_DATA_DIR 注入服务端进程。
- Node 不打包：启动检测 node_version，未装时报错与 MCP 面板都给安装指引。
- updater：tauri-plugin-updater + tauri-plugin-process 已注册，公钥在 tauri.conf.json，端点 https://heytiger.cn/updates/{{target}}/{{current_version}}，createUpdaterArtifacts 已开；私钥在工作区 .updater/（gitignore）。代码签名无证书跳过（SmartScreen 提示已写进设置页与 README）。
- 待联调：服务器 /updates/ 静态目录与 latest.json 发布流程需在首次正式发版时在服务器侧落地并实测一次完整升级。


## 同步增强（项5/6/7，已落地）

- 登录设备管理（项5）：会话带 id；`GET /auth/sessions` 列本账号设备（current 标记，不回 token/hash，旧会话惰性补 id），`DELETE /auth/sessions/:id` 踢下线（当前会话 403 cannot_revoke_current）。SyncPanel 账号卡下有设备列表。服务端本地实测：双登录→列表→吊销另一台→该会话 401，通过。
- 自动同步与冲突提示（项6）：SyncSettings.autoSync 默认关；开启且本会话口令验证通过时，数据签名（七类负载的长度+djb2 哈希）变化后防抖 15 秒静默推送（pushCore 与手动共用），失败只更新状态行。面板挂载时查最新版本：服务器较新且本地无变更→可拉取提示；两边都有变更→冲突条（双方版本/时间 + 拉取合并/推送按钮）。拉取合并后的签名由采纳机制写为新基线，不误报本地变更。
- 版本回滚（项7）：`GET /package/v/:version` 返回指定版本原文（不存在 404 version_not_found）；客户端 pullVersionFromServer 复用解密路径，版本列表里非最新版可「回滚到此版本」，走 onMerge 合并语义而非覆盖，完成提示写明已回滚合并到 vX。本地实测：推两版→拉 v1 解密与原文一致，通过。
- 注意：server-sync 的改动（项5/7）需部署到服务器才生效（同步服务走既有部署方式更新 sync-server.mjs 并重启 answermaker-sync 单元）；客户端先行发布时，新端点 404 会被面板当作加载失败提示，不影响既有手动同步。
- 聊天记录**不纳入**同步包（优化项6 决策，避免同步包随对话增长膨胀），仅存本机 SQLite（chat_sessions/chat_messages）/localStorage，见「聊天记录持久化」节。

## 同步面板可用性优化（文件夹展示/选择 + 口令与按钮说明，已落地）

同步的加密、合并与服务器 API 逻辑不变，只改 SyncPanel 的展示、选择方式与文案结构：

- **本地同步文件夹区块**（folder/sync-drive 通道显示）：当前文件夹路径以等宽只读文本展示，下面一行给出同步包完整路径（`syncPackagePath()` 与实际读写共用同一拼接）与文件状态（已存在 → 大小 + 最后修改时间；尚不存在 → 提示导出后生成）。状态经新增 Rust 命令 `file_info`（path → `{exists, isDir, sizeBytes, modifiedAt}`，路径不存在不报错）读取，面板挂载、路径变化（防抖 600ms）、每次导出/从文件夹导入后刷新；浏览器预览显示不可读占位文案。自定义三件套：「选择文件夹…」走系统目录选择器（`@tauri-apps/plugin-dialog` 的 `open({directory:true})`，插件与 `dialog:default` 权限此前已就绪）；手动输入框保留，改完即 `save(settings)`；「打开文件夹」复用 `open_path`（文件夹不存在时禁用并在状态行注明——`write_text_file` 导出时本就会 `create_dir_all`，故不存在只影响打开、不影响导出）。未设置过时显示「未设置」+ 建议路径按钮（桌面端取文档目录拼 `AnswerMakerSync`，点一下只填入不创建）。server 通道时该区块不显示，改为在导出/导入行上方给一段弱化说明（服务器通道不使用文件夹，导出降级为下载文件）。
- **说明区**：面板顶部「同步是怎么工作的」一框讲清全流程（一句话链路 + 合并语义）、两套口令的区别（**同步口令**管加解密、所有设备必须一致、丢失不可恢复；**服务器账号密码**只管登录、与解密无关）与三通道各自用途，取代原顶部加密说明长段落（已删除，不再两处重复）。
- **口令输入统一**：原先导出/推送用顶部 `pass`、导入/拉取/回滚用底部 `importPass` 两个输入框，现合并为一个「本会话同步口令」（状态仍叫 `pass`，只存内存，校验时机不变，仍在动作执行时 `checkSyncPassphrase`）。设置/修改口令拆成独立小流程（新口令 + 修改时的当前口令），与本会话输入分开摆放并互相标注区别；设置成功后自动把新口令填入本会话输入框。未输入口令时按钮保持可点（点了给明确报错），同时在按钮组旁加灰字前置提示「需先输入上方本会话同步口令」。
- **按钮用途标注**：服务器按钮组与底部导出/导入行各配一段用途说明（导出=打包搬运、文件夹导入=读同步文件夹的包、文件导入=手动选包、推送=成为服务器最新版、拉取=下载最新版合并、回滚=拉历史版合并而非硬恢复等），与实际 `onMerge` 合并语义一致表述；自动同步说明同步改口径（「本会话同步口令已输入且校验通过」）。
- 自查：`npm run syncpanel:check`（路径拼接/建议文件夹/大小格式化纯函数断言 20/20）；`file_info` 为源码级自查，待 Windows cargo check 清单新增一项。

## 同步口令会话保持 + 可选记住（已落地）

口令此前只存在 SyncPanel 组件 state 里，切到别的页面组件卸载就清空，每次回同步页都要重输。现改为：

- **模块级单例**（`src/syncSession.ts`）：单例存 `{ passphrase, verified }`，导出 get/set/clear + `subscribeSyncSession` 订阅 + 广播 `am:sync-session-changed`（沿用现有 `am:*` 事件风格）。SyncPanel 改用单例作唯一口令来源（组件 state 只是镜像），切页回来口令与验证状态都在，关掉应用才清（仍只存内存）。口令被改动即 `verified=false`；显式「验证口令」按钮校验通过后点亮口令区「已验证」绿徽标，输入框失焦时也会静默验一次（对了点亮、错了不打扰，明确报错留给验证按钮）。导出/推送的动作内校验、导入/拉取/回滚的解密成功都会顺手标记已验证；动作执行时的原有校验保留作兜底。自动同步 effect 改读单例，口径不变（仍要求已验证；单例未验证时先静默校验一次、通过后标记已验证再推）。
- **可选记住口令**（`SyncSettings.rememberPass`，默认关）：开启后口令存 localStorage `am_sync_pass`，值带账号标识 `{ account, pass }`，账号标识口径：已登录服务器账号 → 账号邮箱；只有手动设备 Token → `legacy`；未登录（仅本地文件夹/同步盘通道）→ `local`。面板挂载/登录后，若记住开启且存储标识与当前登录态一致，自动载入单例并静默校验，通过即 `verified`；校验失败（口令可能已变更）则清掉存储与单例并提示。退出登录时清除存储并清单例；关闭记住开关立即清除存储；验证通过时若记住开启则顺手落盘。安全文案（开关旁原文）：「记住后口令保存在本机（localStorage），能打开本机应用数据的人即可解密你的同步包，安全性低于每次输入；退出登录会自动清除」。口令不进 `.amsync` 同步设置、不写任何日志/审计。
- 自查：`syncpanel:check` 扩入 syncSession 纯逻辑（set/get/clear、改口令作废验证、订阅通知、账号标识推导、按账号存取/不匹配读不到/清除），合计 41/41。

## 同步面板卡片化布局（步骤流，已落地）

面板原来是口令→通道→服务器→导入导出一条长条，按钮分散、流程不清。现改为卡片网格（`styles.css` 的 `.sync-grid`：宽屏两列、≤900px 一列，沿用 `.card` 外观；面板根节点 `.sync-panel` 加宽到 `min(1080px, calc(100vw - 280px))`，≤980px 回 100%，不动全局 `.panel`）。顶部「同步是怎么工作的」说明区与设备名/设备 ID 行保留在卡片区上方。功能点归属：

| 卡片 | 内容 |
|---|---|
| ① 同步口令 | 口令三态徽标（未设置 / 已设置·未验证 / 已验证）、本会话口令输入 + 验证按钮（失焦静默验证）、记住口令开关与安全文案、设置/修改口令（标题旁按钮打开弹窗 `.modal-card`，含确认新口令输入，不常驻显示）、口令用途一句话 |
| ② 同步通道 | 通道选择；folder/sync-drive 时是本地同步文件夹区块（展示/选择/打开/建议路径，原样搬入）；server 时是端点输入、账号卡（登录/注册/退出）、登录设备列表、改密码、高级手动 Token、邀请码面板、服务器零知识说明 |
| ③ 同步操作（仅 server 通道，跨两列） | 冲突提示条、自动同步开关与状态行、连接测试/推送/拉取/刷新版本列表按钮 + 用途说明、上次推送/拉取、服务器版本列表（`.pkg-list` 保持）与回滚 |
| ④ 手动导入 / 导出（server 时一列、folder/sync-drive 时跨两列） | 导出同步包、从文件夹导入、选择 .amsync 文件导入 + 用途说明；server 通道下「文件夹不参与同步」的提示、保险库未解锁提示 |

- **口令就绪可视化**：③④ 卡头带就绪徽标——未设置口令时「需先在 ① 设置口令」、未验证时「需先在 ① 输入并验证口令」、就绪时「口令已就绪 ✓」。按钮保持可点（点了仍走原校验给明确报错），不禁用到无反馈；各 handler 报错文案的指向同步改为 ①。
- 加密/合并/服务器 API 逻辑未动，只改状态存放（项1 单例）、布局与提示。
