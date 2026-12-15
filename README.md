# llm-pool

> 本地多上游 LLM 聚合网关：把多把 OpenAI 兼容 API key 收进一个 `baseURL`，按优先级自动换挡、冷却与故障转移。
> A zero-dependency local OpenAI-compatible gateway that pools multiple upstream API keys behind one `baseURL`, with priority-based failover and 429 cooldown.

零依赖，只需要 Node.js 20+：不用 `npm install`，不用装数据库，不用写配置语法。**你唯一必须设置的是一个本地口令 `POOL_TOKEN`，其余全部在网页控制台里点**——包括上游地址、API key、模型映射。粘贴明文 key，保存时会自动变成 `${变量}` 引用写进配置文件，明文只落在被 git 忽略的 `secrets.json`。

<img src="docs/pics/概览界面.png" alt="控制台概览：池状态、上游健康度、换挡与 429 统计" width="900">

## 它解决什么问题

同一个模型往往有好几个渠道：不同厂商的免费额度、不同账号的限流、同一个平台上的不同模型。手工在客户端里换来换去很烦，限流一次就得手动切。

llm-pool 把这件事收进一个本地进程：

- 对外只暴露一个 `baseURL` 和几个「池名」（如 `chat`、`text`），客户端不需要知道背后有几个账号、几家服务；
- 池内按 `priority` 排队，同优先级轮询分摊；
- 遇到 429 按指数退避冷却该 key 再换下一个，5xx / 超时重试一次再换，401/403 直接冷却 10 分钟；
- 冷却状态落盘，重启后仍然有效。

```
客户端 / SDK / 编辑器插件
      │  POST /v1/chat/completions   (OpenAI 兼容，流式或非流式)
      ▼
  llm-pool (127.0.0.1:8790)
      │  pool "chat"
      │   ├ priority 90   upstream-a ── 429 ──▶ 冷却 ──▶ upstream-b
      │   └ priority 50   upstream-c
      ▼
  各家上游 OpenAI 兼容接口
```

## 快速开始

### 1. 初始化（只做一次）

```bat
git clone <本仓库地址> llm-pool
cd llm-pool

copy config.example.json config.json
copy secrets.example.json secrets.json
```

macOS / Linux 用 `cp` 代替 `copy`。两个模板里已经填好了能直接跑通的占位值，**不用先改任何东西**。

仓库里不带任何真实配置：`config.json`、`secrets.json`、`state.json`、`logs/` 全在 `.gitignore` 中，只提交 `*.example.json` 模板。你复制出来的那两个文件就是你的本地实例，改坏了随时从模板重来。

### 2. 改一个口令（唯一建议手动改的地方）

打开 `secrets.json`，把 `POOL_TOKEN` 换成一个你自己的口令：

```json
{ "POOL_TOKEN": "换成你自己的口令" }
```

不换也能跑（模板里是 `change-me-local-pool`），但网关只监听 `127.0.0.1` 之外没有任何保护——本机任何程序都能白用你的 key，所以建议换掉。

上游的 API key **不在这里填**，留给控制台。

### 3. 启动

- **Windows**：双击 `start.cmd`。
- **macOS / Linux**：`./start.sh`。
- **装了 DSH 插件**：什么都不用做，DSH 启动时会自动把网关拉起来（见[随宿主自动启停](#随宿主自动启停)）。

看到 `llm-pool 已启动 http://127.0.0.1:8790/v1` 就好了。

### 4. 打开控制台

双击仓库根目录的 **`控制台.url`**（首次使用先从模板复制一份）：

```bat
copy 控制台.url.example 控制台.url
```

浏览器会直接打开控制台，并且已经用 `secrets.json` 里的口令连上，不用手输。想随时查看的话，**把这个页面加入浏览器收藏夹**即可，之后从收藏栏一点就回来（控制台就是个普通网页，刷新、开多个标签页都没问题）。

> macOS / Linux 没有 `.url` 快捷方式：直接访问 `http://127.0.0.1:8790/console`，口令输一次即可（同一浏览器会话内有效），或收藏带口令的地址 `http://127.0.0.1:8790/console?token=你的口令`。

## 在控制台里加一个上游（不用改配置文件）

打开「上游管理」→ 点池卡片底部的「＋ 新增服务此池的上游」：

<img src="docs/pics/增加修改上游模型界面.png" alt="编辑上游：地址、明文 key、拉取模型、模型映射" width="900">

按顺序填四样东西就够了：

1. **baseURL**：到 `/v1` 结尾，例如 `https://api.example.com/v1`。
2. **apiKey**：直接粘贴明文。保存时会自动生成 `${KEY_你的上游ID}` 引用写进 `config.json`，明文只落在 `secrets.json`（已在 `.gitignore` 中）。想复用已有 key 就保留原来的 `${引用}` 不动。
3. **拉取模型列表**：现场请求该上游的 `/models`，把可用模型列成一排按钮；**点一下按钮就填进模型映射**，不用手抄模型 id。
4. **测试连通**：用当前填的地址和 key 现场打一次请求，确认地址、key、模型都对得上（不落盘）。

模型映射决定这个上游服务哪个池——一个上游只服务一个池，填了某池的模型 id 后其余池会锁定。填完点「保存到草稿」，再点右上角「**保存并热重载**」，配置立即生效，**不用重启网关**。

需要新池（比如再来一个便宜的小模型池）就到「模型池」页新增：

<img src="docs/pics/模型池界面.png" alt="模型池：池 id、上下文窗口、是否支持图片、服务上游数" width="900">

池是对外暴露的「模型名」，客户端把它当模型 id 用。`上下文窗口` 决定多长的请求还能选到它，`图片` 决定带图请求会不会发给它。

## 控制台有什么

| 页 | 作用 |
|---|---|
| **概览** | 各池健康上游数、总请求数、自动换挡次数、429 累计、流中断；每个上游的成功率 / 429 / 5xx / 当前状态。6 秒自动刷新，编辑时不会打断你 |
| **上游管理** | 按池分组列出所有上游。**拖动任意一行**可调整池内优先级，或拖到另一个池卡片完成换池；支持新增、编辑、复制、停用、删除 |
| **模型池** | 新增 / 编辑 / 删除池，设置上下文窗口与是否支持图片 |
| **日志** | 最近 200 条调用，8 秒自动刷新，展示换挡链路、耗时、首字延迟、上下行字节数与分片数 |

<img src="docs/pics/上游管理界面.png" alt="上游管理：按池分组、拖动调整优先级" width="900">

<img src="docs/pics/日志界面.png" alt="调用日志：换挡链路、耗时、首字延迟与结果" width="900">

日志里红色标出的是该次尝试失败的上游，鼠标悬停可以看失败原因与当时请求的模型。下面这种链路就是它存在的意义：前两个上游不可用，第三个接住：

<img src="docs/pics/换挡示例.png" alt="换挡链路：上游连续失败后落到可用上游" width="900">

**保存机制**：所有改动先进页面草稿（顶部出现「有未保存的修改」），点「保存并热重载」才写入 `config.json` / `secrets.json` 并热重载；随时可以「放弃修改」。保存前会走完整校验（id 重复、baseURL 格式、引用未设置等都会拦下并提示，不会把坏配置写进文件）。

## 接入客户端

把客户端的 `baseURL` 指向 `http://127.0.0.1:8790/v1`，API key 填 `POOL_TOKEN`，模型名填池 id（`chat` / `text` / 你自己加的池）。

以 DeepSeek Harness（DSH）为例，在 `~/.dsh/profiles/desktop/cordis.patch.yml` 的 `llm-pi-ai` 下追加 provider：

```yaml
      llm-pool:
        displayName: 本地池
        apiKeyEnv: POOL_TOKEN
        api: openai-completions
        baseURL: http://127.0.0.1:8790/v1
        models:
          - id: chat
            name: chat
            contextWindow: 1024000
            maxTokens: 65536
            input: [text, image]
          - id: text
            name: text
            contextWindow: 512000
            maxTokens: 131072
            input: [text]
```

并在 `~/.dsh/.credentials.yaml` 的 `refs:` 下补一行 `POOL_TOKEN: <与 secrets.json 一致的值>`，重启 DSH 后在模型选择里即可看到。

### 随宿主自动启停

`dsh-plugin/` 是 DSH host 插件（包名 `dsh-llm-pool`）：宿主启动时拉起网关（已在运行则只探活，不重复启动），退出时尽力收掉网关；网关异常退出会自动重启，连续 5 次快速失败后放弃。

```bash
dsh plugin --profile desktop add "link:<llm-pool 所在路径>/dsh-plugin"
```

日志：`~/.dsh/llm-pool/host.log`（插件决策）、`~/.dsh/llm-pool/gateway.log`（网关 stdout/stderr）。可用 `LLM_POOL_DIR`、`LLM_POOL_PORT`、`LLM_POOL_NODE` 覆盖默认值。

## 路由行为

1. 多个上游可以共同服务同一个池：按 `priority` 从高到低尝试，同优先级轮询。
2. **429**：该 key 冷却后换下一个，连续 429 依次翻倍冷却时长；同一把 key 在一次请求里最多原地重试 1 次。
3. **5xx / 超时 / 连不上**：同上游重试一次（尚未收到任何字节时），仍失败则换。
4. **401 / 403**：该 key 冷却 10 分钟，不反复试探。
5. **400 类**：请求本身有问题，直接透传，不做无意义换挡。
6. **流式**：开始输出字节后不再重试，出错如实中断。
7. **大请求**：估算输入超过某上游 `maxInputTokens` 就不走它。
8. **全部不可用**：若最早恢复时间 ≤ 10s 则等待后重试一次，否则返回 503 + `retry-after`。
9. 冷却状态存 `state.json`，重启后继续有效。

## 接口

| 接口 | 用途 |
|---|---|
| `POST /v1/chat/completions` | 主入口，流式 / 非流式 |
| `GET /v1/models` | 客户端探测模型列表（免鉴权） |
| `GET /healthz` | 存活与各上游健康状态（免鉴权） |
| `GET /stats` | 请求数、换挡次数、每个 key 的 429 / 失败计数 |
| `POST /admin/reload` | 热重载 `config.json` + `secrets.json` |

`logs/requests.jsonl` 一行一次请求，含每次尝试的上游、状态码、耗时与切换原因。

## 手动改配置（可选）

控制台覆盖了日常全部操作。以下情况仍需要手改 `config.json`：`listen`（监听地址/端口）、`policy`（重试与冷却参数）、`auth`（鉴权方式）。

`config.json` 的结构：`listen` / `auth` / `server` / `policy` / `models` / `upstreams`。上游是数组，加几条就有几条：

```json
{
  "id": "provider-a",
  "displayName": "Provider A",
  "priority": 90,
  "enabled": true,
  "baseURL": "https://api.example.com/v1/",
  "apiKey": "${KEY_PROVIDER_A}",
  "modelMap": { "chat": "their-model-id" },
  "maxInputTokens": 1048576,
  "supportsImages": true,
  "minGapMs": 1000
}
```

| 字段 | 说明 |
|---|---|
| `id` | 唯一标识，日志与 `/stats` 里用它 |
| `priority` | 越大越优先；同优先级内轮询 |
| `baseURL` | 到 `/v1` 为止，实际请求 `{baseURL}/chat/completions` |
| `apiKey` | `"${隐签名}"`，从 `secrets.json` 或同名环境变量取值 |
| `modelMap` | 池 id → 该上游的真实模型名；没映射的池会跳过该上游 |
| `maxInputTokens` | 估算输入超过它就不选该上游（默认不限） |
| `supportsImages` | 请求带图片时是否可选（默认 true） |
| `minGapMs` | 同一把 key 两次请求的最小间隔 |
| `headers` | 可选，附加请求头 |
| `enabled` | `false` 可临时停用，无需删条目 |

改完不用重启：`curl -X POST http://127.0.0.1:8790/admin/reload -H "Authorization: Bearer <POOL_TOKEN>"`，或者干脆在控制台点一次「保存并热重载」。

## 目录结构

```
src/
  server.mjs        HTTP 入口与路由
  router.mjs        上游选择、重试与冷却
  upstream.mjs      单次上游请求与流式透传
  config.mjs        配置加载、校验与热重载
  estimate.mjs      输入 token 估算
  console.mjs       管理控制台后端
  console.html      管理控制台前端（单文件，无构建）
  state-store.mjs   冷却状态持久化
  logfile.mjs       请求日志
dsh-plugin/         DSH 宿主插件（自动启停网关）
scripts/            辅助脚本
test/               路由、网关、控制台、估算的测试与假上游
```

## 测试

```bash
npm test
```

用假上游覆盖 429 换挡、冷却跳过、流式透传、超上下文 503、鉴权失败，以及控制台的掩码化、保存（明文只进 `secrets.json`）、热重载、非法数据 400 等场景，不需要真实 key。

## 已知限制

- **流式中途失败无法换挡**：字节已发给客户端，重试会造成重复输出，只能中断并记日志。
- **不做批量队列**：面向日常交互，不是并发压测工具；同一把 key 有 `minGapMs` 节流。
- **token 估算是启发式的**（CJK 0.7/字，其他 0.3/字符），再乘 `policy.estimate.safetyFactor`（默认 1.25）；超限时上游仍会报错，网关继续换下一个。
- **上游条款风险自担**：多账号共用或转发可能违反上游服务条款。
- 网关默认只监听 `127.0.0.1`；`POOL_TOKEN` 务必改掉默认值，否则本机任何程序都能白用这些 key。
