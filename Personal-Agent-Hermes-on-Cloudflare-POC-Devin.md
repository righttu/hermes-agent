# 跨境电商 Personal Agent（Hermes on Cloudflare）POC 需求与技术规格书（Devin 开发版）

> **目标代码仓库**：`https://github.com/righttu/hermes-agent`（当前为空仓库，由 Devin 负责初始化、开发、部署与调试）\
> **对外服务域名**：`https://hermes-agent.righttu.uk`（单域名统一承接全部入口，在 `wrangler.jsonc` 中通过 Workers Custom Domain 绑定）\
> **示例演示品牌名**：`EcomPilot`（通用跨境电商 AI 个人增长顾问，**全仓库代码、注释、文档、Mock 数据、测试文案与 UI 中严禁出现任何特定真实客户品牌名称**，确保本 POC 可直接面向任意跨境电商/SaaS 客户通用演示）\
> **开发目标**：基于 **Cloudflare Workers + Durable Objects + Cloudflare Containers（自定义 `2C4G`）+ R2 + Container Snapshots + AI Gateway**，在 1–2 天内交付一套端到端可运行、可演示、可无缝切换真实后端接口的多租户 Personal Agent POC。

---

## 一、项目背景与核心目标

### 1\. 业务痛点与负载特征（跨境电商 AI 增长顾问场景）

面向跨境电商卖家、品牌方与 MCN 机构（覆盖 **TikTok Shop、Shopee、Amazon** 跨平台数据），传统网页版 AI 分析助手存在 4 个核心短板：

1. **无跨会话长期记忆**：无法长期记住卖家的自有品牌定位、核心竞品清单与自创内容方法论（如分级别心智线索脚本模板），每次都要重新交代背景。
2. **未嵌入日常办公流**：运营团队日常协作在 **飞书（Feishu）/ Lark** 等办公 IM 中，网页端被动查询割裂工作流。
3. **缺少主动定时巡检**：竞品动态、店铺 GMV 异动与类目周报需要定时自动执行并主动推送到 IM，而不是人工每天登录拉表。
4. <strong>交付产物与算力需求</strong>：单次深度分析属于<strong>阵发性、中长耗时多步任务（1–5 分钟）</strong>——先多步调用电商数据 API，再用 Python 做价格带/趋势/评论聚类统计，最终输出带 <strong>ECharts 交互图表的可分享 HTML 报告、Markdown、CSV/Excel 或脚本文件</strong>。

### 2\. 基础设施迁移背景与架构选型结论

- **为什么迁移至 Cloudflare Containers**：传统“每人 1 台 2C4G 云主机 24/7 常驻”在走向千级外部多租户商业化时，闲置成本高且集群运维/滚动升级沉重。跨境电商 Personal Agent 属于典型阵发负载（日均活跃 1–2 小时），通过 Cloudflare **Scale-to-Zero 按需唤醒 + 休眠零计算计费**，单用户月成本可大幅压低，同时免去容器集群运维。
- **架构策略**：**采用标准 TypeScript 从零构建极简网关与编排层**（不 Fork 庞大的外部全栈模板），但在工程实现上直接吸收业内生产实践沉淀的 **3 条核心可靠性与安全原则**（见第四节）。

### 3\. Hermes Agent 技术调研要点（开发必读）

- **上游引擎**：`NousResearch/hermes-agent`（Python 开源 Personal Agent）。
- **核心持久状态**：用户长期记忆、历史会话、自定义规则与本地 Skills 存储在 `~/.hermes/`，必须跨容器休眠与基础镜像升级完整保留。
- **为什么禁止在容器内运行 Hermes 原生 IM 长连接 / Socket Mode**：Cloudflare Durable Object WebSocket Hibernation 仅支持入站服务端连接，不支持容器维持出站长连接休眠；若容器常连 IM 平台，将彻底破坏 Scale-to-Zero。**本 POC 必须采用「边缘 Worker 统一接收 HTTP Webhook + 平台 REST API 异步回推」模式**，容器仅暴露轻量内部 HTTP 任务接口，按需唤醒、跑完即休眠。
- **Skill 与数据解耦机制**：Hermes 支持标准 `SKILL.md` 渐进式加载（`skills_list` / `skill_view`）。本 POC 在容器内放置轻量化薄 Skill（不含密钥、不含真实后端耦合），所有电商数据请求统一经由边缘 DO 代理注入凭证并转发至 Mock API，确保后期替换真实后端接口时核心代码零改动。

---

## 二、总体系统架构与仓库规划

### 1\. 系统架构图

```
[飞书 Open Platform]       [Lark Open Platform]       [Admin / 调试脚本]
        |                          |                          |
        | HTTPS Webhook            | HTTPS Webhook            | Bearer Admin Key
        v                          v                          v
+-----------------------------------------------------------------------------+
|                  Cloudflare Worker (Edge Gateway & Router)                  |
|  1. /webhook/feishu/:tenantId  &  /webhook/lark/:tenantId                   |
|     - 验签 / challenge / event_id 幂等去重 / <3s 快速 ACK + 发送"分析中"卡片  |
|  2. /admin/*   - 手动多租户 CRUD、定时任务管理、演示用强制休眠/冷回退触发器     |
|  3. /r/:token  - R2 隔离产物受控读取与限时分享 (关闭 r2.dev 公网访问)          |
|  4. /mock-ecom/api/v1/* - 自建仿真跨境电商数据 API (强制 Bearer 鉴权)         |
+---------------------------+---------------------------------+---------------+
                            |                                 |
          按 (tenantId, userId) 路由                按 tenantId 查加密凭据
                            v                                 v
+--------------------------------------------+    +---------------------------+
|     UserAgentDO (每用户 1 个 Durable Object) |    | TenantRegistryDO (SQLite) |
| - SQLite: 会话映射 / Snapshot ID / 镜像版本  |    | - 飞书 & Lark 手动多租户配置 |
|           R2 备份元数据 / 活跃任务锁 / Alarm |    | - 主 KEK 信封加密存储密钥  |
| - 生命周期: 唤醒(Snapshot->45s探针->R2兜底)  |    +---------------------------+
|            任务期心跳保活 / 空闲自动休眠     |
| - 边缘代理: 注入电商 API Key & LLM Key      |
|            强制按 tenantId/userId 前缀写 R2 |
+----------------------+---------------------+
                       | 内部 HTTP (容器无任何外部密钥)
                       v
+--------------------------------------------+    +---------------------------+
|   Hermes Container (自定义 2C4G, 按需启停)   |    |   Cloudflare R2 + AI GW   |
| - NousResearch/hermes-agent + 轻量 HTTP桥接 |    | - R2 state/: ~/.hermes/   |
| - Python (pandas / jinja2 / 生成 ECharts)   |    | - R2 artifacts/: 用户报告  |
| - skills/ecom-analytics/ (薄 Skill, 无密钥) |    | - AI Gateway: LLM 观测计费 |
+--------------------------------------------+    +---------------------------+
```

### 2\. 推荐仓库目录结构（`righttu/hermes-agent`）

```
.
├── README.md                          # 架构说明、一键部署指南、飞书/Lark 配置指引、验收实测数据
├── wrangler.jsonc                     # Worker + DO + Container(2C4G) + R2 + Secrets 配置
├── package.json
├── tsconfig.json
├── apps/
│   ├── gateway-worker/                # Cloudflare Worker 边缘网关
│   │   └── src/
│   │       ├── index.ts               # 路由入口 (webhook / admin / reports / mock-ecom / health)
│   │       ├── crypto.ts              # AES-GCM 信封加密 (使用 MASTER_KEK 加密租户密钥)
│   │       ├── im/
│   │       │   ├── types.ts           # 统一 IM 消息抽象
│   │       │   ├── feishu-lark.ts     # 飞书 & Lark 统一客户端 (自动区分 open.feishu.cn / open.larksuite.com)
│   │       │   └── cards.ts           # 交互卡片模板 (思考中 / 进度更新 / 最终报告+链接 / 定时简报)
│   │       ├── do/
│   │       │   ├── tenant-registry.ts # TenantRegistryDO: 手动多租户配置与加密凭据管理
│   │       │   └── user-agent.ts      # UserAgentDO: 容器生命周期、Snapshot+R2、代理、Alarm、分享令牌
│   │       ├── reports/
│   │       │   └── handler.ts         # /r/:shareToken 隔离读取与撤销校验
│   │       └── mock-ecom/
│   │           ├── handler.ts         # Mock 跨境电商数据 API (4 个核心接口 + Bearer 鉴权)
│   │           └── dataset.ts         # 高仿真自洽电商数据集 (TikTok Shop / Shopee / Amazon)
│   └── hermes-container/              # 自定义 2C4G Hermes 容器镜像
│       ├── Dockerfile                 # 基于 Python + 安装 hermes-agent + 常用分析库 + 轻量 HTTP Bridge
│       ├── bridge/
│       │   └── server.py              # 容器内轻量 HTTP 服务 (/health, /run-task, /backup-state, /restore-state)
│       └── skills/
│           └── ecom-analytics/
│               ├── SKILL.md           # 跨境电商多步分析与 ECharts 报告生成标准 Skill
│               └── scripts/
│                   └── query_ecom.py  # 仅调用边缘代理接口的薄脚本 (严禁写死任何密钥)
└── scripts/
    ├── register-tenant.sh             # 手动注册飞书 / Lark 租户示例脚本
    ├── simulate-webhook.ts            # 本地/线上无真机模拟飞书 & Lark Webhook 测试脚本
    └── e2e-verify.ts                  # 端到端自动化验收脚本 (唤醒耗时、R2 隔离、休眠恢复、Alarm)
```

---

## 三、双 IM 入口设计：飞书（Feishu）+ Lark 手动多租户模式

### 1\. 为什么采用手动维护多租户（重要约束）

- POC 面向个人开发者测试与客户演示，**无需、也不实现** 飞书/Lark 应用市场（ISV）的 OAuth "Install Apps" 商店安装流。
- 通过 <strong>Admin REST API</strong> 手动录入每个租户自建应用的凭证，在底层存储与运行时完全实现<strong>真多租户隔离</strong>（后期商业化只需在最外层加一个 OAuth 回调写入同一张租户表即可）。

### 2\. 租户数据结构（存 `TenantRegistryDO` SQLite）

- `tenant_id`: string（主键，自定义唯一 ID，如 `feishu-team-a`、`lark-team-b`）
- `platform`: `"feishu" | "lark"`
  - `feishu` → API Base 固定映射 `https://open.feishu.cn/open-apis`
  - `lark` → API Base 固定映射 `https://open.larksuite.com/open-apis`
- `app_id`: string
- `app_secret_enc`: string（经 `MASTER_KEK` AES-256-GCM 加密存储）
- `verification_token_enc`: string（加密存储）
- `encrypt_key_enc`: string | null（可选，开启事件加密时用于 AES-256-CBC 解密回调 Body）
- `ecom_api_key_enc`: string（该租户对应的模拟/真实电商数据 API Key，加密存储）
- `plan_tier`: `"starter" | "pro" | "enterprise"`（模拟会员套餐权限：决定可查国家与历史窗口）
- `created_at`, `updated_at`: number

### 3\. Webhook 与异步交互协议要求

- **Webhook 路由**：
  - 飞书：`POST /webhook/feishu/:tenantId`
  - Lark：`POST /webhook/lark/:tenantId`
- **必须完整处理的协议流程**：
  1. **回调验证（Challenge）**：识别 `type === "url_verification"`，校验 `token`（若配置了 `encrypt_key` 先解密），原样返回 `{ "challenge": "..." }`。
  2. **事件幂等去重**：提取 `header.event_id`，在 DO SQLite 中记录已处理事件（TTL 24 小时），遇到飞书/Lark 重试请求直接返回 `200 OK` 不重复触发 Agent。
  3. **消息过滤与解析**：处理 `im.message.receive_v1`，兼容单聊（`chat_type === "p2p"`）与群聊（`chat_type === "group"`，提取去除了 `@_user_x` 占位符的纯文本提问，且避免机器人自触发循环）。
  4. **\< 3 秒极速 ACK**：收到有效提问后，立即获取/复用该租户的 `tenant_access_token`（缓存至过期前 5 分钟自动刷新），向该会话回复一张 **「正在调用电商数据生成分析...」交互卡片**（记录返回的 `message_id`），立即给 Webhook 返回 `200 OK`。
  5. **异步进度更新与最终交付**：由 `UserAgentDO` 异步唤醒容器执行 Hermes 任务；关键阶段（如「正在拉取类目与竞品数据」「正在生成可视化图表与报告」）通过 `PATCH /im/v1/messages/:message_id` 更新原卡片；完成后更新为最终报告摘要卡片 + **可点击的 R2 交互报告链接**（必要时同时支持调用 `POST /im/v1/files` 上传 Markdown/CSV 附件）。

### 4\. Admin 管理接口（强制校验 `Authorization: Bearer <ADMIN_API_KEY>`）

- `POST /admin/tenants`：新增/更新飞书或 Lark 租户凭证
- `GET /admin/tenants`：列出已配置租户（仅返回脱敏摘要，**禁止回显任何明文 Secret**）
- `DELETE /admin/tenants/:tenantId`：删除租户
- `POST /admin/schedules`：为指定 `(tenantId, userId, chatId)` 创建/更新定时巡检任务（如每 N 分钟或指定时间戳触发，方便现场演示）
- `POST /admin/debug/sleep` & `POST /admin/debug/force-cold-restore`：演示与验收辅助接口，用于一键触发某用户容器休眠，或将已存 Snapshot 标记为版本失效以强制演练 R2 冷回退恢复

---

## 四、Durable Object 生命周期与 3 条生产级可靠性设计

每个 `(tenantId, userId)`（其中 `userId` 取飞书/Lark 的 `sender.sender_id.open_id`）严格映射到唯一的 `UserAgentDO` 实例与独占的 `2C4G` 容器。

### 1\. 容器规格与空闲休眠

- **实例规格**：自定义 `2 vCPU / 4 GiB RAM / 20 GB Disk`（在 `wrangler.jsonc` 中按 Cloudflare Containers 自定义规格配置）。
- **空闲超时**：默认 15 分钟无活动自动进入休眠流程（通过环境变量 `IDLE_TIMEOUT_MS` 可调，演示时可设为 120 秒）。
- **长耗时任务保活心跳（关键）**：跨境电商深度调研可能持续 **1–5 分钟**。任务执行期间，`UserAgentDO` 必须维持保活心跳并持锁，**严禁在任务未完成时误触发空闲休眠**。

### 2\. 必须落地的 3 条生产避坑机制

1. **休眠前先备份 R2，再拍 Container Snapshot（绝不单押 Snapshot）**
   - Container Snapshots 处于 Public Beta，强绑定容器镜像 Digest（镜像升级后全部失效）且存在 30 天 TTL。
   - 休眠顺序必须严格为：通知容器停止写操作 → 将 `~/.hermes/` 打包上传至 R2 `state/{tenantId}/{userId}/hermes-state.tar.gz`（权威源）→ 校验上传成功 → 创建 Container Snapshot 并记录 `{ snapshotId, imageDigest, backedUpAt }` → 停止容器。
2. **45 秒启动存活探针 + 自动冷回退（应对 Beta 快照偶发卡死）**
   - 唤醒容器时，若 `snapshotId` 存在且 `imageDigest` 与当前部署镜像一致，优先尝试从 Snapshot 热启动。
   - 若 <strong>45 秒内</strong> 容器 `/health` 探针未就绪（或 `imageDigest` 已变化、或显式触发了冷回退测试），DO 必须自动销毁该异常实例，改为<strong>从干净镜像冷启动并从 R2 拉取解压 `hermes-state.tar.gz` 恢复 `~/.hermes/`</strong>。
   - 每次唤醒必须在结构化日志与状态查询接口中记录 `wakeMode: "warm_running" | "snapshot" | "r2_cold_fallback"` 及耗时 `wakeLatencyMs`。
3. **容器零敏感凭证（边缘代理注入）**
   - **严禁**将 `app_secret`、`tenant_access_token`、`ecom_api_key`、真实 LLM API Key、R2 S3 Access Key 写入容器环境变量或磁盘。
   - **LLM 调用**：容器内 Hermes 配置的 `OPENAI_BASE_URL` / `ANTHROPIC_BASE_URL` 指向 **边缘代理（转发至 Cloudflare AI Gateway）**，容器仅持单次任务短时效一次性令牌（Task Scoped Nonce），由边缘层校验并注入真实 LLM Key，同时按 `tenantId` / `userId` 透传 metadata 供 AI Gateway 统计 Token 成本。
   - **电商数据调用**：容器内 Skill 脚本请求边缘代理，由 `UserAgentDO` 注入该租户的 `ecom_api_key` 与 `plan_tier` 后再转发至 `ECOM_API_BASE_URL`（默认指向内置 Mock API，后期一行配置即可切真实后端）。

---

## 五、自建 Mock 跨境电商数据服务与 Skill 规格

### 1\. Mock 数据 API 规格（`/mock-ecom/api/v1/*`）

- **鉴权要求**：所有接口强制校验 `Authorization: Bearer <token>`（缺失或无效返回 `401`），并读取 `X-Plan-Tier`（模拟不同套餐可查范围）。
- **需实现的 4 个核心接口与仿真数据要求**（数据需真实合理、各接口间品牌/商品/达人 ID 彼此自洽，支撑多步交叉分析）：

| 接口                                 | 用途              | 关键查询参数                                   | 核心返回字段要求                                 |
| ---------------------------------- | --------------- | ---------------------------------------- | ---------------------------------------- |
| `GET /api/v1/categories/trends`    | 行业/类目大盘与 30 天趋势 | `platform` (`tiktok`/`shopee`/`amazon`), `country` (`US`/`ID`/`TH`/`VN`/`JP`), `category` (`home_living`/`beauty`/`fitness`), `days` (`7`/`30`/`90`) | 总 GMV、环比增速、动销店铺数、Top3 店铺集中度、按天时间序列数组（30 天，用于画折线图）、价格带分布汇总 |
| `GET /api/v1/products/top`         | 爆品榜单、价格带与跨平台对比  | `platform`, `country`, `category`, `min_price`, `max_price`, `limit` | 20–30 条商品记录：`product_id`, `title`, `brand`（如 `NordFlow`, `LumaNest`, `AeroTidy` 等虚构品牌）, `price_usd`, `gmv_30d`, `units_30d`, `growth_rate_pct`, `commission_rate`, `channel_split: { video_pct, live_pct, mall_pct }`, `top_video_hook`, `amazon_gmv_30d`（用于跨平台机会对比） |
| `GET /api/v1/products/:id/reviews` | 差评痛点挖掘与心智线索分析   | `sentiment` (`all`/`positive`/`negative`), `limit` | 情感分布占比 + 30–50 条高质量仿真英文/多语评论，覆盖明确的使用场景、正向惊喜点与高频差评痛点（如续航、安装复杂度、材质质感），用于提炼 SAB 心智线索和短视频/直播脚本 |
| `GET /api/v1/creators/search`      | 达人筛选与分层投放预算方案   | `country`, `category`, `min_followers`, `sort_by` (`gmv_30d`/`video_revenue`/`engagement_rate`) | 15–20 位头/腰/尾部虚构达人：`creator_id`, `handle`, `tier` (`mega`/`mid`/`micro`), `followers`, `gmv_30d`, `video_revenue_30d`, `live_revenue_30d`, `engagement_rate`, `content_style`, `avg_commission_rate` |

### 2\. 标准 Agent Skill 规格（`apps/hermes-container/skills/ecom-analytics/`）

- **`SKILL.md`**：
  - 定义清晰的前置 metadata（`name: ecom-analytics`，描述覆盖选品机会、竞品拆解、跨平台对比、差评心智线索、达人分层投放、短视频/直播脚本生成）。
  - 指导 Hermes 在分析复杂问题时：① 遵循多步查数逻辑，调用 `scripts/query_ecom.py` 拉取相关接口；② 用 Python 对数据做清洗、价格带统计、Top 品牌集中度计算；③ 生成一份<strong>单文件自包含交互式 HTML 报告（内嵌 ECharts 图表，含趋势折线图、价格带柱状图、渠道饼图、核心发现卡片、竞品表与可执行行动清单）</strong>；④ 调用边缘产物上传接口获取 `reportUrl`，并向用户输出简洁清晰的中文/英文核心摘要 + 报告链接。
  - 遵守用户记忆中的个性化规则（例如用户此前设定的品牌定位、目标价位带、自创 SAB 心智线索脚本格式）。
- **`scripts/query_ecom.py`**：
  - 只从环境变量读取内部边缘代理地址（如 `EDGE_PROXY_URL`）与当次任务短时效令牌（`TASK_TOKEN`），向边缘代理发请求，**严禁接触任何真实或 Mock 密钥**。

---

## 六、R2 产物存储与多用户严格隔离规格

1. **存储架构**：使用单一 R2 Bucket（如 `ecompilot-storage`），**严禁开启 Public Access（`r2.dev`）**，内部划分两大命名空间：
   - 状态备份：`state/{tenantId}/{userId}/hermes-state.tar.gz`
   - 报告与文件产物：`artifacts/{tenantId}/{userId}/{taskId}/{filename}`
2. **写入强隔离（防容器越权读写与枚举）**：
   - 容器内<strong>无任何 R2 凭证</strong>。
   - 容器生成 HTML 报告或 CSV/MD 文件后，通过内部接口 `POST /internal/artifacts` 上传给所属的 `UserAgentDO`；**由 DO 代码硬编码拼接当前用户的 `artifacts/{tenantId}/{userId}/{taskId}/` 前缀后再写入 R2**。容器无法修改路径前缀、无法读取他人对象、无法 `ListObjects`。
3. **读取与分享隔离（`GET /r/:shareToken`）**：
   - DO 写完 R2 后生成 32 字节密码学随机 `shareToken`，在共享索引（或 `TenantRegistryDO` SQLite / D1）中记录：`shareToken -> { tenantId, userId, r2Key, contentType, expiresAt, revoked }`（默认有效期 7 天）。
   - Worker 收到 `GET /r/:shareToken` 请求时，校验 token 存在、未过期、未撤销后流式返回 R2 对象，否则一律返回 `404 Not Found`（不暴露是否存在）。
   - 提供 `DELETE /admin/shares/:shareToken` 撤销接口，撤销后立即失效。
   - HTML 报告页面需确保在浏览器中可直接渲染 ECharts 图表（允许自包含或安全的 CDN/内联脚本，带合理响应式排版，手机和桌面端均可读）。

---

## 七、端到端演示场景与验收清单（Devin 必须全部跑通）

Devin 在提交代码前，需确保以下 **4 大场景与验收项** 全部通过（并在 `README.md` 中附上实测数据与验证日志）：

- [ ] **验收 1：飞书 + Lark 双入口手动多租户隔离**
  - [ ] 通过 `POST /admin/tenants` 同时注册 1 个飞书自建应用（租户 A）与 1 个 Lark 自建应用（租户 B）。
  - [ ] 两者分别通过 `/webhook/feishu/:tenantId` 与 `/webhook/lark/:tenantId` 正常响应 `url_verification`，并发收发消息路由到各自独立的 `UserAgentDO` 与容器，互不串扰。
  - [ ] 验证重复投递相同 `event_id` 不会触发二次执行。
- [ ] **验收 2：长耗时异步调研 + R2 隔离报告交付 + 容器零密钥**
  - [ ] 在飞书或 Lark 发送：“*帮我分析美国 TikTok Shop 家居类目近 30 天市场机会、拆解价格带与头部竞品，并生成可视化报告*”。
  - [ ] **\< 3 秒内** 收到「正在分析中...」交互卡片；随后卡片异步更新进度，最终返回结构化结论 + `/r/:shareToken` 报告链接。
  - [ ] 打开链接可在桌面与手机端正常渲染带 ECharts 图表的完整报告；随机猜测/撤销后的 Token 返回 `404`。
  - [ ] 核查容器内环境变量与文件系统，确认无 `app_secret`、`ecom_api_key`、LLM Key、R2 Key 明文。
- [ ] **验收 3：跨休眠（热唤醒）与镜像升级（R2 冷回退）记忆持久化**
  - [ ] 第 1 轮在 IM 中告知 Agent：“*请记住：我是美区智能家居品牌 ApexHome，主力客单价 $45–$65，核心竞品是 NordFlow；以后给我写短视频脚本必须按我的 SAB 分级心智线索格式输出*”。
  - [ ] **热唤醒测试**：触发容器空闲休眠（确认先完成 R2 备份再拍 Snapshot），再次发消息唤醒，记录 Snapshot 热唤醒耗时（目标 2–5 秒），验证记忆保留。
  - [ ] **冷回退测试**：调用 `/admin/debug/force-cold-restore` 模拟镜像升级（Snapshot 失效），发消息：“*按我之前的规则，结合 NordFlow 的差评痛点，给 ApexHome 新品写 3 条美区带货短视频脚本*”。验证自动走干净镜像 + R2 恢复 `~/.hermes/`，记录冷恢复耗时，且回答准确套用品牌背景与 SAB 规则。
- [ ] **验收 4：DO Alarm 主动定时巡检推送**
  - [ ] 调用 `POST /admin/schedules` 注册一个 2 分钟后触发的定时任务（如「美区家居类目与竞品 NordFlow 每日异动简报」），并先将容器休眠。
  - [ ] 到点后由 `UserAgentDO` 的 `alarm()` 自动唤醒容器执行分析，主动推送简报卡片 + 报告链接至飞书/Lark；任务完成后容器重新进入空闲休眠，无常驻计算开销。

---

## 八、POC 边界声明（Out of Scope）与二期演进预留

为控制 POC 在 1–2 天内高质量交付，以下内容 **明确不做**，仅保留清晰的接口扩展位：

1. **不做** 飞书/Lark 应用市场 OAuth "Install Apps" 商店流（当前手动多租户表结构已兼容未来平滑接入 OAuth）。
2. **不做** 复杂 Web 管理后台（仅提供 REST Admin API + `scripts/` 下的 CLI/脚本）。
3. **不做** 复杂防提示词套取 Guardrails 与独立执行层沙箱拆分（二期演进路径已在架构上预留：敏感业务逻辑可下沉为后端远程 MCP Server；容器内 `terminal_backend` 可按 `NousResearch/hermes-agent` 的 `BaseEnvironment` 接入独立 Cloudflare Sandbox；私有 Skill 可参考 Hermes `tools/gateway_skills.py` 改为内存拉取不落盘）。

---

## 九、域名路由、部署密钥清单与交付物要求

### 1\. 域名与完整 URL 路由表（仅需 1 个自定义域名）

POC 阶段统一复用 `https://hermes-agent.righttu.uk` 按路径分流，**无需申请或绑定第二个自定义域名**：

| 用途                              | 完整 URL / 格式                              | 说明                                       |
| ------------------------------- | ---------------------------------------- | ---------------------------------------- |
| 飞书 Webhook 回调                   | `https://hermes-agent.righttu.uk/webhook/feishu/:tenantId` | 填至飞书开放平台「事件订阅」请求地址                       |
| Lark Webhook 回调                 | `https://hermes-agent.righttu.uk/webhook/lark/:tenantId` | 填至 Lark Open Platform「Event Subscriptions」 |
| R2 报告隔离分享页                      | `https://hermes-agent.righttu.uk/r/:shareToken` | Worker 受控流式返回 HTML 报告，关闭 `r2.dev`        |
| Admin 管理/调试接口                   | `https://hermes-agent.righttu.uk/admin/*` | 手动维护租户凭证、定时任务与休眠/冷回退调试                   |
| 内置 Mock 电商 API                  | `https://hermes-agent.righttu.uk/mock-ecom/api/v1/*` | 边缘代理默认转发目标（后期可一键切真实后端）                   |
| 健康检查                            | `https://hermes-agent.righttu.uk/health` | 基础存活探针                                   |
| Cloudflare AI Gateway（外部平台 URL） | `https://gateway.ai.cloudflare.com/v1/<ACCOUNT_ID>/<GATEWAY_ID>/<provider>` | Cloudflare 控制台创建 Gateway 后获得，无需自定义域名     |
| 飞书 / Lark 开放平台 API（内置常量）        | `https://open.feishu.cn/open-apis` / `https://open.larksuite.com/open-apis` | 代码按租户 `platform` 字段自动切换                  |

### 2\. 需配置的 Cloudflare Secrets / 环境变量

- `PUBLIC_BASE_URL`：固定配置为 `https://hermes-agent.righttu.uk`（用于拼接对外分享的 `/r/:shareToken` 报告链接）
- `MASTER_KEK`：32 字节 Base64 主加密密钥（用于加密租户表中的所有敏感凭据）
- `ADMIN_API_KEY`：管理与调试 API 鉴权密钥
- `AI_GATEWAY_URL` & `LLM_API_KEY`（支持 OpenAI / Anthropic / OpenRouter，默认走 Cloudflare AI Gateway）
- `ECOM_API_BASE_URL`（可选，默认指向内置 `https://hermes-agent.righttu.uk/mock-ecom` 或 Worker 内部直调；联调真实数据时改为外部 API 地址即可）
- `IDLE_TIMEOUT_MS`（默认 `900000` 即 15 分钟；演示环境可配置为 `120000`）

### 3\. Devin 最终交付物

1. 推送完整可运行代码至 `https://github.com/righttu/hermes-agent`（`main` 分支）。
2. 编写清晰的 `README.md`，包含：
   - 依赖安装、Secret 配置与 `wrangler deploy` 一键部署命令；
   - 飞书开放平台 & Lark Open Platform 自建应用事件订阅、权限点清单与 Webhook URL 配置步骤；
   - 4 个验收场景的<strong>实测结果记录</strong>（Webhook ACK 耗时、Snapshot 热唤醒耗时、R2 冷回退耗时、完整报告生成端到端耗时、休眠自动停止验证日志）。
3. <strong>合规自查</strong>：提交前全局检索仓库，确认代码、注释、Mock 数据与文档中<strong>零任何真实客户名称或敏感信息</strong>。
