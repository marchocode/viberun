# VibeRun API 与 SSE

[返回安装与运维指南](../README.md)

## 认证

`GET /health` 公开，正常返回 `{"ok":true}`。`POST /api/login` 以 JSON 提交 `{"password":"管理员密码"}`，成功返回 `{"token":"…"}`。JWT 有效期为 8 小时，每个来源 IP 每分钟最多尝试登录 8 次。

其余 `/api` 请求需要 `Authorization: Bearer <token>`，带请求体时使用 `Content-Type: application/json`。路径中的 `:id` 为相应资源的 UUID。

## 模型与工作区

| 路径 | 方法 | 用途 |
| --- | --- | --- |
| `/api/llm-configs` | GET、POST | 列出或新增模型 |
| `/api/llm-configs/:id` | GET、PATCH、DELETE | 获取、修改或删除模型 |
| `/api/llm-configs/test` | POST | 测试完整配置，可携带已有配置的 `id`，成功返回耗时 `ms` |
| `/api/workspaces` | GET、POST | 列出或创建工作区 |
| `/api/workspaces/:id` | GET、PATCH、DELETE | 获取、修改或删除工作区 |

模型配置字段为 `name`、`provider`、`model`、`baseUrl`、`apiKey` 和可选的 `isDefault`。支持 `Anthropic`、`OpenAI`、`DeepSeek`、`vLLM`、`OpenAI Compatible`。只有 vLLM 可不提供密钥。响应仅返回 `apiKeyMasked`。编辑时若服务商和地址不变，省略 `apiKey` 会保留原值。

第一条配置自动成为默认项。向目标配置 PATCH `{"isDefault":true}` 可切换默认项。删除默认项后自动补选，关联工作区解除绑定。

工作区字段为 `name` 和可选的 `llmConfigId`。传入 `{"llmConfigId":null}` 恢复跟随全局默认模型。更换模型或更新密钥会回收受影响的 Agent 进程。

## 对话

以下示例假设已设置 `TOKEN` 和 `WORKSPACE_ID`。发送消息会调用工作区所选模型，可能产生费用。生成、停止和应用管理需要后端配置 `DOMAIN`。

```bash
BASE="https://example.com/api/workspaces/$WORKSPACE_ID"
curl -N "$BASE/chat" \
  -H "Authorization: Bearer $TOKEN" \
  -H 'Content-Type: application/json' \
  -d '{"message":"简述项目结构，暂不部署。"}'
```

`POST /api/workspaces/:id/chat` 返回 SSE，每个事件的 `data` 是 JSON。一个工作区同时只处理一轮，单轮最长 30 分钟。断线会中止 Agent，客户端应避免自动重发 POST。

| 事件类型 | 关键字段 |
| --- | --- |
| `text_delta` | `delta` 为新增文本 |
| `tool_start` | `toolCallId`、`name`、`args` |
| `tool_log` | `toolCallId`、`log`，普通工具的 `final: true` 表示完整结果 |
| `tool_end` | `toolCallId`、`ok` |
| `deploy_success` | `app_name`、`url` |
| `error` | `message` |
| `done` | `status` 为 `ok`、`error`、`timeout` 或 `stopped` |

- `POST /api/workspaces/:id/stop` 停止当前 Agent 进程组。已经交给 Docker 的任务可能继续。
- `GET /api/workspaces/:id/chat` 按时间顺序返回最近 50 轮。每轮历史事件约有 256K 字符的存储预算。超限时 `truncated` 为真。

## 应用管理

下表路径均相对于 `/api/workspaces/:id/apps`。

| 方法 | 相对路径 | 用途 |
| --- | --- | --- |
| GET | 空路径 | 获取应用列表 |
| GET | `/events` | 订阅工作区部署事件流 |
| GET | `/:name/logs` | 读取最近日志 |
| GET | `/:name/logs/stream` | 订阅实时日志流 |
| POST | `/:name/start`、`/:name/stop`、`/:name/restart` | 启动、停止或重启 |
| DELETE | `/:name` | 销毁容器及匿名卷 |

`POST /internal/deploy` 仅接受控制面回环地址的请求，须携带管理员 JWT 或当前 Agent 的工作区临时凭据。请求体包含 `workspace_id`、`app_name` 和整数 `port`（1 至 65535）。健康检查失败时返回 502，并附带阶段和日志。Traefik 不向公网转发此路径。

常见状态码包括 400（输入无效）、401（认证失败）、404（资源或路由不存在）、409（名称冲突或资源占用）、429（登录限流）和 502（上游模型或部署失败）。
