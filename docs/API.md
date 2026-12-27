# Loyal 本地 API 参考

控制台进程同时启动两个回环 HTTP 服务：

- **对外网关** `http://127.0.0.1:8788`：供其他 Harness 使用，所有 `/v1/*` 请求都必须带用户 API Key。
- **管理面板** `http://127.0.0.1:8787`：网页与内部管理 API，不是给外部 Harness 推理用的接口。
- 内部推理进程 `llama-server` 只绑定 `127.0.0.1:18080`，由网关持有随机内部密钥；外部不要直接连接该端口。

当前 Base URL、模型 ID 与 API Key 请在本地启动后的面板「API 接入」页查看；首次运行会在本机生成独立密钥，本仓库不包含任何真实密钥或配置。下文的 `<LOYAL_API_KEY>` 表示用户 API Key，格式为 `loy_live_…`。

## 鉴权

OpenAI 路由只接受 Bearer：

```http
Authorization: Bearer <LOYAL_API_KEY>
```

Anthropic 路由 `/v1/messages`、`/v1/messages/count_tokens` 接受：

```http
x-api-key: <LOYAL_API_KEY>
```

也接受同上的 `Authorization: Bearer`。缺失、格式错误、已轮换或已撤销的密钥均返回 `401`。`x-api-key` **不能**用于 OpenAI 路由。

`GET /health`、`GET /healthz`、`OPTIONS` 预检无需鉴权。接口只允许回环 `Host`（`127.0.0.1`、`localhost`、`[::1]`），其他 Host 返回 `403`，用于阻止 DNS rebinding。

## OpenAI 兼容路由

### `GET /v1/models`

需要 Bearer。就绪时返回 llama-server 的模型列表；实测 `data[0].id == "loyal"`。模型未运行返回 `503`。

### `POST /v1/chat/completions`

请求体是 OpenAI Chat Completions JSON。网关会：

1. 把 `model` 改写为 `loyal`，因此客户端传 `gpt-4o-mini` 之类的别名也能用；建议仍明确传 `loyal`。
2. 保留采样、工具、流式等其余字段。
3. 用内部密钥转发给 llama-server，再将状态和非流式/SSE 响应原样返回。不缓冲完整回答。

常用字段：

| 字段 | 说明 |
|---|---|
| `messages` | 标准 `system` / `user` / `assistant` / `tool` 消息 |
| `stream` | `true` 时返回 `text/event-stream`（SSE） |
| `stream_options.include_usage` | 需要结束块用量时设 `true` |
| `temperature` / `top_p` / `top_k` / `min_p` / `presence_penalty` | 覆盖引擎默认采样值 |
| `max_tokens` | 最大生成 token 数（含思考内容，如开启思考） |
| `tools` / `tool_choice` | OpenAI function tools；模型返回 `tool_calls`，由 Harness 执行后回传 `role=tool` |
| `chat_template_kwargs.enable_thinking` | 默认 `true`（深度思考）；设 `false` 可更快获得直接回答 |
| `stop` | 停止序列 |

**引擎默认采样**：`temperature=1.0`、`top_p=0.95`、`top_k=20`、`min_p=0`、`presence_penalty=1.5`，来自 Loyal 官方推荐。可在控制台「推理设置 → 采样参数」修改并重启模型，使新的默认值写入启动参数；单次请求显式传入的上述字段仍覆盖默认值。工具调用建议保留这套默认值；若要逐字复现名称/ID，单次请求或控制台默认值可降低 `presence_penalty`。

默认开启思考时，响应 `choices[0].message.reasoning_content` 可能包含推理过程，`content` 为最终答案；两者合计消耗 `max_tokens`。Harness 只显示 `content` 是正常现象。关闭思考的示例：

```json
{
  "model": "loyal",
  "messages": [{"role": "user", "content": "只回复 LOYAL_OK"}],
  "max_tokens": 32,
  "temperature": 0,
  "chat_template_kwargs": {"enable_thinking": false}
}
```

非流式 `curl.exe`（Windows bash/CMD 同样可用）：

```bat
curl.exe http://127.0.0.1:8788/v1/chat/completions -H "Authorization: Bearer <LOYAL_API_KEY>" -H "Content-Type: application/json" -d "{\"model\":\"loyal\",\"messages\":[{\"role\":\"user\",\"content\":\"只回复 LOYAL_OK\"}],\"max_tokens\":32,\"chat_template_kwargs\":{\"enable_thinking\":false}}"
```

流式响应是标准 OpenAI SSE：每行 `data: {chat.completion.chunk}`，最后 `data: [DONE]`；关闭思考的增量在 `choices[0].delta.content`，用量在最后包含 `usage` 的块中。网关会保留 SSE 原始格式并设置 `Cache-Control: no-cache`、`X-Accel-Buffering: no`。

工具调用示例响应（截取要点）：

```json
{
  "choices": [{
    "finish_reason": "tool_calls",
    "message": {
      "role": "assistant",
      "content": null,
      "reasoning_content": "…可选…",
      "tool_calls": [{
        "id": "call_…",
        "type": "function",
        "function": {"name": "get_weather", "arguments": "{\"city\":\"Lisbon\"}"}
      }]
    }
  }]
}
```

把 assistant 含 `tool_calls` 的消息和 `role: "tool"`、`tool_call_id`、`content` 结果追加回 `messages` 再请求即可继续。实测模型能调用 `get_weather({"city":"Lisbon"})` 并在收到 `{"temperature_c":21,"condition":"sunny"}` 后回答 21°C、sunny。

### 其他转发路径

- `GET /v1/models/{id}`：按 OpenAI 风格转发给引擎。
- `POST /v1/completions`、`POST /v1/embeddings`：允许透传且同样改写 `model`，但 Loyal 是对话生成模型，本交付只实测了 `/v1/chat/completions` 与 `/v1/models`，不建议依赖文本补全或嵌入接口。
- `POST /v1/responses`：**未实现**，返回 `501`，`error.code="not_implemented"`，提示改用 Chat Completions。
- 其他 `/v1/*` 路径返回 `404 endpoint_not_found`。

## Anthropic Messages 兼容路由

### `POST /v1/messages`

把 Anthropic 请求翻译成对内部引擎的 OpenAI Chat Completions 调用，再把结果翻译回来。实测同时支持非流式和流式。

支持的请求内容：

- `system`：字符串或 `[{type:"text",text:"…"}]`。
- `messages[].content`：字符串或内容块数组。
- `user` 文本块；`assistant` 文本块与 `tool_use` 块（`id/name/input`）。
- `user` 的 `tool_result`（`tool_use_id/content`，字符串或文本块数组）；结果会变成 OpenAI `role=tool` 消息。同一用户轮的附加文本在其后保留。
- `tools: [{name,description,input_schema}]` → OpenAI `tools`。
- `tool_choice`: `auto`→`auto`，`any`→`required`，`none`→`none`，`tool`→指定 function。
- `max_tokens`、`temperature`、`top_p`、`top_k`、`stop_sequences`。
- `stream: true`。
- `thinking: {type:"disabled"}` → 引擎 `enable_thinking:false`。其他 `thinking` 配置不下发预算参数，模型按默认思考；内部推理不会作为 Anthropic `thinking` 块返回。
- 纯文本模型限制：`image` 块不被转发为视觉输入，会变成 `[image omitted: Loyal is text-only]` 占位文本。

非流式响应：

```json
{
  "id": "msg_<随机>",
  "type": "message",
  "role": "assistant",
  "model": "客户端请求的模型名，未传则为 loyal",
  "content": [
    {"type": "text", "text": "最终答案"},
    {"type": "tool_use", "id": "toolu_<随机>", "name": "get_weather", "input": {"city": "Lisbon"}}
  ],
  "stop_reason": "end_turn",
  "stop_sequence": null,
  "usage": {"input_tokens": 24, "output_tokens": 8}
}
```

`stop_reason`：有工具调用→`tool_use`；OpenAI `length`→`max_tokens`；其余最终停止→`end_turn`。`usage` 取自引擎 `prompt_tokens/completion_tokens`。

流式响应按顺序发出标准事件（`event:` 名与 JSON `type` 一致）：

1. `message_start`：id、role、model、空 content、初始 usage。
2. 有文本时 `content_block_start`（`text`）→ 多个 `content_block_delta`（`delta.type="text_delta"`）→ `content_block_stop`。
3. 工具调用在结束时按调用顺序发块：`content_block_start`（`tool_use`，初始 input 为空对象）→ `content_block_delta`（`input_json_delta.partial_json` 为完整 JSON 字符串片段）→ `content_block_stop`。
4. `message_delta`：`delta.stop_reason`、`delta.stop_sequence=null`、`usage.output_tokens`。
5. `message_stop`。

流中上游异常会发 `event: error`，JSON 为 `{"type":"error","error":{"type":"api_error","message":"…"}}`，随后关闭连接。思考内容不会混入 `text_delta`。

Anthropic 风格调用：

```bat
curl.exe http://127.0.0.1:8788/v1/messages -H "x-api-key: <LOYAL_API_KEY>" -H "anthropic-version: 2023-06-01" -H "Content-Type: application/json" -d "{\"model\":\"loyal\",\"max_tokens\":64,\"thinking\":{\"type\":\"disabled\"},\"messages\":[{\"role\":\"user\",\"content\":\"Reply with exactly LOYAL_OK\"}]}"
```

### `POST /v1/messages/count_tokens`

兼容端点，接受 Anthropic 请求体，按序列化后的 `messages + tools` 粗略估算 `{"input_tokens": N}`（约 4 字符/token），**不是模型真实分词器计数**，仅用于客户端预估上下文。

## 健康检查

| 请求 | 鉴权 | 就绪 | 未就绪 |
|---|---|---|---|
| `GET /health` 或 `/healthz` | 无 | `200 {"status":"ok","model":"loyal","engine":"running"}` | `503`，`status` 为 `loading_model` / `engine_stopped` / `error` |
| `GET /v1/health` | Bearer | `200 {"status":"ok","model":"loyal"}` | `503 {"status":"<engine status>","model":"loyal"}` |

“就绪”指模型已加载并完成一次预热推理。停止、重启或加载期间 `/v1/*` 推理返回 `503`，错误信为 `engine_stopped` / `engine_starting` / `engine_stopping` / `engine_error`（Anthropic 路由用 `{"type":"error","error":{"type":"api_error",…}}`）。

## 错误格式

OpenAI 路由：

```json
{
  "error": {
    "message": "可读说明",
    "type": "authentication_error | invalid_request_error | service_unavailable | api_connection_error | api_error",
    "param": null,
    "code": "invalid_api_key | invalid_json | endpoint_not_found | not_implemented | engine_stopped | upstream_unavailable | …"
  }
}
```

Anthropic 路由：

```json
{"type": "error", "error": {"type": "authentication_error | invalid_request_error | api_error | rate_limit_error", "message": "可读说明"}}
```

| HTTP | 场景 |
|---:|---|
| 400 | JSON 无效、Anthropic 缺少 `messages`、字段类型不对、配置值超界 |
| 401 | API Key 缺失/错误/已失效 |
| 404 | 未实现的 OpenAI 路径 |
| 405 | 方法不对（如 GET `/v1/chat/completions`） |
| 413 | 请求体超过 32 MiB |
| 501 | OpenAI Responses API 未实现 |
| 502 | 网关无法连接上游引擎 |
| 503 | 模型未运行/加载中/预热中 |

响应通常包含 `x-request-id`。API 路由返回 `Access-Control-Allow-Origin: *` 与预检头，方便本机浏览器型 Harness 使用；真正保护是用户 API Key。面板管理路由**没有**开放 CORS。

## 管理 API（控制台内部）

仅绑定面板端口 `127.0.0.1:8787`。所有修改请求（POST/PUT/DELETE）必须带自定义头 `x-loyal-client: panel`，否则 `403`；仅 `GET` 状态/列表不要求该头但同样要求回环 Host。网页和桌面快捷方式已自动携带。外部 Harness 不需要这些接口。

| 方法 路径 | 用途 |
|---|---|
| `GET /api/ping` | 轻量存活探测，返回 app/version/pid |
| `GET /api/status` | 引擎状态/PID/运行时长、配置、GPU、系统资源、API 统计，以及 `power` 保持唤醒状态（`enabled/active/pid/since/supported/lastError`） |
| `GET /api/models` | 本机模型目录：可运行的后端条目、当前活动模型、可用性、状态，以及仅发现但尚未适配的目录 |
| `POST /api/models/select` | 请求体 `{"id":"loyal"}` 或 `{"id":"neutrino-2"}`。未知/未适配模型返回404/409；运行或加载中的旧模型会先安全停止，再切换活动模型；不自动启动新模型 |
| `POST /api/engine/start` | 启动推理进程，异步进入 `starting`，预热完变 `running` |
| `POST /api/engine/stop` | 结束推理进程并等待释放显存，变 `stopped` |
| `POST /api/engine/restart` | 停止后重新启动 |
| `GET /api/logs?source=engine\|api\|gateway&tail=280` | 最近日志，tail 范围 20–1000 |
| `GET /api/logs/stream?source=engine\|api\|gateway&tail=0` | 新实时面板的 SSE 原始日志流。`tail=0`（默认）发送完整历史，`tail=N` 初始仅最近N行。事件 `snapshot` 首次全量快照、`lines` 增量追加、`reset` 文件截断/轮转后的新全量快照；每条日志作为原始字符串保留全部内容（只去掉行终止符），约180ms轮询并带心跳。未知来源返回400 |
| `GET /api/logs/download?source=engine\|api\|gateway` | 下载完整原始日志附件 `loyal-<source>.log`；字节内容与磁盘文件一致，不受 tail 限制 |
| `GET /api/keys` | 掩码密钥列表（不含明文） |
| `POST /api/keys {"name":"…"}` | 新建密钥，明文只在创建响应及 reveal 返回 |
| `POST /api/keys/{id}/reveal` | 取回指定密钥明文 |
| `POST /api/keys/{id}/rotate` | 轮换，旧密钥立即失效 |
| `DELETE /api/keys/{id}` | 撤销；最后一个密钥禁止删除（`409 last_key`） |
| `PUT /api/config` | 仅更新当前活动后端的配置并持久化。llama：`autoStartEngine` 与 `engine` 中 ctxSize/gpuLayers/flashAttn/threads/threadsBatch/parallel/cacheTypeK/cacheTypeV，采样参数 temperature/topP/topK/minP/presencePenalty，以及磁盘按需开关 diskMode 与空闲卸载秒数 sleepIdleSeconds。Fermion：`autoStartEngine` 与 `engine` 中 ctxSize、kvMode（auto/compact/balanced/fp16/fkv5）、reasoningEffort（none/low/medium/high/xhigh）、speculative（布尔；仅在本机已有官方草稿头时有效，小显存运行时可能自动压缩可用上下文）；不支持的字段、越界值或类型错误返回400。响应 `requiresRestart` 指示是否需重启 |
| `POST /api/power/keep-awake` | 请求体 `{"enabled":true\|false}`。运行时阻止/恢复系统空闲休眠与熄屏，不需要重启模型；`enabled` 非布尔值返回400，非Windows返回501。成功返回 `{ok:true,power:{enabled,active,pid,since,...}}`；状态不写入 `config.json`，控制台重启后关闭，辅助进程随网关退出自动释放 |
| `POST /api/selftest` | 通过本机公开 API 验证鉴权、模型列表与一次真实对话（关闭思考） |
| `POST /api/shutdown` | 停止引擎与网关；之后可用 `start.cmd` 重启 |

管理 API 修改配置只允许安全子集；端口、模型路径等仅能改本机 `data/config.json` / `data/models.json` 后重启。每个模型保留自己的设置；API 网关路径与密钥不变，但上游请求的 model 会重写为当前活动模型别名。管理接口的 `x-loyal-client` 是防跨站误触发的简单头，不是多用户鉴权；本工具假设 Windows 单用户本机使用。

### 实时脉冲（主控制台内嵌）

实时脉冲已并入主控制台 `GET /` 的 `#pulse` 与 `#logs` 区域，静态资源为 `pulse.css`、`pulse.js`，不再提供独立页面。兼容旧地址：`GET /live`、`GET /live/`、`GET /live.html` 返回 `302 Location: /#pulse`（不缓存）；旧 `live.html/live.css/live.js` 已移除。页面只读消费 `/api/status`（由既有主控制台单次轮询共享）以及上述 SSE 日志流与下载端点，不写配置、不调用模型。SSE每条 `data:` 为 JSON：`snapshot/reset` 包含 `{source,file,lines,size,offset,reset,at}`；`lines`包含 `{source,lines,size,offset,at}`。`lines` 数组每项是原来的整行文本，JSON编码只用于传输；客户端渲染时用 `textContent`，不会把日志当HTML执行。

## 存储与隐私

- `data/keys.json`：本地 API Key（明文，仅本机用户可读，以便面板显示/复制）；`data/internal.json`：网关到引擎的随机内部密钥；`data/runtime.json`：受管进程 PID。
- `logs/engine.log`：llama-server 元数据/加载/计时日志；`logs/api.log`：网关访问元数据 JSONL；`logs/gateway.log`：控制台生命周期与错误。
- 网关不记录请求/响应正文、Authorization 头或密钥明文到访问日志；面板「API 访问」只显示时间、状态码、路径、密钥名称、耗时等。提示词本身仍会经回环发送给本机推理引擎，不会离开本机。
- API Key 等敏感文件不要提交 Git 或分享。若怀疑泄露，在面板轮换或撤销即可，无需重启模型。
