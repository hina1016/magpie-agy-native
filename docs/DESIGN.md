# 设计与实现

本文面向想了解或修改插件的人。使用说明见 [README](../README.md)。

## 组成

| 文件 | 运行在哪 | 作用 |
| --- | --- | --- |
| `agent.js` | magpie 主进程（moejs） | 在 Agents 页加一行开关。打开时，把网关地址、这一行的 key 和 magpie 提供给这一行的模型写进 `~/.config/magpie/agy-native.json`。 |
| `index.mjs`、`lib/supervisor.mjs` | magpie 的插件宿主（Bun） | 看护进程。这一行开着时，保证本地端点在运行，并让 Antigravity 指向它（macOS、Linux 上写 shell 配置块，Windows 上设用户环境变量）；关掉时撤掉。 |
| `daemon.mjs`、`lib/proxy.mjs` | 独立进程（magpie 自带的 Bun） | 本地 Cloud Code 端点，即 Antigravity 语言服务通过 `CLOUD_CODE_URL` 改连的地址。 |
| `lib/models.mjs` | 端点 | 把 magpie 的模型整理成条目族和条目 id。 |
| `lib/catalog.mjs` | 端点 | 在 Google 的模型目录里追加条目。 |
| `lib/placeholders.mjs` | 端点 | 占位枚举编号的分配和保存。 |
| `lib/flags.mjs` | 端点 | 改写 Orchestrator 名单和开关刷新的路由。 |
| `lib/gemini.mjs` | 端点 | Cloud Code 请求与 magpie Gemini 接口之间的转换。 |
| `lib/signatures.mjs` | 端点 | 推理签名的保管与还原。 |
| `lib/handover.mjs` | 端点、看护进程 | 新旧端点交接时用的锁文件。 |
| `lib/shell.mjs` | 看护进程、端点 | shell 配置块的写入与移除（macOS、Linux）。 |
| `lib/winenv.mjs` | 看护进程、端点 | Windows 上 `HKCU\Volatile Environment` 里 `CLOUD_CODE_URL` 的读写。 |
| `lib/winstart.mjs` | 看护进程 | Windows 上通过 WMI 启动端点，让它不在 magpie 的 job 里。 |
| `lib/upstream.mjs` | 端点 | magpie 网关的 `fetch` 请求，以及 Go 不可用时的回退。 |
| `lib/google-transport.mjs`、`lib/go-transport.mjs` | 端点 | 选择 Google 传输；用 stdio JSON-RPC 与 Go 转发器通信，含流式背压、取消和退出。 |
| `native-src/`、`native/` | Go 转发器 | 只用 Go 标准库，六个平台的构建源码与随包二进制。 |
| `lib/local.mjs` | 端点、看护进程 | 插件自己对本地端点的请求（健康检查、交接、退出），走 `node:http`。 |

## 改道

Antigravity 的语言服务（App 里的 `language_server`，以及 `agy`）会读取环境变量 `CLOUD_CODE_URL`，用它替换 Cloud Code 地址。日志里会出现：

```
Overriding CloudCodeServerURL via CLOUD_CODE_URL environment variable
```

在 macOS 和 Linux 上，App 每次启动语言服务，都会读一遍登录 shell 的环境（`$SHELL -ilc env`，同时设置 `ANTIGRAVITY_RESOLVING_ENVIRONMENT=1`），并把读到的环境合并给语言服务。所以只要在 shell 配置文件里写入下面这一段，就能改道，不需要修改 App：

```sh
# >>> magpie agy-native >>>
case $- in
*i*)
  case "$(command curl -fsS -m 1 --noproxy '*' http://127.0.0.1:47390/__agy-native/health 2>/dev/null ||
    command wget -qO- -T 1 -t 1 --no-proxy http://127.0.0.1:47390/__agy-native/health 2>/dev/null)" in
    *'"name":"magpie-agy-native"'*) export CLOUD_CODE_URL=http://127.0.0.1:47390 ;;
  esac
  ;;
esac
# <<< magpie agy-native <<<
```

- **只认本插件的端点**：健康检查的回复里要有 `"name":"magpie-agy-native"` 才导出变量。端点不在时，Antigravity 直连 Google。端口上换成了别的程序（比如对任何路径都回 200 的网页开发服务器）时也一样，否则 Antigravity 会把 Google 令牌发给它（0.1.11 起；之前只看状态码是不是 2xx）。
- **不用管道**：sh 里用 `case` 匹配回复，不用 `curl | grep`。配置文件里开了 `pipefail` 时，grep 匹配完就退出，curl 可能因此报错，整条管道就算失败。fish 没有 pipefail，用它自带的 `… | string match -q`，不依赖 grep。
- **curl 或 wget，都不走代理**（0.1.12 起）：没有 curl 时改用 wget，Ubuntu 桌面版默认只带 wget。两者都不经过环境里设置的代理，端点就在本机。前面加 `command`，跳过同名的 alias 和函数。两个都没有时，什么也不导出，也不输出报错。
- **只在交互式 shell 里生效**（`shell: "all"`，0.1.12 起）：Linux 的桌面会话登录时也会读 `~/.profile`，那时导出的变量会传给之后启动的所有程序，端点走了也还在。终端和 App 读环境时都是交互式 shell，不受影响。
- **只对 App 生效**：`shell: "app"` 把交互判断换成 `ANTIGRAVITY_RESOLVING_ENVIRONMENT` 判断。
- **写到哪些文件**：登录 shell 的配置文件（zsh 是 `~/.zshrc`；bash 是 `~/.bash_profile`、`~/.bash_login`、`~/.profile` 里第一个存在的；fish 是 `config.fish`），以及别的 shell 已经存在的配置文件。Linux 上的终端开的是非登录 shell，bash 只读 `~/.bashrc`，所以 `shell: "all"` 时 bash 还会写一份到 `~/.bashrc`（0.1.12 起）。Ubuntu 的 `~/.profile` 会再读 `~/.bashrc`，这时代码段在 App 读环境时跑两遍，结果一样。

### Windows

Windows 上的 App 不读任何 shell 配置（它的读取函数在 win32 上直接返回空环境），语言服务拿到的是 App 自己启动时的环境，也就是 Explorer 根据注册表建出来的环境。所以 Windows 上插件把 `CLOUD_CODE_URL` 写进当前用户的 `HKCU\Volatile Environment`（0.1.12 起，`lib/winenv.mjs`）：

- **只在本插件的端点在线时设置**：看护进程每次检查都问一下端口，回复表明是本插件才写入；这一行关掉、`shell` 设为 `off`、端口上换成了别的程序时立即删掉。端口只是空了（交接时会空出几十毫秒）就再等一次检查，第二次还空才删。端点自己停下时（交接给后继者除外）也会删掉指向自己端口的值。看护进程每次检查都重新读一遍这个值（0.1.14 起；`reg.exe`，几毫秒），所以一个旧端点在后继者已经上线后才删掉它，下一次检查就会写回。
- **易失键**：Windows 在用户注销时清空这个键，所以重启之后不会残留，不管之前发生了什么。`HKCU\Environment`（`setx` 写的地方）不动。
- **通知**：写入后用 PowerShell 广播 `WM_SETTINGCHANGE "Environment"`，和 `setx` 一样。.NET 改用户变量后都会广播，所以脚本删一个不存在的用户变量来触发它。
- **之后启动的程序才看得到**：Explorer 启动的程序（开始菜单、任务栏）和 Windows Terminal 的新标签页会拿到，已经在运行的不会。`shell: "app"` 在 Windows 上和 `all` 一样，没法只对 App 生效。
- 在 GitHub Actions 的 windows-latest 上验证过（`test/platform/windows-env.ps1`）：这个键是易失的；写入后 Explorer 启动的程序能看到，删除后新启动的看不到；`HKCU\Environment` 不受影响。

- **写入与移除**（0.1.11 起），目标是移除后文件逐字节恢复原样：
  - 写入时，配置块接在原文件末尾，中间只补一个换行。原文件以换行结尾，块前就空一行；不以换行结尾，这个换行用来结束最后一行。原文件末尾的空行不动。
  - 移除时，删掉配置块和它前面那个换行。块后面还有别人追加的内容时，只有块前是空行才删这个换行，免得把两行接成一行。
  - 更新时，原地替换旧块，不挪到文件末尾。
  - 配置文件原本不存在、是插件新建的，会在 `backups/` 里留一个 `<文件名>.<目录名>.made-by-agy-native` 标记。移除后文件为空，就连文件和标记一起删掉。这对 bash 尤其重要：一个空的 `.bash_profile` 会让 bash 不再读 `.profile`。
  - 0.1.10 及更早写入时把原文件末尾的换行统一成了一个，这部分已经无法还原；移除它们写的块，结果和以前一样。

## 端点：透传和三处改写

端点只监听 127.0.0.1。请求体一律原样转发给 `https://daily-cloudcode-pa.googleapis.com`（请求头里的 Google 令牌也照样带上），由 Go `net/http` 发出，只有三处例外：

1. **`v1internal:fetchAvailableModels`**：在 Google 返回的目录里追加 magpie 的条目（见[模型条目](#模型条目)）。
2. **`v1internal:listExperiments`**：改写其中两个实验开关（见 [Orchestrator](#orchestrator)）。
3. **`v1internal:streamGenerateContent` / `generateContent` 且 `model` 是 magpie 条目**：不发给 Google，交给 magpie 处理（见[生成请求](#生成请求)）。

日志里，发往 Google 的每个生成请求只记录请求类型和模型 id，不记录内容。

### Google 看到的连接

0.1.13 起，请求体不变，Google 请求改由随包的 Go 1.27.4 `net/http` 客户端发出。2026-12-02 的本机隔离实测和取舍见 [FINGERPRINT](FINGERPRINT.md)。密码套件、曲线、签名算法、TLS 扩展顺序和 ALPN 在这次采样中与原版一致；不承诺 Google 内部 Go 版本、所有平台、代理路径或每次随机握手相同。

缺少 Go 二进制或启动握手失败时，`lib/google-transport.mjs` 回退到 Bun 并在日志和健康检查中明确显示 `bun-fallback`。请求交给 Go 后不会重放。Go 侧按 `net/http` 规则序列化普通头，未实现 Bun 的请求头原序。测试用的本机上游直连；生产 Google 继续使用插件的 `proxy` 或 `HTTPS_PROXY`，不额外采用 `HTTP_PROXY`。

0.1.12 及更早版本的实测差异：

- magpie 自带的 Bun 1.4.5（实际运行环境）：走 HTTP/1.1；按自己的顺序重排请求头；补上语言服务不发的 `Accept: */*` 和 `Connection: keep-alive`；`Accept-Encoding` 保留语言服务的 `gzip`。
- TLS 由 Bun 的 BoringSSL 完成，不是 Go 的 `crypto/tls`，TLS 指纹也就不同。
- 用 Node 24 手动运行时（`node daemon.mjs`），fetch 还会加上 `accept-language: *` 和 `sec-fetch-mode: cors`。

README 的「账号风险」写明了这一点。

### 只服务本机的 Antigravity

网页也能访问 127.0.0.1。如果不设防，打开一个专门针对这个端口的网页，就能借端点调用 magpie 的模型，消耗你的额度。所以端点先看请求是谁发的（`callerRefusal`，0.1.9 起，0.1.11 收紧），下面几种一律回 403，什么也不转发：

- **Host 不是 `127.0.0.1:<端口>` 或 `localhost:<端口>`**：用 DNS 重绑定把自己的域名指到 127.0.0.1 的网页，发来的 Host 是它自己的域名。端口取端点实际监听的端口。`[::1]`、`*.localhost`、不带端口的 Host 都不认。
- **带 `Origin`**（包括 `null`）：浏览器发的每个 POST 都带。
- **带任何 `Sec-Fetch-*` 头**：Chrome、Firefox、Safari 给发往本机的每个请求都加。
- **生成请求不是 `Content-Type: application/json`**：浏览器不经预检能发出的 POST，只有 `text/plain`、表单和不带类型这几种。

同一种来源被拒，日志只记一行，写明是因为哪个头。管理接口的令牌用 `timingSafeEqual` 比较。

插件自己对端点的请求（看护进程的健康检查和交接，新端点查看谁占着端口）走 `node:http`（`lib/local.mjs`）。它只带 Host 和 Connection。Node 的 fetch 会自己加上 `Sec-Fetch-Mode`，所以不能用它；0.1.9 和 0.1.10 因此没有拒绝这个头，0.1.11 换掉 fetch 后才把它加上。测试里也用 `node:http` 发请求（`test/request.mjs`）。

这几条规则的依据：

- 2026-12-01，agy 1.5.20 经一个记录端口发出 8 类共 22 个请求，包括 `streamGenerateContent`。每个都只带 Host、User-Agent、Content-Length、Authorization、Content-Type、Accept-Encoding 六个头，走 HTTP/1.1。Host 取自 `CLOUD_CODE_URL`，也就是 `127.0.0.1:端口`；Content-Type 都是 `application/json`。没有 `Origin`，没有 `Sec-Fetch-*`，也没有 `Accept`。2026-11-29 的 9 个请求也是这样。
- 桌面版 2.36.0 的语言服务，环境里是 `CLOUD_CODE_URL=http://127.0.0.1:47390`。从 0.1.9 上线（2026-11-29 21:04）到 2026-12-01 上午，端点服务了它和 agy 的 93 个 Google 回合、136 个 magpie 回合，没有拒绝过一个请求。
- 两个二进制里都有 `Sec-Fetch-Mode`、`Sec-Fetch-Site` 字符串（在 Go 的字符串表里），看不出是否用于发请求，所以以实测为准。
- Antigravity 里只有语言服务器和两个 Helper 进程的环境里有 `CLOUD_CODE_URL`。观察期间，连到端点的只有语言服务器和插件自己。
- magpie 自己的网关在 c431225a 里也把 `Origin`、`Sec-Fetch-Site`/`Sec-Fetch-Mode` 当作浏览器的标志。

`test/callers.test.mjs` 把每种情况都经真实端点发一遍，只用 `createProxy`，所以可以原样拿去测旧版本：在 0.1.8 上，11 个拒绝用例全部失败；在 0.1.10 上，端口、`[::1]`、`Sec-Fetch-Mode`、`Sec-Fetch-Dest` 和 Content-Type 这 5 个失败。

## 模型条目

- **id**：`magpie-<provider>-<model>`；有推理档位的模型，每个档位一个条目，id 为 `<组 id>-<档位>`。两个模型的 id 撞名时，后一个按 magpie 模型 id 加一段短哈希，保证结果稳定。
- **枚举**：每个条目要声明一个语言服务认得的模型枚举，运行时才知道的模型只能用占位枚举 `MODEL_PLACEHOLDER_M0`–`M1650`（2.36.0 和 agy 1.5.20 都是这 1651 个，中间没有空号）。分配方式见[占位编号](#占位编号)。
- **档位**：写进 `groupedModels`（`supportedThinkingLevels`），这样模型选择器会显示档位子菜单。默认档位取 `high`，没有 `high` 就取中间那档。
- **排序**：magpie 条目追加到名为 Recommended 的排序（没有就用第一个排序）的第一组末尾，选择器只显示这一组。目录里没有排序时不新造，选择器这时会列出全部模型。
- **不覆盖官方**：和官方 id 重名的 magpie 条目直接跳过。
- **窗口**：`maxTokens` 取 magpie 报告的上下文窗口；`maxOutputTokens` 取 magpie 报告的最大输出，不超过窗口的一半。这个值既决定压缩点，也是每一轮请求的输出上限，见下文。
- **`apiProvider`**：默认 `API_PROVIDER_OPENAI_RESPONSES_VERTEX`，原因见下文。

### 占位编号

会话选中的模型、Orchestrator 设置里保存的模型（如 `orchestratorExecutorModel = MODEL_PLACEHOLDER_M1220`），存的都是枚举值，不是条目 id。所以一个条目的编号一旦分出去，就不能再变。

- **范围**：M1000–M1650。Google 自己的条目目前用的是 M18–M681（2026-11-29）。
- **绑定**：条目 id 第一次出现时分到一个编号，存进 `placeholders.json`，之后一直沿用。暂时不在列表里的条目也保留编号，等它回来时还是原来那个。
- **起点**：新条目从 id 的 FNV-1a 哈希对应的编号开始找，往后取第一个空号。这样各条目散布在整个范围里，不会挤在开头；新条目分到哪个编号，主要看它自己的 id，而不是它前面已经有多少条目。
- **让位**：Google 的条目用上了某个编号时，占着它的 magpie 条目换一个新编号，其他条目不动。
- **回收**：范围用满时，从这次没出现的条目里，挑最久没出现过的那个，收回它的编号。

### 为什么不受 256K 上限约束

语言服务在 `utils.GetCheckpointConfig` 里计算压缩点，规则是 `maxTokens − max(maxOutputTokens, 40000)`。只有 `apiProvider` 为 `GOOGLE_VERTEX`、`GOOGLE_GEMINI`、`ANTHROPIC_VERTEX` 的条目，会再和 256000 取最小值；这个结论来自对 2.36.0 的反汇编。

实测，声明 `maxTokens = 1,000,000`、`maxOutputTokens = 32768`，并让模型上报不同的 prompt token 数：

| apiProvider | 上报 30 万 | 上报 90 万 | 上报 97 万 |
| --- | --- | --- | --- |
| `GOOGLE_GEMINI` | 压缩 | | |
| `GOOGLE_EVERGREEN`、`OPENAI_VERTEX`、`OPENAI_RESPONSES_VERTEX` | 不压缩 | | |
| `OPENAI_RESPONSES_VERTEX` | | 不压缩 | 压缩（阈值 96 万） |

2026-11-30 又用 agy 和一个模拟模型测了 `maxOutputTokens` 的作用。窗口都声明 50 万：

| 声明的 `maxOutputTokens` | 上报 30 万 | 上报 40 万 |
| --- | --- | --- |
| 250000 | 压缩 | |
| 125000 | 不压缩 | 压缩 |

两者的压缩点分别是 25 万和 37.5 万，和上面的规则一致；上一张表里的 96 万阈值，就是 32768 不足 4 万、按 4 万算出来的。压缩时，语言服务先向同一个模型发一个 `requestType` 为 `checkpoint` 的请求（`maxOutputTokens` 为 16384），之后的 agent 请求里只剩 1 条 content。

另外三点：

- 四种 `apiProvider` 下，语言服务发出的请求结构相同。
- 语言服务以模型上报的 `usageMetadata` 为准来决定压缩，所以端点会把 magpie 返回的用量原样转回去。
- 条目声明的 `maxOutputTokens` 也会原样成为每个 agent 请求的 `generationConfig.maxOutputTokens`。它越大，每一轮能输出的越多，压缩点也越靠前。输出和窗口一样大的模型（如 grok-4.7 的 50 万/50 万），声明的是半个窗口，所以在窗口一半处压缩，每一轮最多也能输出半个窗口。

## 生成请求

- **只取 Gemini 字段**：只保留内层请求里的 Gemini 字段（`contents`、`systemInstruction`、`tools`、`toolConfig`、`generationConfig`、`safetySettings`）。Cloud Code 包装（`project`、`labels`、`sessionId`）和语言服务的请求头都不往下传。
- **推理档位**：先去掉语言服务按目录推出来的 `thinkingConfig`。条目带档位时，改写成 `{thinkingLevel: <档位>, includeThoughts: true}`，magpie 会把它映射成对应的推理强度；没有档位的条目就按模型默认。
- **工具参数里的整数**：Cloud Code 请求是 protobuf JSON 格式，工具参数里的 int64 字段（`maxItems`、`minLength` 等）会写成字符串。Google 能接受，OpenAI 兼容的服务商会拒绝，所以端点先把它们转成数字。
- **工具结果来自 user**：语言服务把一轮的工具结果（`functionResponse`）放在 role 为 `model` 的 content 里（2026-11-29 用 agy 抓到的）。Gemini 的接口要求工具结果来自 user，检查角色的服务会拒绝，所以端点把它们移进一条 user content；同一条 content 里还有别的部分时拆成两条，别的部分在前（`toolResultsFromUser`，0.1.10 起）。
- **会话粘性**：带上 `X-Magpie-Session: agy-<sessionId>`，让同一个会话尽量落在同一个账号上，保留提示缓存。
- **发往 magpie**：请求发到 `<网关>/v1beta/models/<provider/model>:streamGenerateContent?alt=sse`，并带上这一行的 agent key，这样用量会记在这一行名下。
- **回包**：每个分块包成 `data: {"response": <分块>}`。magpie 报错时，返回 400 `FAILED_PRECONDITION`，避免语言服务重试一个已经计费的请求。

### 推理签名

magpie 模型在工具调用上附带的 `thoughtSignature` 只有 magpie 认得。语言服务会把它留在会话里，会话中途切到 Google 模型时就会发给 Google。因此：

- **回给语言服务时**：每个工具调用的签名都换成 Google 文档里给外来历史用的占位值 `skip_thought_signature_validator`，原本没有签名的工具调用也加上，这样切到 Google 模型时 Google 能接受这段历史。真实签名存进 `signature-vault.json`。
- **怎么找回**：每个签名存两份键，一份是工具调用的 id，一份是调用名和参数的 SHA-256。参数先按键名排序再序列化，所以语言服务改变参数里键的顺序也不影响查找。
- **历史再发回 magpie 时**：占位值换回真实签名；找不到的直接去掉，不把占位值发给 magpie。不是占位值的签名不动。
- **占位值的两种写法**：语言服务把签名当字节保存，发回来时用标准 base64 重新编码，占位值于是变成 `skip/thought/signature/validator`（2026-11-29 用 agy 抓到的）。所以 base64url 和标准 base64 两种写法、带不带 `=` 填充，都认作占位值（`isStandIn`），存签名和换回签名时都按它判断。0.1.9 及更早只认原样的写法：真实签名换不回去，重新编码后的占位值被原样发给了 magpie。
- **容量**：最多 5000 条，超过 30 天的删掉。
- 目前实测的 magpie 模型（DeepSeek、GPT）都不在工具调用上返回签名，这时只是加上占位值，发回 magpie 前再去掉。

## Orchestrator

### 候选名单

Orchestrator 设置页和模型选择器里的 Orchestrator 子菜单，用同一个过滤条件：

```js
new Set(roles.orchestrators /* 或 executors */).has(modelId.replace(/-(low|medium|high|xhigh|max)$/, ""))
```

`roles` 来自实验开关 `orchestrator-model-roles`。这是 Google 在 `listExperiments` 里下发的一段 JSON：

```json
{"orchestrators": ["gemini-4-neon", "gemini-4-carbon", "gemini-4-argon", "claude-opus-5-5"],
 "executors": ["gemini-4-hydrogen", "claude-sonnet-5-5"]}
```

端点把 magpie 的组 id 和全部条目 id 追加到两份名单末尾（`orchestrator: "executors"` 时只加到执行名单）。条目 id 必须全部加入，因为 `-ultra`、`-none` 这类后缀不会被上面的正则去掉。Google 原有的条目排在前面，所以默认选中的仍是 Google 的模型。

### 保持开关刷新走 Cloud Code

同一个响应里还有 `use-aicode-mendel: true`。语言服务读到后，日志里会出现：

```
UseAICodeMendel routing switch changed: false -> true
```

此后它改从 `aicode.googleapis.com` 刷新开关，那条路不受 `CLOUD_CODE_URL` 影响。下一次刷新时，名单就被换回 Google 的原样。

端点因此把这个开关改为 false。语言服务大约每分钟通过 Cloud Code 刷新一次开关，每次都会被端点改写。

### 编排与执行的交接

Antigravity 的 Orchestrator 不会另起并行的子代理，而是在同一个会话里分阶段进行：

1. 编排模型在计划模式里调研、出计划。
2. 编排模型调用 `exit_plan_mode`。
3. 执行模型在同一个会话里按计划动手，所以执行回合的输入是整段会话的上下文。
4. 执行完毕，交回编排模型检查。

## 生命周期

- **看护进程**：随 magpie 的插件宿主启动。之后每 30 秒，以及 `agy-native.json` 变化时，检查一次：
  - 这一行开着：确保端点版本、选项都和当前一致，并写入 shell 配置块（Windows 上是设置环境变量）；
  - 这一行关着：删掉 shell 配置块（Windows 上是删掉环境变量）。
- **端点**：作为独立进程（`detached`，Windows 上不开控制台窗口）运行，插件宿主重启不会带走它。同一端口只允许一个实例：后启动的实例发现端口被本插件占着、而占用者没在交接，就直接退出。
  - Windows 上光靠 `detached` 不够：magpie 把插件宿主和它启动的所有进程放进一个 job，设了 `KILL_ON_JOB_CLOSE`，也不许进程脱离。magpie 退出、或者重启插件宿主（装、更新、开关插件，换 Bun）时，job 一关，端点就被直接结束，来不及删掉环境变量。所以 0.1.12 起，Windows 上的看护进程用 WMI（`Win32_Process.Create`）启动端点（`lib/winstart.mjs`）：这样启动的进程是 WMI 服务的子进程，不在调用方的任何 job 里，仍以同一用户、在同一会话里运行。窗口隐藏，并把看护进程的整个环境传过去（不传的话 WMI 会给它用户的默认环境）。WMI 启动失败时退回原来的方式，日志里会有一条警告：端点照常工作，只是又会随 magpie 一起结束。
  - 在 Windows 11 真机上验证过：WMI 启动的进程不在 magpie 的 job 里，job 关闭后它还在。
- **升级（交接）**：看护进程发现端点版本比自己旧，或选项变了，就让它把端口交给新端点。整个过程不打断请求：
  1. 看护进程向旧端点发 `POST /__agy-native/handover`（需要 `control.token`），再启动新端点。
  2. 新端点发现端口被一个正在交接的端点占着，就建 `successor.lock`，写上自己的 pid 和版本，每秒刷新一次修改时间；然后每 50 毫秒试一次端口。同一时间只有一个新端点在等，多出来的会退出。
  3. 旧端点照常服务。手上没有 Antigravity 的请求（不算插件自己的健康检查等管理请求）、而且锁是新鲜的（5 秒内刷新过，进程还在）的那一刻，它关闭监听并退出。
  4. 新端点随即拿到端口。测试里，从旧端点退出到新端点接手只隔了 17 毫秒。
  - 新端点没起来（比如新代码一启动就出错）时，旧端点会一直服务下去，Antigravity 不会因此连不上 Google。
  - 如果 30 分钟里始终有请求在进行，旧端点到时照样让位，免得一条不结束的连接永远挡住升级。
  - 版本比自己新的端点不动，避免还没重启的旧宿主把它降级。
  - 0.1.8 之前的端点不会交接。看护进程对它们仍用 `/__agy-native/exit` 让它立即退出，再启动新的。
- **退出**：这一行关掉后，端点空闲满 10 分钟会自行退出。之前已经启动的语言服务还在用它时，它会继续服务。
- **magpie 不在时**（0.1.12 起）：端点不随 magpie 退出。语言服务启动时就定下了 `CLOUD_CODE_URL`，端点一走，已经开着的 Antigravity 就连不上 Google，所以端点留下来继续转发它的 Google 请求；magpie 回来后，magpie 的模型也恢复可用。但 magpie 一直不回来，端点也不能永远挂着：
  - 看护进程每次检查端点时，健康检查带上 `x-agy-native-supervisor` 头，端点记下时间。端点自己的配置块里的 curl 不带这个头，不算数。
  - 端点每分钟看一次：超过 2 分钟没收到看护进程的检查（magpie 已退出，或插件宿主没在运行），并且 30 分钟没有任何新请求、手上也没有进行中的请求（Antigravity 开着时，语言服务每隔几分钟就会请求一次，所以这说明 Antigravity 也关了），端点就删掉指向自己端口的配置块（Windows 上是环境变量），然后退出。之后启动的 Antigravity 直连 Google。
  - magpie 再启动时，看护进程照常拉起端点、写回配置块或环境变量，然后重启 Antigravity 即可。
  - 睡眠的时间不算（0.1.14 起）：电脑睡眠时所有进程都停了，看护进程的检查也停了，钟却照走，所以醒来后的第一次检查会看到 magpie 「消失」了整段睡眠时间，端点就会在 magpie 还在时退出。Windows 真机上见过：醒来后先记下 "magpie gone for 218 min" 并退出，几秒后又删掉环境变量，而此时看护进程已经拉起了新端点。现在一次检查比预定晚了 30 秒以上，就当作刚醒来，「magpie 不在」和「空闲」都从醒来那一刻重新计时。
  - `AGY_NATIVE_GONE_MS`、`AGY_NATIVE_RETIRE_MS` 可以改这两个时长，`AGY_NATIVE_SLEEP_MS` 改「晚多久算睡眠」，供测试用。
- **端点自己删配置块**（0.1.11 起）：端点每分钟看一次这一行。连续两次看到它关着，或者因此退出时，就把指向自己端口的配置块从各个 shell 配置文件里删掉，Windows 上还会删掉指向自己端口的环境变量。平时看护进程在这一行关掉时就删了，这里是兜底：`magpie plugin remove` 先关掉这一行、再删插件，如果插件宿主在看护进程动手前重启，就只剩端点能删。端点只删指向自己端口的块，所以另一个端口上的测试端点不会动真实的配置。
- **热加载**：magpie 会热加载本地文件夹插件。只改代码时，宿主会重新加载看护进程，但端点不会重启；版本号变了才会换端点。所以修改端点代码后，要提升 `package.json` 里的版本号。

## 文件

| 路径 | 内容 |
| --- | --- |
| `~/.config/magpie/agy-native.json` | magpie 写入：`enabled`、`gatewayUrl`、`gatewayKey`、`models` |
| `~/.config/magpie/agy-native/options.json` | 看护进程写入的选项，端点启动时读取 |
| `~/.config/magpie/agy-native/daemon.log` | 端点日志，本地时间，超过 2 MB 后轮转 |
| `~/.config/magpie/agy-native/placeholders.json` | 条目 id 与占位枚举编号的绑定，以及每个条目最近出现的日期 |
| `~/.config/magpie/agy-native/signature-vault.json` | 推理签名 |
| `~/.config/magpie/agy-native/control.token` | 管理接口令牌 |
| `~/.config/magpie/agy-native/successor.lock` | 交接期间才有：等着接手的新端点的 pid 和版本 |
| `~/.config/magpie/agy-native/backups/` | shell 配置文件首次修改前的备份（`*.before-agy-native`），以及插件新建的配置文件的标记（`*.made-by-agy-native`） |

Windows 上 `~` 是 `%USERPROFILE%`，和 magpie 自己的配置目录一致。

## 开发

```sh
npm run build:native                            # 固定 Go 1.27.4，重建六平台二进制；CI 也先跑它
npm test                                         # node --test
~/.cache/magpie/bun/1.4.5/magpie-bun test ./test/  # 用 magpie 自带的 Bun 跑同一套测试（写 test/ 会连子项目的测试一起跑）
AGY_NATIVE_ECHO=1 node daemon.mjs                # 手动运行端点，日志同时输出到终端
```

- `AGY_NATIVE_STATE`、`AGY_NATIVE_DATA`、`AGY_NATIVE_PORT` 可以把端点的文件和端口改到别处；`AGY_NATIVE_CHECK_MS` 缩短端点检查这一行开关的间隔（默认 1 分钟），`AGY_NATIVE_GONE_MS`、`AGY_NATIVE_RETIRE_MS` 缩短 magpie 不在时端点退出前等的时间（默认 2 分钟和 30 分钟），`AGY_NATIVE_SLEEP_MS` 是检查晚到多久算电脑睡过（默认 30 秒），供测试用。手动运行的端点没有看护进程检查它，空闲 30 分钟后也会退出。
- 测试里用本地起的假 Google 和假 magpie 跑完整链路，不连外网。
- GitHub Actions（`.github/workflows/platforms.yml`）在 ubuntu、windows、macos 上，用 node 和 magpie 用的 Bun 1.4.5 各跑一遍同一套测试（Ubuntu 上装 zsh 和 fish，让每种代码段都真正跑一遍），并检查交接依赖的两件事：端口被占时第二个进程拿到 `EADDRINUSE`、端点在启动它的进程退出后还活着（`test/platform/`）；Windows 上再跑 `windows-env.ps1`。这些检查不涉及 Antigravity 和 magpie 本身。Windows 11 真机上验收了整条链路（Antigravity App 2.37.0、magpie 0.1.5356）：语言服务拿到 `CLOUD_CODE_URL`，目录里加上了 magpie 的条目，Google 和 magpie 的回合都有回复。Linux 上只在服务器（容器里的 magpie）上配合 magpie 跑过插件这一侧，配合 Antigravity 的生成还没验收。
- 对着真实的语言服务验收时，在另一个端口起一个测试端点，再用 `CLOUD_CODE_URL=http://127.0.0.1:<端口> agy models` 看目录。agy 现在把登录信息存在钥匙串里，而钥匙串的查找路径跟着 `HOME` 走，所以不能换一个临时 `HOME` 来隔离 agy。
- 生成请求可以不经过语言服务，直接向测试端点 POST `v1internal:streamGenerateContent?alt=sse`：magpie 的条目不需要 Google 令牌。

## 来源

灵感来自 [AGY Lab](https://github.com/Fanch-hui/agy-lab)，代码是本项目自己写的。哪些想法来自它、两者的做法有什么不同，见 [NOTICE.md](../NOTICE.md)。
