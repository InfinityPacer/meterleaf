# 本机采集器

[返回首页](../README.md) · [辅助脚本与额外任务](collector-tasks.md)

本地直连的 Claude Code、Codex、OpenCode、Antigravity CLI（`agy`）和 omp 不经过网关，它们的用量只保存在使用它们的电脑上。本机采集器在这台电脑上读取这些工具的本地记录，把用量、账户和额度快照推送到 Meterleaf。Meterleaf 可以部署在 NAS 或另一台主机上，与这台电脑分开。没有 Sub2API 网关时，Meterleaf 也可以只接收采集器的数据。

一台电脑只运行一个采集器，共用一份配置、一个写入密钥、一个后台任务和一条上传路径。每轮同步依次读取 Claude Code、Codex、OpenCode、Antigravity 和 omp，最后统一上传。

## 它读什么、不碰什么

对于 Claude Code，采集器只读取下面四处，不写入任何一处。

- `~/.claude/projects` 下的会话记录，从中读取每次请求的模型、Token 用量与请求耗时，以及会话里 `/login` 成功的时间。
- `~/.claude.json`，从中读取登录账户的 UUID、组织类型、席位档位，以及 Claude Code 缓存的最近一次额度数据，包括 5 小时、7 天和 Fable 独立周额度。
- 当前登录账户的套餐字段。新版 Claude Code 只把订阅类型和速率档位保存在登录凭据里，macOS 上是钥匙串中的「Claude Code-credentials」，其他系统是 Claude 配置目录下的 `.credentials.json`。采集器用系统自带的 `security` 命令或直接读文件取出整条凭据，只保留这两个字段，访问令牌和刷新令牌不解析、不保存、不记录、不上传。
- 如果登记了额外 Claude 账户，还会读取每个目录下的 `.claude.json` 和该目录对应的登录凭据，读取方式与默认账户相同，见[多个 Claude 账户](#多个-claude-账户)。

它不会在 Claude Code 的目录里写入、改名、加锁或改权限，不改设置、hooks 或状态栏，不运行 Claude Code 命令，也不调用任何 Anthropic 接口，读取凭据不会产生网络请求。对 Codex、OpenCode、Antigravity 与 omp 的读取边界见下方各节。上传内容只有计量数字、模型、时间、耗时、账户标识和套餐（Claude Code 另带会话 ID），不包含对话、工具输出、文件路径、工作目录、完整邮箱或令牌。账户标识来自登录信息：Claude Code 用账户 UUID，Antigravity 与 omp 的 Google 账号用邮箱前缀；默认来源名 `claude-code-<主机名>` 含这台电脑的名字。

这些保证只针对采集器本身。你自己登记的[额外任务](collector-tasks.md#额外任务可选)由采集器按时运行，它们读写什么由任务决定。

凭据不会每次运行都读。采集器每次运行只看凭据的修改时间，这一步只取钥匙串条目的属性或文件状态，不读令牌。只有凭据被改写过（登录、刷新令牌或套餐变化时 Claude Code 都会改写）、刚登录或切换了账户、`~/.claude.json` 里的账户资料有变化，或者上一次读到的套餐还在等确认时，才读取凭据内容。凭据没有改写，其中的套餐就不会变，所以其余时候沿用已确认的套餐。读不到凭据时，例如钥匙串拒绝访问，等凭据下次改写再试。

凭据只代表当前登录的账户，而 Claude Code 切换账户时会先换凭据、后改 `~/.claude.json`。所以采集器只采用连续两次运行都对同一账户读到的同一套餐，新登录的账户要过一分钟左右才显示凭据里的套餐，切换途中读到的结果不会记到旧账户上。`scan` 只运行一次，会显示从凭据换算出的套餐并注明同步时确认后采用。读不到凭据时，例如钥匙串拒绝访问，采集器沿用此前为该账户记录的套餐；从没读到过时只能从席位档位识别 Team，其余显示为订阅账户，可以在 Meterleaf 中手动设置套餐，见[使用与报表](reporting.md#账户管理)。

## 统计口径

Claude Code 会把一次请求按内容块拆成多行保存，每行带着同一份用量。采集器按请求 ID 与消息 ID 合并这些行，每次请求只计一次。Claude Code 自带的 `/stats` 把每行都算了一遍，所以显示的 Token 总数约为实际的两倍，与 Meterleaf 不一致是预期现象。

费用由 Meterleaf 按[计价说明](pricing.md)中的价格表估算，1 小时与 5 分钟缓存写入分开计价。它是按公开价格计算的估值，不是 Claude 订阅账单。

## 其他供应商的模型

Claude Code 也可以通过兼容接口使用别家的模型，例如经 OpenCode Go 使用 DeepSeek。这些请求的会话记录和 Claude 订阅写在同一个目录，记录里没有账户，也没有请求发往的地址，采集器只能靠模型名区分。

所以采集器只把 `claude-` 开头的模型按登录时间归到 Claude 账户。其他模型默认归到一个叫「其他模型」的账户，不会算进 Claude 订阅的用量。想让它们显示成独立的供应商账户，在采集器数据目录的 `config.json`（macOS 上是 `~/Library/Application Support/Meterleaf Collector/config.json`）里加一项 `modelAccounts`：

```json
{
  "modelAccounts": [
    {
      "match": "deepseek-*",
      "id": "opencode-go",
      "name": "OpenCode Go",
      "platform": "opencode-go",
      "kind": "subscription",
      "plan": "go"
    }
  ]
}
```

- `match` 是区分大小写的模型名匹配模式，`*` 匹配任意字符，最多 50 条。规则按顺序取第一条命中的，所以也能把某个 `claude-` 模型单独分出去。
- `id` 是账户在这台电脑来源里的标识，只能用字母、数字、`-` 和 `_`。改 `name` 只改显示名；改 `id` 会把历史用量整体移到新账户。当 `id` 命中生效的基础渠道规则（自定义 `channelAccounts` 或内置默认规则，例如 `codex`、`opencode-go`、`commandcode`）时，可简写为 `{"match": "codex/*", "id": "codex"}`，省略的 `name`、`platform`、`kind`、`plan` 自动继承该渠道规则；未命中任何渠道规则时仍须显式提供 `name` 与 `platform`，且省略的 `kind` 默认为 `unknown`、`plan` 默认为 `null`。
- `kind` 可填 `subscription`、`api` 或 `unknown`。`plan` 可选，省略时不显示套餐；`platform` 为 `opencode-go` 时填 `go` 或 `go-plus`，页面显示为 Go 或 Go Plus。

保存后下一次同步生效，不需要重启后台任务。映射有变化时，采集器会把已经推送过的用量按新映射重新归属并补推一次，服务端的报表随之更新。`meterleaf-collector status` 会列出当前的映射，并在存在未映射模型时提示「其他模型待映射」。

想在 Meterleaf 里看到 OpenCode Go 的额度，需要在服务端单独配置 Go 的 Key，见[部署指南](deployment.md#opencode-go-额度可选)。采集器本身不读取 Go 的 Key，也不调用 Go 的接口；采集器唯一会主动访问的供应商接口是 [Command Code 额度](#command-code-额度)。

## Codex 与 OpenCode 来源

采集器默认读取本机 Codex 与 OpenCode 的用量，两者各自维护读取进度；目录或数据库不存在时该来源本轮为空，不报错。`status` 与同步报告按来源列出读取数、入账数和按通道跳过的数量。

- Codex：只读扫描 `$CODEX_HOME`（默认 `~/.codex`）下 `sessions` 与 `archived_sessions` 的会话记录，包括写完已压缩的 `.jsonl.zst` 文件。读会话开头声明的供应商通道、模型和每次请求的 Token 用量，顺便读记录里自带的套餐、5 小时与 7 天额度以及额外的 Credits 余额。不读 `auth.json`，不改配置、不改会话文件、不调用任何接口。历史较多时每轮最多读取约 64 MiB，先读最近修改的会话，其余顺延到后面的轮次。需要停用或修改目录时，在 `config.json` 中配置 `"codex": { "enabled": true, "home": "/绝对路径" }`（路径优先级为 `config.codex.home` > `$CODEX_HOME` > `~/.codex`）。
- OpenCode：只读打开本地数据库 `~/.local/share/opencode/opencode.db`（数据库是 WAL 模式，OpenCode 运行中也能读），取已完成的助手消息作为一次请求。消息记录与对话内容存在同一个字段里，解析时会一并读入内存，但只提取模型、通道、完成时间和 Token 用量，不保存也不上传对话内容、会话 ID 和路径。需要停用或修改数据库位置时，在 `config.json` 中配置 `"opencode": { "enabled": true, "database": "/绝对路径/opencode.db" }`。

这些来源（含 Antigravity 与 omp）只上传发生时间不早于 `2026-09-20` 的记录，更早的历史在读取时丢弃；这个起点按当前接入的费率与账户推断能力设定，不影响 Claude Code。

### 按通道归账

这些来源的日志自带供应商通道，账户在读取时就确定，不进入 Claude Code 的登录时间线，也不会被重新归属逻辑改写。通道与账户的对应关系按「来源加通道」决定，默认规则是：

| 来源                 | 通道          | 账户                                                  |
| -------------------- | ------------- | ----------------------------------------------------- |
| Codex                | `openai`      | `codex`（平台 openai，订阅）                          |
| Codex                | `go`          | `opencode-go`（平台 opencode-go，Go）                 |
| OpenCode             | `opencode-go` | `opencode-go`（平台 opencode-go，Go）                 |
| omp                  | `opencode-go` | `opencode-go`（平台 opencode-go，Go）                 |
| omp、OpenCode、Codex | `commandcode` | `commandcode`（平台 commandcode，套餐由额度接口读取） |

Codex 的 `bo` 等其他通道属于网关后面的账户，读取时跳过并计数，既不入账也不用来更新额度。OpenCode 里免费通道（例如 `opencode`）同样跳过。若升级前已在 `modelAccounts` 中把 `id: "commandcode"` 指向其他平台且未配置 `channelAccounts`，内置的 `commandcode` 默认渠道会跳过以免跨平台混账，如需接入 Command Code 请在 `channelAccounts` 指定独立账户 id。omp 的 `google-ai-ultra` 通道默认按登录账号归入各自独立的 Google Ultra 账户（不与 Antigravity 混账），见 [omp 来源](#omp-来源)。

想自己指定对应关系，在采集器配置文件里加 `channelAccounts`（最多 50 条）。每条规则形如：

```json
{
  "channelAccounts": [
    {
      "source": "codex",
      "channel": "openai",
      "id": "work-codex",
      "name": "Codex 工作",
      "platform": "openai",
      "kind": "subscription",
      "plan": null
    }
  ]
}
```

- `source` 是 `codex`、`opencode` 或 `omp`，`channel` 是 Codex 会话的 `model_provider`、OpenCode 消息的 `providerID`，或 omp 助手消息的 `provider`。配置了 `omp` + `google-ai-ultra` 规则时可覆盖内置归属。
- 账户字段与 `modelAccounts` 相同：`id` 是账户在本来源内的标识，其余与[其他供应商的模型](#其他供应商的模型)里的 `name`、`platform`、`kind`、`plan` 用法一致。
- 配置了 `channelAccounts` 后内置默认规则完全被替代，不合并。没有匹配规则的通道跳过，按「来源加通道」计数。以后 Codex、OpenCode 或 omp 接了新的供应商，只改这一份配置。
- 同一个账户 `id` 若出现多条定义（包括在 `modelAccounts` 与 `channelAccounts` 之间），`name`、`platform`、`kind`、`plan` 必须一致，不一致时配置无效，采集器启动即报错。

### 统计口径

- Codex 按每次请求计量：缓存读取从输入中扣除，推理量保留为输出的子集；旧记录缺失的缓存写字段保持未知。重复的额度通知不作为新请求。额度与 Credits 余额只取路由到 openai 平台账户的会话；Credits 余额按上游原值单独展示，不参与费用估值。账户套餐取会话中最新的 `plan_type`，没有时保留配置值。
- OpenCode 的 `tokens.input` 已是未缓存输入，直接计入；`output` 计为可见输出加推理，`reasoning` 是输出的子集；缓存读写取 `tokens.cache` 的值。任一字段缺失时该字段为未知，不补零。OpenCode 自带的 `cost` 不采用，费用由 Meterleaf 按[计价说明](pricing.md)估值。
- OpenCode 生成会话标题、压缩上下文等内部请求不写进助手消息，本机数据里这类请求只差几千输入 token；这部分不补，也不按当前模型推算计入 Go 账户。
- OpenCode Go 的额度不需要采集器读：服务端按[部署指南](deployment.md#opencode-go-额度可选)轮询 Go 的用量接口。`go` 通道的 Codex 记录也不上传额度，Go 额度由两处用量共同撑起账户的窗口估算。

## Antigravity 来源

采集器默认读取本机 Antigravity CLI（`agy`）的额度缓存与本地会话数据库，目录不存在时本轮为空，不报错。需要停用、修改目录或开启后台额度刷新时，在采集器 `config.json` 中配置 `agy` 的 `enabled`、`quotaRefresh`、`conversationsDir` 和 `statuslineDir`（默认使用 `$XDG_CACHE_HOME/agy-statusline` 或 `~/.cache/agy-statusline`）。

- 额度缓存来自 `~/.cache/agy-statusline/quota-<label>.tsv`，由交互式状态栏脚本写出，采样时间取文件修改时间。每行用制表符分隔窗口名、已用百分比整数和重置时间的 Unix 秒（上游在剩余不足 1% 时就会拒绝请求，这时记为 100；重置时间为 `0` 且百分比为 `0` 表示未开窗），窗口名为 `gemini_5h`、`gemini_weekly`、`3p_5h` 或 `3p_weekly`，另可带一行 `plan\t<套餐名>\t-`。`<label>` 是 Google 账号邮箱本地部分转小写并把非 `[a-z0-9_-]` 字符替换为 `-` 后的标签。采集器从状态栏缓存、实例的 `antigravity-oauth-token-unified` / `antigravity-oauth-token` 或登录日志识别账号，读到的完整邮箱只在内存里用来生成标签，不保存也不上传；令牌文件里的令牌不使用。同目录下的 `current-account` 保存默认实例的活跃账号标签，额外实例 `<name>` 使用 `current-account-<name>`。
- 每个 Google 账号在 Antigravity 中有两套独立额度池，采集器为每个 `<label>` 建立一个订阅账户 `Antigravity (<label>)`（标识 `agy-<label>`）。`gemini_5h` 与 `gemini_weekly` 上报为 `five-hour` 与 `seven-day` 窗口，`3p_5h` 与 `3p_weekly` 上报为 `five-hour-3p` 与 `seven-day-3p` 窗口，服务端按窗口计算各池的本期花费，Gemini 窗口只计 `gemini-` 开头的模型，另两个窗口只计其他模型。旧版采集器按池分别建立的 `agy-<label>-gemini` 与 `agy-<label>-3p` 两个账户仍随每轮同步上报，并指向新账户，它们名下的历史用量与额度在报表里归入新账户。原来在旧账户上手动设置的套餐不会自动带过来，需要在新账户上再选一次。当某个窗口的重置时间不晚于采样时间或当前时间时，该窗口按已过期处理，旧百分比不会带入新周期。百分比或重置时间为 `-` 时保留未知，不补零。
- **按需额度刷新（默认关闭）**：采集器默认只读本地会话库与已有状态栏额度缓存，不会在后台拉起 `agy usage --json`。无界面运行（例如经 Paseo 调用）时状态栏脚本不会执行，如果希望 `sync` 在产生实际消费后偶尔补刷额度，需在 `config.json` 中显式设置 `"agy": { "quotaRefresh": true }`。开启后，新额度会随同一批用量一起上传，刷新只合并这次读到的窗口，原有的 `plan` 行和没读到的窗口行原样保留：
  - **仅新用量触发、单轮串行最多 1 个账号**：只有某个 `agy` 实例在本轮记录到新的实际用量（或存在尚未识别账号的待归账用量）时才进入待刷新队列，不会因为闲置账号缺少缓存或窗口过重置时间而主动唤醒探测，也不会顺带运行 `agy acp` 套餐探测（套餐优先读取状态栏 `plan` 行、账号池 `routing-state.json`、`agy.defaultPlan` 或网页手动设置）。单轮 `sync` 最多串行探测 1 个实例，同轮有多个账号产生新用量时，其余账号顺延到下一轮 `sync` 错峰刷新。
  - **50 至 75 分钟随机抖动冷却与 CLI 自动避让**：每次尝试刷新（无论成功或失败）都会为该账号写入 50 至 75 分钟（围绕 60 分钟）之间的随机下次允许时间，冷却期内不再重复启动 `agy`；若终端状态栏或账号池同目录 `quota-cache.json` 在最近 50 分钟内刚写过有效缓存，或该实例日志显示当前正运行在交互式 CLI（`log/cli-*.log` 最近 20 分钟活跃且不早于 `log/acp-server-*.log`）而非 ACP，同样直接跳过。调用 `agy usage --json` 时会统一清除 `XDG_*`、`GEMINI_CLI_HOME`、`ANTIGRAVITY_*`、`SSH_*` 等覆盖变量并禁用浏览器弹出与自动更新（额外实例传入 `--app_data_dir antigravity-cli-<name>`、`--gemini_dir` 与 `WSL_INTEROP=1`，缺失非空普通文件 `antigravity-oauth-token-unified` 与 `antigravity-oauth-token` 的目录直接跳过），单次限时 35 秒，超时会连同子进程一起终止。刷新失败不影响本轮已读到的用量和已有额度的上传，原因只在与上次不同时写入日志，`status` 会按默认实例与额外实例分别显示最近一次尝试结果。`scan` 只读本地文件，不会触发刷新。联网的是 `agy` 本身，采集器不直接访问 Google 接口。
- Token 用量来自 `~/.gemini/antigravity-cli/conversations/*.db` 以及同级 `~/.gemini/antigravity-cli-<name>/conversations/*.db`。额外实例仅在默认 `conversationsDir` 下、跳过含 `backup`/`bak` 段名的目录且存在非空普通文件 `antigravity-oauth-token-unified` 或 `antigravity-oauth-token` 时自动发现，每个实例优先从自身的令牌或日志识别所属账号。无论是多实例通过软链接共享同一 `conversations/` 目录，还是单个实例（例如默认 `antigravity-cli`）在历史中切换登录过多个 Google 账号，采集器都会增量缓存各实例日志中的发送记录与登录认证时间线，将跨账号会话与历史切换记录按轮次/认证时间归属到实际调用账号（以单会话顺序写入为前提，两账号同时向同一会话并发写入时无法仅凭日志拆账）。`agy` 运行中会锁住会话库，采集器对无 WAL 的库以只读不可变模式打开，对存在 `.db-wal` 的库先把 `.db` 与 `.db-wal` 复制到系统临时目录再只读打开，不在 `~/.gemini` 下写入、加锁或创建附属文件。
- 需要显式限定采集范围时，可在 `config.json` 的 `agy` 下配置可选字段 `appDataDirs` 或 `poolAccountsFile`（两者均未配置时保持上述默认自动发现行为）：
  - `appDataDirs`：显式指定要采集的实例 `appDataDir` 绝对路径数组（最多 50 项；每个目录名必须为 `antigravity-cli-<名称>` 且仅含字母、数字、`_` 或 `-`，设为 `[]` 表示显式不采集任何实例）。
  - `poolAccountsFile`：指向账号池清单文件（`accounts.json`，支持顶层数组或 `{ "accounts": [...] }`）的绝对路径，动态筛选其中 `enabled === true`、`status === "ready"` 且未标记 `removedAt` 的池内实例目录（支持显式登记且指向默认 `antigravity-cli` 目录的 `kind === "default"` 实例，以及非默认 `antigravity-cli-<名称>` 实例；相对路径按默认目录所在的 `.gemini` 目录解析）。同时只读复用同目录 `quota-cache.json`（额度与账号标签）和 `routing-state.json`（套餐与账号标签，完整邮箱仅在内存中归一化为标签，不保存也不上传）。每次成功完整解析池清单后，采集器会自动上报当前在池与暂停/移出成员，Meterleaf 服务端据此自动归档暂停或移出的池账号（保留历史账单），并在账号重新启用或重新入池时自动解除归档或隐藏；清单缺失、损坏或存在未识别标签时保守跳过，避免误归档，且不影响 `agy-router` 等非池账号。
  - `defaultPlan`：可选（`plus`、`pro`、`ultra-5x` 或 `ultra-20x`）。当上游未报出套餐或只报无倍数的 `Google AI Ultra` 时自动回退到该默认值；在页面里手动设置过的套餐优先级更高，不会被覆盖。
  - 配置任一项后即进入显式/池模式：不再自动扫描未在清单中的默认 `antigravity-cli` 目录（`appDataDirs` 与非 `default` 条目仍排除默认目录及指向默认目录的软链接别名）及其他同级目录，并按真实路径去重；非默认实例须存在非空普通文件 `antigravity-oauth-token-unified` 或 `antigravity-oauth-token`，池内启用的 `default` 实例兼容系统 Keychain 登录；已移出范围实例的跟踪记录、共享日志缓存与额度刷新状态自动清理；清单文件缺失或损坏时视为无可用实例。
  - 显式/池模式下按单个 `.db` 真实路径判定共享关系：凡可被范围外实例访问到的会话库（含共用 `conversations/` 目录、单文件正向或反向 `.db` 软链接，以及指向非范围内会话目录的单文件 `.db` 软链接）均整库跳过，并在同步摘要与 `status` 中显示跳过计数，不做跨范围拆账；如需采集，请将共享方一并纳入范围。仅范围内多个实例共享的库沿用既有日志时间轴归属，同目录下未共享的独立库不受牵连。范围外实例在默认 `.gemini` 与各范围内实例所在父目录下按 `antigravity-cli` / `antigravity-cli-*`（及默认 `conversationsDir`）识别；位于其他未声明路径下的未知实例与范围内实例通过软链共享不在自动识别保证范围内。若合同涵盖的父目录或实例的 `conversations/` 因权限等原因不可读，采集器将保守暂缓范围内会话库入账并在同步报告与 `status` 中提示原因。
- 采集器解码 `gen_metadata` 表中的 `CortexStepGeneratorMetadata` protobuf，提取每次生成的未缓存输入、缓存读取、缓存写入、输出、属于输出子集的思考 Tokens 以及请求耗时，并关联 `steps` 表中的完成时间。由于 proto3 省略值为 0 的标量字段，输入字段存在时省略的缓存读写按 0 计，输入或输出字段本身缺失时保留未知、不补零。模型名与思考档位从上游响应模型、显示名和模型枚举归一化得到，同一账号的 Gemini、Claude 与 GPT-OSS 模型都记在这个账号的账户下。早于 `2026-09-20` 的记录在读取时丢弃，已读取记录按会话、步骤与执行标识幂等去重。

## 排除目录（可选）

需要在保留各来源自动发现的同时跳过某些已停用账号或本地目录时，可在采集器 `config.json` 顶层配置 `excludedDirs`（绝对目录路径数组，最多 50 项）：

```json
{
  "excludedDirs": [
    "/Users/you/.gemini/antigravity-cli-dove",
    "/Users/you/.claude-profiles/old"
  ]
}
```

- 按规范路径及真实路径边界匹配（`/a/b` 会排除 `/a/b` 与 `/a/b/...`，不会误伤 `/a/b2`）。
- 统一作用于全部目录型来源：Claude Code（默认 `~/.claude`、`claudeProfiles` 与 `claude.profilesDir` 子目录）、Antigravity（默认 `~/.gemini/antigravity-cli`、额外实例与显式/池模式）、Codex（`home`）、omp（`sessionsDir`）与 OpenCode（`database` 所在目录）。
- 命中的 Antigravity 实例同时跳过额度缓存上报与 `agy usage --json` 刷新，并清理该实例遗留的刷新状态；额外任务通过环境变量 `METERLEAF_EXCLUDED_DIRS_JSON` 接收同一份列表。

## omp 来源

采集器默认读取本机 omp（oh-my-pi）的会话记录，目录不存在时本轮为空，不报错。需要停用或修改目录时，在采集器 `config.json` 中配置 `omp` 的 `enabled` 和 `sessionsDir`，默认目录是 `~/.omp/agent/sessions`。

- 只读扫描该目录下各工作目录子目录里的 `.jsonl` 会话文件（隐藏的锁文件和终端输出不读），先读最近修改的，每轮最多读取约 64 MiB，其余顺延。每个文件只读新增的部分，没写完的最后一行留到下一轮。
- 每条已完成的助手消息与 `model_usage` 后台副请求（例如标题生成、输入预测）各算一次请求，只提取模型、供应商通道、完成时间、Token 用量、耗时以及会话里设置的思考档位和服务档位（副请求不继承主对话的思考档位）。会话记录按行解析，消息正文会一并读入内存，但正文、会话标题、工作目录和会话 ID 都不上传，早于 `2026-09-20` 的记录读取时丢弃。刚启动即中止、四类 Token 全为 0 的响应不算请求。
- omp 记录里的输入已经扣除缓存，输出已包含推理量，推理量为 0 时记录会省略该字段，采集器保持未知而不补零。omp 自带的 `cost` 不采用，费用由 Meterleaf 按[计价说明](pricing.md)估值。
- 通过 `google-ai-ultra` 官方通道发起的请求（未在 `channelAccounts` 单独覆写时）按登录账号归入各自独立的订阅账户 `Google Ultra (<标签>)`（标识 `omp-google-ultra-<标签>`，套餐 `Google AI Ultra`），不与 Antigravity 的 `agy-<label>` 账户混账。标签与 Antigravity 相同，取登录邮箱的本地部分。采集器只读打开 `~/.omp/agent/agent.db`（与会话目录同级），从登录记录里只取邮箱字段，令牌不取出、不保存、不上传；登录记录被系统密钥库加密或没有邮箱时，标签改用账号标识的 SHA-256 前 8 位，原始账号编号不上传，可在网页上给账户改个别名；多账号轮换时，主对话按请求携带的 `credentialId` 归属，紧随其后的 `model_usage` 副请求沿用同一会话内最近一次主请求的登录编号（单账号环境自动归入该唯一账号，否则归入通用的 `omp-google-ultra`）。
- 通过 `opencode-go` 通道发起的请求归入 `opencode-go` 账户，与 OpenCode 的用量一起撑起 Go 的额度估算。其他通道没有规则时跳过并计数。
- 请求按 omp 自己的消息标识、完成时间、通道、模型和 Token 数去重，不看文件路径和会话 ID。会话被移到别的工作目录、从中间分支出新会话而复制了历史消息，都不会重复计入。
- omp 的渠道规则（内置默认或 `channelAccounts` 中 `omp` 的规则）或内置解析版本变化后，采集器从头重读全部会话，把此前因无规则而跳过的请求补记进来。已入账的请求按上面的去重规则不会重复，原来由自定义规则归账的请求也保持原账户。补记沿用每轮约 64 MiB 的读取上限，跨多轮完成，中途重启会接着读；补记期间规则又变了，会按最新规则重新从头读。

## Command Code 额度

通过 omp、OpenCode 或 Codex 的 `commandcode` 通道使用 Command Code 时，用量默认归入 `commandcode` 账户（见[按通道归账](#按通道归账)），例如 `deepseek/deepseek-v4.1-flash` 这类带路由前缀的模型按官方模型名计价。额度由采集器在 `sync` 时读取，也可以改由服务端读取（见[部署指南](deployment.md#command-code-额度可选)），同一个账户只选一处。

- **默认启用，会联网**：检测到本地凭据后，后台 `sync` 即使没有新的 omp 用量，也会至少间隔 4 分钟以 Bearer 凭据向 `https://api.commandcode.ai` 读取一次只读额度。地址固定，拒绝重定向，15 秒超时。调度延迟或上游故障时两次成功读取可能相隔超过 5 分钟，页面会把额度标为过时。`scan` 与 `status` 从不联网。
- **停用**：在 `config.json` 中设 `"commandcode": { "enabled": false }`，此后不再向 Command Code 发出任何请求，用量照常推送。服务端已读取同一账户额度时应这样设置。
- **凭据从哪里来**：配置了 `"commandcode": { "authFile": "/绝对路径/auth.json" }` 时只读这个文件；否则依次看环境变量 `COMMAND_CODE_API_KEY`、`COMMANDCODE_API_KEY`，再看 `~/.commandcode/auth.json`、`~/.pi/agent/auth.json`、`~/.omp/agent/auth.json`，用第一个有凭据的。后两个是 pi 与 omp 共用的凭据文件，里面也存着其他供应商的令牌，采集器整份读入后只取 Command Code 那一项，其余不使用、不保存。选中的凭据过期或被拒（401/403）时停下等待，不会换用下一个位置的凭据；被拒后 30 分钟内不再尝试。凭据文件只读，不刷新令牌、不改写。
- **额度挂到哪个账户**：在渠道规则与模型映射里找 `commandcode` 平台的账户。只有一个时自动使用；有多个时用 `"commandcode": { "accountId": "<账户 id>" }` 指定。指定的 id 不存在或不是 `commandcode` 平台、或者自定义规则里没有 `commandcode` 平台的账户，都不读取额度，`status` 会说明原因。
- **套餐**：规则里写了 `plan` 时以它为准；`plan` 为 `null`（默认）时采用额度接口读到的套餐并缓存，接口暂时没给套餐时沿用上次读到的值。页面显示为 Free、Pro、Max、Team、Enterprise，其他套餐名把 `_`、`-` 换成空格并首字母大写。
- **上传什么**：5 小时、每周与账单周期的百分比、重置时间、周期长度、套餐，以及组织（没有组织时为登录名）的单向摘要。登录名、组织 ID、凭据与接口原始返回不保存、不上传、不写日志；接口返回的套餐名与凭据、登录名或组织 ID 相同、以它们作为用 `-`、`_`、`.` 等分隔出的一段（例如登录名 `li` 时的 `plan-li`），或包含 3 个字符以上的登录名/组织 ID 时视为不可信，不采用。重置时间与周期边界须是真实的日历时间且不晚于公元 2243 年，否则按未知处理；不合上传协议的额度条目不入队。
- **组织变化**：凭据换成了另一个组织时，采集器拒绝把新组织的额度与套餐写进原账户，`status` 显示原因；确需切换时改用新的账户 id。离线期间账户规则被改成其他平台或其他组织时，积压的旧额度在推送前丢弃，普通用量照常推送；只要当前配置（渠道规则或模型映射）已把这个账户 id 改成其他平台，即使还没有新用量刷新账户资料，旧额度也会丢弃。只设 `"enabled": false` 停用读取时，已积压的额度照常推送。
- **本地状态写入失败**：读取后写入本机状态库出错时，`status` 显示「本地状态写入失败」，不沿用上一次的成功状态；本轮用量推送不受影响。
- 账单周期的展示与预估规则见[部署指南](deployment.md#command-code-额度可选)。

## 多个 Claude 账户

一台 Mac 上可以用多个 Claude 订阅账户。默认账户使用 `~/.claude`，其他账户分别设 `CLAUDE_CONFIG_DIR` 登录，例如 `~/.claude-profiles/work`。如果把这些目录的 `projects` 软链接到 `~/.claude/projects`，会话记录集中在一处，方便跨账户恢复，但 JSONL 的每一行都没有账户字段。采集器只能按登录时间线归属，而时间线只代表默认目录当前登录的账户，额外账户的用量会被记到默认账户。

Claude Code 的 OpenTelemetry 日志能补上这个信息，同时还能提供单次请求的官方耗时指标。开启导出后，正常完成的 API 请求会发出一条 `claude_code.api_request` 日志，带 `user.account_uuid`、`organization.id`、`session.id`、`request_id`，以及 `duration_ms`（总耗时）和 `ttft_ms`（首字延迟）。`request_id` 与会话记录里的 `requestId` 相同，服务端据此把那次请求归到正确的账户并补齐耗时字段。出错的请求发出 `claude_code.api_error`，同样带请求 ID 和账户，服务端只用它确定账户，不计耗时。带有请求 ID 且尚未归属的刚产生 Claude Code 记录（30 秒内且同轮未收到对应 OTEL）会在推送阶段短暂暂扣一轮，等 OTEL 到达后再一起送出，避免页面短暂闪现「未归属」；超过 30 秒或无请求 ID 的记录照常推送，不会丢账。

在回复生成途中按 Esc 打断时，会话记录里已经写下这次回复的用量（上游照常计费，Meterleaf 也照常记账），但两种 OTEL 日志都不会发出。只要采集器无法确认账户而把这条用量报为未归属，且该行带有有效会话 ID，服务端就会在同一会话内按发生时间向前、向后各找最近一条带账户的 OTEL 请求：两条属于同一账户，且各自与这条用量相隔不超过 30 分钟，就把它归到该账户。前后账户不同（例如中途用另一账户 `--resume` 了同一会话）、只有一侧、间隔更长，或最近时刻同时有两个账户的请求时，保持未归属。

这个推断要求共用 `projects` 的每个账户都开启 OTEL 导出。某个账户没开时，它的请求不会出现在 OTEL 里，夹在另一账户两次请求之间的用量可能被归给那个账户。

Token 用量仍由采集器读取会话记录，因为 OTEL 没有 1 小时与 5 分钟缓存写入的拆分、推理 Tokens 和 web search 次数等计价需要的字段。OTEL 用来确定请求账户并补充耗时。归属优先级从高到低是采集器的模型映射、OTEL 给出的请求账户、同会话前后推断、登录时间线。模型映射是用户明确指定的，服务端不会覆盖；即使请求由模型映射归属，OTEL 携带的 `duration_ms` 与 `ttft_ms` 仍会合并写入。

服务端只保留最近 30 天的请求归属记录。已经被 OTEL 确定或按同会话推断的账户会写进用量事实本身，所以采集器之后重发旧用量（元数据升级、模型映射变化或文件重读）不会把账户改回登录时间线或未归属；推断出账户的请求之后若收到精确的 OTEL，以 OTEL 为准。

### 登记额外账户

先为每个额外账户登记配置目录，可以同时指定该账户的状态栏额度缓存。

```sh
meterleaf-collector claude-profiles \
  "$HOME/.claude-profiles/work" \
  "$HOME/.claude-profiles/personal=$HOME/.cache/claude-statusline/personal.tsv"
```

每个参数是 `CLAUDE_CONFIG_DIR` 的绝对路径，可用 `=` 接该账户的状态栏额度缓存。最多 20 个，目录不能是默认 Claude 目录。保存后下一轮同步生效，`meterleaf-collector status` 会列出已登记的目录与最近一次结果，执行 `meterleaf-collector claude-profiles off` 清除。

采集器从每个目录的 `.claude.json` 读取账户与额度，从该目录对应的登录凭据读取订阅类型，再把账户资料推送到 Meterleaf。额外账户不进入默认账户的登录时间线，因此不会改变已有会话的归属；目录读不到或未登录时只跳过该项，不影响默认账户和其他目录。状态栏额度缓存按读取前后两次看到的同一账户归属，前后不一致时跳过并在 `status` 中说明。

额外账户的 `projects` 通常是指回 `~/.claude/projects` 的软链接，采集器仍然只扫描默认目录。会话被拆到独立的 `projects` 目录时，这部分会话目前不会被采集。

如果所有 Claude 订阅账户都统一放在同一个目录下（例如 `~/.claude-config/<账号目录>`），而不再使用默认 `~/.claude` 账户，可以在采集器 `config.json` 中配置 `claude.profilesDir` 与可选的 `claude.statuslineCacheDir`：

```json
{
  "claude": {
    "profilesDir": "/Users/you/.claude-config",
    "statuslineCacheDir": "/Users/you/.cache/claude-statusline"
  }
}
```

配置后，采集器只动态扫描 `profilesDir` 下非软链接且含普通文件 `.claude.json` 的直接子目录（忽略隐藏项与含 `bak` / `backup` 的备份目录），按子目录名自动匹配 `<statuslineCacheDir>/<目录名>.tsv` 状态栏缓存，并扫描这些目录各自的 `projects`（软链接到同一目录时按真实路径去重）。默认 `~/.claude` / `~/.claude.json` 及目录外的其他账户不再采集，目录成功完整枚举后会自动清理已移出目录的遗留状态，并向服务端同步当前受管账户集合（移出的目录自动归档、重新放回的目录自动恢复显示，不删除历史账单）；目录暂时不可读时保留既有状态避免误删或误归档。

### 开启 OTEL 导出

推荐让 Claude Code 把日志发给这台电脑上的采集器中转。`install-launchd` 会同时启动一个只监听 `127.0.0.1:4319` 的常驻进程，它把日志写进采集器的本机待发送队列，每分钟的同步再把这些记录和用量一起推送到 Meterleaf。服务端或网络暂时不可用时记录留在本机，恢复后自动补发。队列最多保留最近 5 万条，长期连不上时更早的记录会被丢弃，这些请求退回按登录时间线归属，日志里会有提示。

在 `~/.claude/settings.json` 中加上下面的设置。不需要 `otelHeadersHelper`，中转只接受本机回环地址上的请求，也不再单独传递写入密钥。

```json
{
  "env": {
    "CLAUDE_CODE_ENABLE_TELEMETRY": "1",
    "OTEL_LOGS_EXPORTER": "otlp",
    "OTEL_METRICS_EXPORTER": "none",
    "OTEL_EXPORTER_OTLP_LOGS_PROTOCOL": "http/json",
    "OTEL_EXPORTER_OTLP_LOGS_ENDPOINT": "http://127.0.0.1:4319/v1/logs"
  }
}
```

修改设置后重新打开 Claude Code 会话才会生效。`meterleaf-collector status` 的待发送一行会列出 `OTEL` 数量，可以确认记录已经进入队列。后台任务未安装时，也可以手动运行 `meterleaf-collector otel-relay` 启动同一个入口。

端口与其他 OTLP 工具冲突时，可在原生设置窗口的「OTEL 中继」页直接改端口并点「保存并重启中继」，或在采集器 `config.json` 里加入 `"otelRelay": { "port": 4320 }`（端口范围 1024 到 65535）后执行 `meterleaf-collector otel-relay restart` 定向重启中继，不打断同步任务；同时把 `settings.json` 或 `config.toml` 里的地址改成同一个端口。

希望 Claude Code 直接连服务端时，旧配置仍然可用。把地址换成这台电脑访问 Meterleaf 的地址，并保留 `otelHeadersHelper`。

```json
{
  "env": {
    "CLAUDE_CODE_ENABLE_TELEMETRY": "1",
    "OTEL_LOGS_EXPORTER": "otlp",
    "OTEL_METRICS_EXPORTER": "none",
    "OTEL_EXPORTER_OTLP_LOGS_PROTOCOL": "http/json",
    "OTEL_EXPORTER_OTLP_LOGS_ENDPOINT": "https://meterleaf.example.com/api/otel/v1/logs"
  },
  "otelHeadersHelper": "/Applications/Meterleaf.app/Contents/MacOS/meterleaf-collector otel-headers"
}
```

`meterleaf-collector otel-headers` 从采集器配置读取写入密钥，向标准输出打印一行 `{"Authorization":"Bearer ..."}`，不输出其他内容。没有初始化时命令报错并以非 0 退出，Claude Code 的日志导出会失败，但用量仍由采集器正常推送，不受影响。直连方式要求服务端先升级到支持该入口的版本，见[部署指南](deployment.md#让采集器访问服务)。

这些日志只发到你自己的 Meterleaf，不发给 Anthropic。Claude Code 默认不导出提示词与回复；采集器的本机中转与 Meterleaf 服务端都只保留请求 ID、账户 UUID、组织 UUID、会话 ID、模型、请求时间以及总耗时与首字延迟，其余属性即使到达也不落库，也不写进日志。

Codex 也可以复用同一个本机中转补充单次请求的首字延迟与总耗时。在 `~/.codex/config.toml` 中启用官方 OTLP 日志导出（不导出提示词）：

```toml
[otel]
log_user_prompt = false

[otel.exporter.otlp-http]
endpoint = "http://127.0.0.1:4319/v1/logs"
protocol = "json"
```

保存后新启动的 Codex 会话会向本机中转发送官方 `codex.websocket_request` / `codex.api_request` 与 `codex.sse_event` 日志。采集器只提取会话 ID、时间戳、Token 计数、首字延迟与耗时，并在本机与对应会话记录合并后再上传，不保存或转发提示词与正文；若修改了 `otelRelay.port`，把上面的端口改成同一个值即可。

服务端比采集器先升级时，旧采集器推送的用量还没有 `attribution` 字段。如果配置过 `modelAccounts`，这段时间里 OTEL 会暂时覆盖模型映射的归属；采集器升级后会重发全部已推送用量，归属随之恢复。所以用过模型映射时，请在升级服务端后尽快升级采集器。

## 安装与菜单栏应用

`Meterleaf.app` 同时包含原生 macOS 26（Tahoe）菜单栏实时面板、采集器设置窗口，以及包内命令行采集器与后台任务注册助手。目前不提供预编译下载，需要在这台 Mac 上从仓库构建。构建需要 macOS 26、Bun 1.4.4 或更新版本，以及 Xcode / Xcode 命令行工具。

```sh
bun install --frozen-lockfile
bun run build:app
```

构建产物是 `dist/Meterleaf.app`，把它移到「应用程序」文件夹，不要在 `dist` 里留一份。系统按应用标识找后台任务要运行的程序，同一标识有两份应用时，后台任务可能改跑 `dist` 里那份。开发验证用的 `bun run build:collector` 生成标识不同的 `Meterleaf Dev.app`（状态栏与设置侧栏带 `DEV` 标记且禁用后台注册），不会接管正式版后台任务。以下命令中的 `meterleaf-collector` 指应用内的可执行文件。

```sh
alias meterleaf-collector="/Applications/Meterleaf.app/Contents/MacOS/meterleaf-collector"
```

双击打开「应用程序」中的 `Meterleaf.app` 后，应用会常驻顶部菜单栏（不占程序坞图标）。

- **菜单栏与弹出面板**：展示上海自然日「今天」的 API 折算估值（USD）、Tokens 与请求汇总、各活跃账户额度窗口与 Codex 额外 Credits 余额，支持在设置里切换纯图标、最高窗口比例、今日估值与双微条四种菜单栏形态，点击账户卡片可原地展开次级窗口，点击刷新会通过本机 `meterleaf-collector sync --json` 触发同步并更新摘要。
- **采集器设置窗口**：提供「通用与连接」「采集来源」「OTEL 中继」「规则与任务」「状态与日志」五个原生页面，覆盖服务端地址与连通测试、SMAppService 后台任务与登录自启、各来源路径与开关、OTEL 端口定向重启与配置片段复制、归账规则与额外任务的只读查看和一键运行，以及本机队列状态与日志查看。界面进程不读取明文写入密钥，也不直接打开 `state.sqlite`，退出菜单栏界面不影响后台定时同步与 OTEL 中继继续运行。

## 首次接入

1. 生成写入密钥。`--server` 填这台电脑访问 Meterleaf 的地址，可选 `--source-id <来源标识>` 自定义来源名（默认 `claude-code-<主机名>`）。

   ```sh
   meterleaf-collector init --server https://meterleaf.example.com
   ```

   命令会打印一行 `METERLEAF_INGEST_KEYS=来源标识:摘要`。把它加到 Meterleaf 服务端的 `.env`，多台电脑用英文逗号连接，再执行一次 `docker compose up -d` 让配置生效，细节见[部署指南](deployment.md#写入密钥)。完整密钥只保存在本机配置文件中，不需要也不应转交。

   服务端在 NAS 等其他主机时，这台电脑需要能访问它，局域网访问与公网推送的设置见[部署指南](deployment.md#让采集器访问服务)。

2. 声明历史归属。会话记录里没有账户信息，采集器靠每次运行时观察到的登录账户来归属用量。首次运行前的历史无法自动判断，如果这台电脑一直只登录过当前账户，在首次同步前执行下面的命令。

   ```sh
   meterleaf-collector bind-history
   ```

   不执行时，这部分历史会记在「未归属」账户下，之后执行也会重新归属并在下次同步时更新。

3. 先在本地核对，再推送一次。

   ```sh
   meterleaf-collector scan       # 支持 --json 输出结构化结果
   meterleaf-collector sync
   ```

   `scan` 只在本地汇总，不联网，可用来与其他统计工具对照。`sync` 成功后，Meterleaf 总览的账户区会出现对应账户，套餐显示在徽标中。可以在账户菜单里改成更容易辨认的名称，见[使用与报表](reporting.md#账户管理)。

4. 安装后台任务。

   ```sh
   meterleaf-collector install-launchd
   ```

   系统每分钟以低优先级运行一次同步，同时常驻运行接收 Claude Code OTEL 日志的本机中转。「系统设置 → 通用 → 登录项与扩展」中会显示带图标的 Meterleaf.app。如果命令提示等待批准，在那里打开 Meterleaf 的开关即可。那里会标注「来自身份不明的开发者」，因为构建使用的是本机临时签名，不影响运行。

   Claude Code 会删除较早的会话记录，后台任务需要保持运行，才能在删除前把用量记入账本。后台任务的输出写在数据目录的 `logs` 下，同步和 OTEL 中转共用这些文件。每个文件超过 1 MB 时改名为 `.1` 并重新开始，只保留这一份旧文件，日志总共不超过约 4 MB。

   后台任务随 Meterleaf.app 注册，应用需要留在原位置。如果设置了 `METERLEAF_COLLECTOR_HOME`、`CLAUDE_CONFIG_DIR`、`METERLEAF_CLAUDE_JSON` 或 `--claude-json`，这些路径只能通过环境变量传给后台任务，命令会改为在 `~/Library/LaunchAgents` 安装普通的后台任务，登录项中显示为可执行文件名。

## 升级

先升级 Meterleaf 服务端，再升级采集器。新版采集器可能推送旧服务端不认识的额度类型（例如 Fable 周额度、Command Code 的账单周期），旧服务端会拒收整批数据；数据留在采集器的待发送队列里，服务端升级后自动补推，不会丢失。需要把服务端回退到不认识账单周期的版本时，先按[部署指南](deployment.md#升级与备份恢复)的四步关闭采集并排空队列。

重新构建后，用新的 `dist/Meterleaf.app` 替换「应用程序」中的旧版本，然后打开一次。应用启动时会核对后台任务：注册助手与上次登记时不同，或系统无法启动已登记的任务时，自动重新登记同步和 OTEL 中继，并确认它们真的启动，通常一分钟内完成，期间中继会中断。没有安装过或已在「登录项与扩展」里关闭的任务保持原样；只有放在「应用程序」文件夹里的应用才会这样做。

不使用菜单栏界面时，替换后手动执行一次 `meterleaf-collector install-launchd`，效果相同。执行它的终端不要带 `CLAUDE_CONFIG_DIR` 或 `METERLEAF_COLLECTOR_HOME`，例如额外 Claude 账户的会话里就带着前者。这两个变量会让命令按自定义路径改装旧式 LaunchAgent，与应用自带的后台同步重复运行，每分钟同步两次并互相抢锁。不确定时用 `env -u CLAUDE_CONFIG_DIR meterleaf-collector install-launchd`，执行后 `status` 应显示同步和 OTEL 中继都由 Meterleaf.app 启用。读取进度、账户归属和写入密钥都在数据目录中，替换应用不会丢失。

如果 `status` 显示后台任务已启用，但「最近成功」的时间几分钟都不更新，说明登记可能已失效，常见于更新 Xcode 后重新构建并替换应用、却没有打开过新应用。自动重新登记失败、需要批准，或后台同步停止超过 15 分钟时，菜单栏面板底部会提示，点击后可在「状态与日志」中重新登记，也可以再执行一次 `meterleaf-collector install-launchd`。仍不恢复时，把问题和 `launchctl print gui/$(id -u)/io.meterleaf.collector.background` 的输出反馈给维护者。

## 状态栏额度缓存（可选）

`~/.claude.json` 里的额度缓存只在打开用量面板时刷新，平时很快过期。更新的额度只在 Claude Code 运行时出现：在终端里交给状态栏命令，在无界面模式下写进输出流。采集器不运行 Claude Code，也不调用 Claude 的额度接口，所以它只约定一个额度文件，由你按自己使用 Claude Code 的方式写出这个文件。终端用户使用下方的状态栏脚本；通过 Paseo 无界面使用 Claude Code 的包装脚本，以及额外定时任务（Paseo resume 可见性与额度开窗预热）见[采集器辅助脚本](collector-tasks.md)。

Claude Code 每一轮都会把最新的 5 小时与 7 天额度传给状态栏命令。如果你的状态栏脚本把它写成文件，采集器可以读取这个文件，额度会比 `~/.claude.json` 里的缓存新得多。

没有现成状态栏脚本时，可使用仓库中的 `scripts/claude-statusline.sh`（需要 Bash 与 `jq`）。在 Claude Code 的 `~/.claude/settings.json` 中添加下面一项，将路径改为脚本的实际绝对路径；如果已配置状态栏，请把额度缓存逻辑整合进现有脚本，不要覆盖原命令：

```json
{
  "statusLine": {
    "type": "command",
    "command": "bash /absolute/path/to/meterleaf/scripts/claude-statusline.sh"
  }
}
```

脚本在终端显示简短的 5h / 7d 百分比，只把额度和真实重置时间保存到采集器自己的目录，不存储完整状态栏内容，不读凭据、不发网络请求。macOS 上启用默认缓存路径：

```sh
meterleaf-collector statusline-cache "$HOME/Library/Application Support/Meterleaf Collector/statusline-quota.tsv"
```

Claude Code 下一轮提供额度后，等待每分钟同步，Meterleaf 的账户卡片就会显示重置时间（跨天时附日期）。没有提供额度时保留未知，不从首次请求时间推算。非 macOS 或自定义采集器目录时，给状态栏命令设置 `METERLEAF_STATUSLINE_CACHE`，并让采集器读取同一个路径。

文件每行一个窗口，三列用制表符分隔，依次是窗口名 `five_hour` 或 `seven_day`、已用百分比、重置时间的 Unix 秒。例如 `five_hour	18	1790277600`。启用时提供绝对路径：

```sh
meterleaf-collector statusline-cache ~/.cache/claude-statusline/rate-limits.tsv
```

采集器同样只读这个文件。文件里没有账户和采样时间，采集器把文件修改时间当作采样时间，并按那一刻观察到的登录账户归属；切换账户前后无法判断时跳过这次采样。Meterleaf 对同一账户和窗口使用采样时间最新的一份，两个来源不会相加。格式不对或窗口名不认识的行会被跳过，其余行照常使用，跳过时采集日志会记一行说明。停用时执行 `meterleaf-collector statusline-cache off`。

## 供本机会话读取的额度摘要

每轮推送成功后，采集器向服务端读取一份订阅账户的额度摘要，写到数据目录下的 `quota-summary.json`，只有当前用户可读。本机的 Claude Code 会话或其他脚本读这份文件，就能在开工前看到每个订阅账户还剩多少额度，判断该用哪个账户，不需要登录网页。

- **内容**：包含上海自然日「今天」的累计标准 API USD 估值、Tokens、请求数与缓存命中率，以及各订阅账户和带有效额度窗口或额外 Credits 余额的活跃账户。每个账户附带展示名、套餐、共享标记、额外 Credits 余额和各额度窗口（5 小时、7 天、Fable 周额度、Antigravity 的两个额度池、按月额度），每个窗口带已用百分比、重置时间、采样时间、本周期已用金额、整周期预估、剩余金额与节奏预测。已归档和已隐藏的账户不列出，网页上设置的别名和账户合并都已应用。文件里没有邮箱、请求明细或密钥。
- **本机登录**：文件同时记下这台电脑各入口当前登录的账户，包括每个 Claude 配置目录、每个 Antigravity 实例（默认实例和 `antigravity-cli-<名字>`）以及 Codex 各通道。账户标识与摘要中每个账户的 `members` 同一格式，合并过的账户也能对上。
- **取不到时**：服务端还在首次计算报表、尚未升级到提供摘要的版本，或网络不通时，保留上一份文件不动。读取方按 `fetchedAt` 判断新旧。原因在情况变化时写一行到后台任务日志，恢复时也写一行。

服务端开启了 GitHub 登录时，这个地址同样用写入密钥鉴权，不需要登录；改由反向代理做登录保护时，需要为它单独放行，见[部署指南](deployment.md#让采集器访问服务)。

## 日常查看与排障

`meterleaf-collector status` 显示同步进度、待发送数量、最近一次成功或失败的原因、各 Antigravity 实例与 omp 的额度刷新状态、Command Code 额度的读取状态，以及账户归属与异常诊断（`其他模型待映射` 与 `近 24 小时未归属`），不会显示密钥。归属诊断优先展示服务端最新 `quota-summary.json` 中本来源的真实残留（忽略已归档、隐藏或合并的账户）；离线时回退本地 `state.sqlite`，并自动排除已收到本机 OTEL 记录的请求与 30 秒暂扣期内的事件，避免多账号目录模式下产生误报。

- **网络不通或 Meterleaf 暂停**：未送达的数据保存在本机，恢复后自动补发，不会重复计数。OTEL 请求归属也走同一个队列，等待期间 `status` 的 `OTEL` 数量会逐渐增加。
- **账户归属没有按 OTEL 更新**：先看 `status` 里 OTEL 中继是否显示「已启用」，再确认 `status` 的 `OTEL` 数量在请求后增加。数量长期不变时，检查 `settings.json` 的地址端口与采集器 `config.json` 的 `otelRelay.port` 是否一致，以及该端口是否被其他程序占用。中继成功接收时不逐条刷屏写日志，只记录启停、队列超限丢弃和写库异常，推送条数随 `sync` 日志与 `status` 展示。
- **更换服务地址**：比如从局域网地址改为公网 HTTPS 地址，执行 `meterleaf-collector server https://meterleaf.example.com`。写入密钥不变，服务端不用改。
- **提示密钥无效**：确认 Meterleaf 的 `METERLEAF_INGEST_KEYS` 包含 `init` 输出的那一行并已重启。换电脑或重新生成密钥时，用 `init --force` 并替换服务端对应的行。
- **Antigravity 额度没有更新**：采集器默认关闭后台额度刷新，只读取终端交互式状态栏写出的 `~/.cache/agy-statusline/quota-<label>.tsv`。如需无界面运行时由 `sync` 按需刷新，先在 `config.json` 中设 `"agy": { "quotaRefresh": true }`，再看 `status` 中各实例和 omp 的额度刷新行，失败原因也在后台任务日志 `collector.err.log` 里。常见原因是找不到 `agy`（默认在 `~/.local/bin`，采集器会按固定目录查找，也可用 `AGY_BIN` / `OMP_BIN` 覆盖）或 `agy` 登录已失效，在终端运行 `agy` 重新登录即可。常规刷新失败后 5 分钟内不会重试，omp 429 触发的实时读取冷却为 1 分钟。
- **Command Code 额度没有更新**：看 `status` 的「Command Code 额度」行。常见原因是没找到凭据、凭据过期（重新登录对应工具即可）、凭据被拒（30 分钟后自动再试）、有多个 `commandcode` 账户需要用 `accountId` 指定，或凭据换成了另一个组织。
- **额度显示为过时**：Claude Code 并不在每次请求后刷新 `~/.claude.json` 里的额度缓存，观察到的刷新发生在打开设置中的用量面板时。采集器不会主动请求额度，可以启用上面的状态栏额度缓存获得更新的数据。
- **Fable 显示「等待更新」**：状态栏只拿得到 5 小时与 7 天额度，Fable 周额度只来自 `~/.claude.json` 的缓存。上一周期结束后，在 Claude Code 里打开一次用量面板，下一轮采集就会带上新周期的 Fable 额度。
- **切换过登录账户**：用量按登录账户分开记。两次运行之间切换账户时，采集器按切换时刻把这段时间的用量分给前后两个账户。在会话里执行 `/login` 时，以会话记录里登录成功的时间为准；在会话外登录时，以登录凭据的修改时间为准；两者都没有时，这段时间整体算给新账户。切换后其他终端里仍在运行的会话，可能还有几十秒继续使用旧账户，这几十秒的用量会算给新账户。额度读数不做这种推断，切换前后无法判断属于哪个账户的读数直接跳过。

停用时执行 `meterleaf-collector uninstall-launchd`。采集器的数据目录位于 `~/Library/Application Support/Meterleaf Collector`，其中保存写入密钥、读取进度和账户归属记录。不要删除它，否则归属记录丢失后，重新读取的历史会改记到「未归属」。
