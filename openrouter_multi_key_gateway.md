# SPEC.md — OpenRouter Multi-Key Gateway (MoonBit + Cloudflare Workers)

## 1. 项目概述 (Overview)

### 1.1 目标
构建一个部署在 Cloudflare Workers 上的轻量级、零运维 API 网关，将 OpenRouter API 安全、低延迟地反代给本地 AI Agent 使用，并支持**多账号 API Key 轮询**与**异常自动熔断切换**。

### 1.2 核心设计原则
*   **职责分离：** MoonBit（编译至 JS ESM 后端）作为单一事实来源，负责强类型的路由解析、路径安全校验、Fail-Closed 鉴权、Key 池轮询、上游响应分类、冷却状态机及 `/_status` 状态生成；极薄的 `src/worker.js` 仅负责 Cloudflare 宿主事件接入、请求头清洗、`fetch` 转发、失败重试循环、流式 Body 资源管理与 SSE 透传。
*   **零额外基础设施（MVP 阶段）：** 依赖 Worker Isolate 内存维护轮询游标与冷却时间，不引入 KV / Durable Objects，保证零额外成本与最低延迟。
*   **安全隔离（Fail-Closed）：** 真实的 OpenRouter API Keys 仅存储在 Cloudflare Secrets 中，本地 Agent 仅持有必填的 `LOCAL_PROXY_TOKEN`。若 `LOCAL_PROXY_TOKEN` 或 `OPENROUTER_API_KEYS` 缺失/为空，网关直接返回 `500` 拒绝服务，绝不放行。

### 1.3 非目标 (Non-Goals - MVP 阶段不做)
*   不实现跨全球边缘节点的强一致性配额统计。
*   不解析或修改大模型的 SSE 流式响应体内容（保持零拷贝透传）。
*   不提供 Web 管理后台 UI、浏览器 CORS 预检处理或非标准 `x-api-key` 鉴权头兼容。
*   不设置人工流式总超时，避免打断推理模型的长首字节或长输出。

---

## 2. 系统架构与数据流 (Architecture)

### 2.1 请求生命周期
1. **接入与鉴权：** 本地 Agent 向网关（如 `https://api.yourdomain.com/v1/chat/completions`）发起请求，携带标准 `Authorization: Bearer <LOCAL_PROXY_TOKEN>`。
2. **路由与校验（MoonBit）：** `src/worker.js` 调用 MoonBit `resolve_route` 完成 Fail-Closed 校验、常量时间 Bearer 比对、路径穿越防护与目标 URL 映射（完整保留 Query String）。
   *   `GET /_status` 返回脱敏后的 Key 池状态 JSON（非 `GET` 返回 `405`）。
   *   `/v1/*` 与 `/api/v1/*`（非空后缀）映射至 OpenRouter 对应地址并保留 `url.search`。
3. **请求体缓存：** 仅对非 `GET`/`HEAD` 且存在 `request.body` 的请求，将 `request.body` 读取为 `ArrayBuffer`，以支持单次请求内的多 Key 失败重试。
4. **调度与重试循环：**
   *   计算本次尝试上限 `min(keys.length, MAX_RETRY_ATTEMPTS)`（默认 `5`），以及上游故障尝试上限 `2`（防雪崩保护）。
   *   向 MoonBit 请求下一个可用 Key 的索引 `idx`（Round-Robin）。
   *   清洗入站代理头与 `Host`/`Cookie`，覆写 `Authorization: Bearer <keys[idx]>`，当客户端未提供时按 `wrangler.toml` `[vars]` 默认填充 `HTTP-Referer` 与 `X-Title`。
   *   向上游发起 `fetch()`，并将响应状态交由 MoonBit `on_upstream_response`（或网络异常交由 `on_network_error`）分类决策：
       *   **直接透传（动作 `0`）：** `2xx`、`3xx` 以及除 `401`/`402`/`429` 外的客户端/内容类 `4xx`（如 `400`/`403`/`404`/`405`/`413`/`422`），立即流式透传上游响应，不重试、不冷却。
       *   **Key 级错误（动作 `1`）：** `401` / `402` / `429` 触发对应冷却，输出脱敏结构化日志，释放被丢弃的响应流后切换下一个 Key 重试。
       *   **上游/网络故障（动作 `2`）：** `5xx` 与 `fetch()` 抛错触发 5 秒短冷却并计入上游故障次数；单次请求达到 2 次上游故障后立即停止重试，避免单模型抖动拖垮整个 Key 池。
5. **兜底返回：**
   *   若进来时所有 Key 均在冷却（尝试次数为 `0`），直接返回 `503 Service Unavailable` 并附带 `Retry-After`（向上取整到最早恢复秒数）。
   *   若至少尝试过 `1` 次但重试耗尽，透传最后一次上游响应；若最后一次为网络异常，返回 `502 Bad Gateway`。

### 2.2 目录结构（项目根目录 `cf-router/`）
```text
cf-router/
├── .gitignore
├── moon.mod                        # MoonBit 项目配置 (source: "src", preferred-target: "js")
├── wrangler.toml                   # Cloudflare Workers 部署与 [vars] 配置
├── package.json                    # pnpm 脚本与 wrangler 开发依赖
├── openrouter_multi_key_gateway.md # 本 SPEC 文档
├── src/
│   ├── core/                       # MoonBit 核心逻辑（单一事实来源）
│   │   ├── moon.pkg                # 配置 JS ESM 导出 (link.js.exports)
│   │   ├── router.mbt              # 鉴权、路径安全与路由映射
│   │   ├── router_test.mbt         # 路由与鉴权单元测试
│   │   ├── pool.mbt                # Key 池轮询、状态分类、冷却状态机与状态输出
│   │   └── pool_test.mbt           # Key 池与熔断单元测试
│   └── worker.js                   # Cloudflare Worker 极薄 I/O 转发壳层
├── test/
│   └── worker.test.mjs             # Node 内置 test runner Worker 集成测试
└── _build/ / target/               # MoonBit 编译产物 (加入 .gitignore)
```

---

## 3. 核心模块规范 (Core Module Specification)

### 3.1 MoonBit 核心接口 (`src/core`)
编译目标：`moon build --target js --release`（输出 ESM 模块）

#### A. 路由与鉴权 (`router.mbt`)
*   **函数签名：** `pub fn resolve_route(method_name : String, pathname : String, search : String, auth_header : String, expected_token : String) -> String`
*   **行为规范：**
    *   若 `expected_token == ""`，Fail-Closed 返回 `"ERR:500"`。
    *   使用常量时间字符串比较校验 `auth_header == "Bearer " + expected_token`，不匹配返回 `"ERR:401"`。
    *   若 `pathname` 包含 `..`、大小写 `%2e%2e`、`\` 或 NUL (`\u{0}`)，返回 `"ERR:400"`。
    *   若 `pathname == "/_status"`：`GET` 返回 `"INTERNAL:STATUS"`，其余方法返回 `"ERR:405"`。
    *   规范化 `search`（非空且不以 `?` 开头时补 `?`）：
        *   若 `pathname` 以 `"/v1/"` 开头且长度 `> 4`，返回 `"https://openrouter.ai/api" + pathname + normalized_search`。
        *   若 `pathname` 以 `"/api/v1/"` 开头且长度 `> 8`，返回 `"https://openrouter.ai" + pathname + normalized_search`。
    *   其余路径返回 `"ERR:404"`。

#### B. Key 池调度、状态分类与熔断 (`pool.mbt`)
*   **内部数据结构：**
    ```moonbit
    struct KeyState {
      mut cooldown_until : Double // 冷却截止时间戳 (ms)
      mut last_error : Int        // 0=健康, >0=HTTP状态码, -1=网络异常
    }
    ```
*   **导出函数：**
    1.  `pub fn init_pool(count : Int) -> Unit`：幂等初始化；`count <= 0` 清空池；仅当 `pool.length() != count` 时重置数组，避免每次请求清空冷却状态。
    2.  `pub fn reset_pool() -> Unit`：清空池并归零游标（用于测试隔离）。
    3.  `pub fn max_attempts_for(configured_max : Int) -> Int`：返回 `min(pool.length(), configured_max > 0 ? configured_max : 5)`。
    4.  `pub fn max_upstream_error_attempts() -> Int`：返回上游故障单请求尝试上限 `2`。
    5.  `pub fn pick_key(now_ms : Double) -> Int`：从 `cursor` 起环形遍历，找到第一个 `now_ms >= cooldown_until` 的 Key（自动复位其冷却与 `last_error`），推进 `cursor = (idx + 1) % n` 并返回 `idx`；全员冷却返回 `-1`。
    6.  `pub fn on_upstream_response(idx : Int, status : Int, retry_after_ms : Double, now_ms : Double) -> Int`：返回动作码（`0=PASS_THROUGH`, `1=RETRY_KEY_ERROR`, `2=RETRY_UPSTREAM_ERROR`）并按策略更新冷却状态。
    7.  `pub fn on_network_error(idx : Int, now_ms : Double) -> Int`：标记 `last_error = -1`，触发 5 秒冷却，返回 `2`。
    8.  `pub fn next_available_in_ms(now_ms : Double) -> Double`：返回距离最近一个 Key 恢复可用的剩余毫秒数（若已有可用或池为空则返回 `0.0`）。
    9.  `pub fn get_pool_status_json(now_ms : Double) -> String`：生成脱敏 JSON 状态（`total`、`available`、`next_available_in_ms`、`keys` 索引明细，绝不包含密钥明文）。

| 上游结果 | 动作码 | 含义 | 冷却时长 |
| :--- | :--- | :--- | :--- |
| `401` | `1` (换 Key 重试) | Key 无效/被封 | `86,400,000 ms` (24 小时) |
| `402` | `1` (换 Key 重试) | 账号余额不足 | `3,600,000 ms` (1 小时) |
| `429` | `1` (换 Key 重试) | 限流 (Rate Limit) | 尊重 `Retry-After` 并夹紧至 `[1,000 ms, 3,600,000 ms]`；缺失/无效默认 `60,000 ms` |
| `5xx` | `2` (限次重试, 上限 2) | 上游服务端故障 | `5,000 ms` (5 秒) |
| 网络异常 | `2` (限次重试, 上限 2) | `fetch()` 连接/TLS 异常 | `5,000 ms` (5 秒) |
| `2xx`/`3xx`/其他 `4xx` | `0` (直接透传) | 正常响应或客户端请求错误 (`400`/`403`/`404`/`422` 等) | 不冷却、不重试 |

### 3.2 Worker 入口壳层 (`src/worker.js`)
*   **Header 清洗与注入：**
    *   移除 `host`、`cookie`、`connection`、`keep-alive`、`transfer-encoding`、`upgrade`、`x-real-ip` 以及所有 `cf-*`、`x-forwarded-*` 请求头。
    *   覆写 `authorization` 为选中的 `Bearer <keys[idx]>`。
    *   当客户端未提供时，使用 `[vars]` 中的 `OPENROUTER_REFERER` 与 `OPENROUTER_TITLE` 填充 `HTTP-Referer` 与 `X-Title`。
*   **流式透传与资源释放：**
    *   需要继续重试而被丢弃的上游 `Response` 需主动调用 `res.body?.cancel?.().catch(() => {})` 释放连接；最终返回给调用方的 `Response` 不得取消，确保 `text/event-stream` 零缓冲直出，且不向普通 `/v1/*` 响应注入任何自定义调试头。
*   **可观测性：**
    *   在 Key 冷却或网络异常时输出脱敏 JSON `console.log`（仅记录 `keyIndex`、`status`、`attempt` 等，不打印 Key）。
    *   `GET /_status` 需通过 `LOCAL_PROXY_TOKEN` 鉴权后直接输出 MoonBit 生成的状态 JSON。

---

## 4. 配置与环境变量 (Configuration)

### 4.1 敏感配置 (Cloudflare Secrets)
通过 `wrangler secret put <NAME>` 注入，禁止写入代码仓库：
*   `OPENROUTER_API_KEYS` (**必填**)：逗号分隔的 OpenRouter API Key 列表，如 `sk-or-v1-xxx,sk-or-v1-yyy`。为空时返回 `500`。
*   `LOCAL_PROXY_TOKEN` (**必填**)：本地 Agent 访问网关的自定义鉴权密钥。未配置或为空时 Fail-Closed 返回 `500`。

### 4.2 `wrangler.toml` 基础配置
```toml
name = "openrouter-gateway"
main = "src/worker.js"
compatibility_date = "2026-01-01"

[build]
command = "moon build --target js --release"

[vars]
MAX_RETRY_ATTEMPTS = "5"
OPENROUTER_REFERER = "https://openrouter-gateway.local"
OPENROUTER_TITLE = "OpenRouter Multi-Key Gateway"
```

---

## 5. 边界情况与限制 (Edge Cases & Constraints)

1.  **Isolate 回收与冷启动：** Cloudflare 在空闲一段时间后会回收当前 Isolate，内存中的 `cooldown_until` 会随之重置。若未来需要跨冷启动持久化屏蔽欠费 Key，可在阶段二引入 Cloudflare KV 同步状态。
2.  **大请求体内存占用：** 因重试需要缓存 `request.arrayBuffer()`，Workers 单实例内存上限为 128MB。对于常规对话文本与多模态小图完全安全；若涉及超大文件上传，需评估单次请求体大小。
3.  **网络连通性：** 建议在 Cloudflare Dashboard 中为该 Worker 绑定自定义域名，避免 `*.workers.dev` 在部分网络环境下的波动。

---

## 6. 验收标准 (Acceptance Criteria)

*   [ ] **Fail-Closed 鉴权拦截：** `LOCAL_PROXY_TOKEN` 缺失返回 `500`；不带 Token 或携带错误 Token 请求网关，稳定返回 `401 Unauthorized`。
*   [ ] **路径映射与安全：** `/v1/models?category=...` 与 `/api/v1/chat/completions` 完整保留 Query String 正确转发；含 `..` / `%2e%2e` 返回 `400`；未知路径返回 `404`。
*   [ ] **Header 清洗：** `Host`、`Cookie`、`cf-*`、`x-forwarded-*` 不透传至上游，`Authorization` 被替换为池中 Key。
*   [ ] **轮询生效：** 连续发起 $N$ 次正常请求，请求按顺序均匀分发至配置的所有可用 Key。
*   [ ] **自动故障转移与非误杀：** 混入无效 Key（`401`）、欠费 Key（`402`）或限流 Key（`429`）时自动切换至下一个有效 Key 并重放请求体，且冷却期内不再命中故障 Key；收到 `400`/`403`/`404`/`422` 时直接透传，不重试也不冷却健康 Key。
*   [ ] **防雪崩保护：** 上游持续返回 `502` 或网络异常时，单次请求最多尝试 2 次即止损，不污染剩余健康 Key，5 秒后自动恢复。
*   [ ] **SSE 流式输出：** 开启 `stream: true` 时，响应逐块流式透传，无整包阻塞延迟。
*   [ ] **全员熔断兜底与 `/_status`：** 所有 Key 冷却中时直接返回 `503` + `Retry-After`；重试耗尽时返回最后一次上游响应（或网络异常返 `502`）；`GET /_status` 需鉴权且绝不泄露 Key 明文。
