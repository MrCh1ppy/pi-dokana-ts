# pi-dokana

这是一个 Pi 扩展：**Jester** 在前台与用户交互，**Alfred** 在后台协调工程任务，**Specialists** 负责范围明确的工作。Jester 能直接回答时就直接回答，否则将获准的工程任务交给 Alfred。

使用已保存的会话和受支持的提供商模型，在普通对话中请 Jester 转交任务。每次调用 `delegate` 都必须提供任务和一个简短易懂的 `title`（1–60 个字符，不含首尾空白）。Jester 调用 `delegate` 后，扩展会记录请求，返回一条模型可见的 `Task accepted: <runId>` 回执，并结束当前前台轮次。后台任务池工作时，前台仍可接收新的输入。任务进入终态、结果可用后，扩展会等到提交任务的分支在前台且处于空闲状态，再发送一条 `pi-dokana:result` 消息，并**启动新的前台模型轮次**来整合结果。回执不是最终答复。

`task_status` 只读取任务日志，不会唤醒 worker，也不会改变日志状态。它是模型工具，不是斜杠命令。

- **Jester — 当前分支：** 不带参数时，列出有效锚点位于当前分支的根运行记录，采用与结果投递相同的分支规则。锚点最初指向请求条目，之后可能随所属分支趋于稳定而向前移动。如果某个同级分支只共享旧回执、不共享有效锚点，就无法看到该运行记录及其后代。结果投递后，仍可在所属分支查询这些运行记录。
- **Worker — 自身子树：** 不带参数时，列出调用工具的 worker 的直接子运行记录。Worker 无法查询自身、祖先、同级或无关任务树中的运行记录。Alfred 可以查询自己委派的 Specialists；目前的叶子角色没有子运行记录，因此列表为空。

在这两种查询范围内，默认列表都会排除 `completed`、`failed` 和 `cancelled` 状态的运行记录，但保留 `needs_review`。使用 `{"includeCompleted":true}` 可纳入同一范围内的全部历史记录。显式指定 `runId` 或 `taskId`，或者设置 `"tree":true`，即使不设置该标志，也会纳入已进入终态的运行记录。`runId` 用于选择有权访问的运行记录，`tree` 用于纳入其后代，`taskId` 用于在选定范围后筛选结果。未知或无权访问的 `runId` 会被拒绝；如果选定范围有权访问，但没有匹配的 `taskId`，则返回 `[]`。

每条记录仅包含 `taskId`、`runId`、`parentId`、`role`、`title`、`status`、`activeAttempt`、`createdAt`、`waitingFor` 和 `recentEvents`。只有运行处于 `running` 状态时才会设置 `activeAttempt`；`createdAt` 是保存的任务创建时间。`recentEvents` 按事件序号排列，最多包含十条记录，每条仅包含 `kind` 和 `at`（ISO 8601 格式的 UTC 时间戳；没有时间戳的旧事件为 `null`）。旧版已注明角色的运行记录，其标题可能为 `null`。不支持缺少 worker 角色的日志和已保存请求。查询列表不会影响结果投递。

## 交互式体验

使用 **Pi 1.8.0 的 Node.js 构建版**和 **22.19.0 或更高版本**的 Node。任务日志使用 Node 内置的 `node:sqlite`（`DatabaseSync`），无需 SQLite CLI 或原生 npm SQLite 扩展。Node 22 可能会提示 SQLite 支持仍处于实验阶段。请使用 Node 构建版，而不是 Bun 独立可执行文件。

在当前检出的仓库目录中打开终端，运行：

```sh
npm ci
pi -e ./index.ts --model kimi-coding/kimi-for-coding --name dokana-demo
```

`npm ci` 按锁文件安装依赖，包括 `smol-toml` 解析器。`-e` 仅为本次启动加载扩展。扩展会在会话开始时、切换分支后以及每个模型轮次开始前，重新应用 Jester 的两项工具清单，避免 Pi 继续启用历史会话中的编码工具。前台工具选项不会改变 worker 的工具清单，也不会为任何角色提供沙箱。请使用可信的工作目录和 Pi 配置。

如需向 `kimi-coding/kimi-for-coding` 发送真实请求，请为 Pi 的 `Kimi For Coding` 提供商配置已获授权的 `KIMI_API_KEY`，或使用符合条件的 Kimi Code 订阅通过 Pi 的 `/login` 登录。所用凭据和账号都必须有权访问所选模型；模型出现在目录中或能够成功选中，都不代表有权调用。Worker 使用与前台相同的提供商注册表进行流式调用，因此真实请求会使用其中配置的凭据，并可能产生费用。离线回归测试不验证账号的访问权限。

依次试试以下提示：

1. `7 × 8 等于多少？`——与 Jester 进行普通对话。
2. `请 Alfred 阅读 README.md，并总结如何恢复待处理的任务。不要编辑任何文件。`——由 Jester 通过 `delegate` 委派后台工作。
3. `这个分支上的任务目前是什么状态？`——Jester 无需启动 worker 即可查询进度。

向 Jester 提供足够的上下文，让它转交给 Alfred 的任务无需依赖原对话即可理解，其中应包括授权范围和停止条件。只有 Jester 成功调用 `delegate`，请求才会进入队列。

## 退出与恢复

- 使用 `/session` 查看前台会话的 JSONL 路径和 ID。使用 `/quit` 退出，或在编辑器为空时按 `Ctrl+D` 退出。任务池在 Pi 进程内运行，不是守护进程：正常退出会等待当前正在运行的 worker 轮次结束，并把待处理的任务留到下次启动。
- 加载扩展并使用同一个状态目录，重新打开**同一个已保存的前台会话**。例如，将 `/path/to/session.jsonl` 替换为 `/session` 显示的路径：

  ```sh
   pi -e ./index.ts --model kimi-coding/kimi-for-coding --session '/path/to/session.jsonl'
  ```

- 也可以用 `--resume` 代替 `--session`，然后选择已保存的会话；如果 Pi 已加载扩展，也可以在其中使用 `/resume`。`--continue` 会选择当前目录下最新的会话，只有确认那就是目标会话时才使用。如果已离开提交任务的分支，请用 `/tree` 返回。若要恢复待处理的任务，不要新建会话、派生会话或使用 `--no-session`。

## 状态、隔离与权限

| 数据 | 位置 |
| --- | --- |
| 前台对话、任务请求、分支锚点和已投递结果 | Pi 的前台 JSONL 会话。Pi 默认保存到 `~/.pi/agent/sessions/`，按工作目录分组；`/session` 显示实际文件。 |
| 任务池中的任务、运行状态和子任务投递记录 | `<base>/<scope>/journal.sqlite`，以及存在时的 SQLite `-wal`/`-shm` 附属文件。 |
| Worker 对话 | `<base>/<scope>/nodes/*.jsonl`。等待子任务的 worker 会重新打开自己的对话记录来接收子任务的结果。 |

`<base>` 默认为会话工作目录下的 `.pi-dokana`。可通过 `PI_DOKANA_STATE_DIR` 覆盖；相对路径以该工作目录为基准解析。`<scope>` 是对 `JSON.stringify([resolvedWorkingDirectory, foregroundSessionId])` 计算所得的十六进制 SHA-256 哈希。数据库保存了 worker 对话记录的路径，因此重启前后应使用相同的工作目录、会话 ID 和解析后的状态目录。不要在两个 Pi 进程中同时打开同一个任务池，不要跨机器共享任务池，也不要在仍有待处理任务时移动它。

扩展创建状态目录和 worker 目录时会请求 `0700` 权限。它不会收紧现有权限，也不会加密任务日志或对话记录。请使用共享目录之外、归当前用户所有的私有目录，并为新建文件设置严格的 `umask`（例如 `077`）。任务文本、模型输出和错误信息可能保存在本地，也可能发送给已配置的提供商。不要将状态数据、会话或凭据纳入 Git。

### 角色权限矩阵

所有角色都可以使用 `task_status`。下表中的**读取工具**包括 `read`、`grep`、`find` 和 `ls`；**编码工具**包括所有读取工具以及 `bash`、`edit` 和 `write`。

| 角色 | 其他工具 | `delegate` 允许委派的角色 |
| --- | --- | --- |
| `jester` | `delegate` | `alfred`（省略时的默认值） |
| `alfred` | 编码工具、`delegate` | `explorer`、`oracle`、`low-worker`、`medium-worker`、`frontend-worker`（必须显式指定 `role`） |
| `oracle` | 读取工具 | 无 |
| `explorer` | 读取工具、`bash`（提示词要求仅用于只读检查） | 无 |
| `low-worker` | 编码工具 | 无 |
| `medium-worker` | 编码工具 | 无 |
| `frontend-worker` | 编码工具 | 无 |
| `deep-worker` | 编码工具 | 无；已注册，但不可向其委派任务 |

`deep-worker` 虽然已经注册，但有意不被列入任何允许列表：上游定义的这个角色需要一道审批流程，而本 Pi 扩展未实现该流程。Alfred 不能把任务委派给自己或 Jester。

Worker 在同一个 Node 进程中运行，但各自使用独立的 Pi 会话。`runtime/host-node.mjs` 根据任务日志中记录的角色应用 `runtime/roles.mjs` 中的策略，恢复时也是如此。Pi 的 `grep` 和 `find` 分别依赖 `rg` 和 `fd`/`fdfind`；若要离线使用，请安装这些工具并确保能通过 `PATH` 找到它们。

Worker 不加载前台历史、扩展、技能或项目上下文，也不打开自己的凭据存储。每个 worker 都使用 Pi 的前台提供商注册表。`delegate` 要求前台会话已保存，并且所选提供商模型可通过注册表进行流式调用；不能使用 `unknown` 或虚拟模型。工具和上下文隔离不等于操作系统、文件系统或网络沙箱：即使由 Explorer 调用，`bash` 也以 Pi 进程的权限运行；Explorer 的只读规则仅由提示词约束，不由 shell 强制执行。请在任务中提供必要的上下文，但不要放入机密信息。

### 按角色配置模型

在 `~/.pi/agent/pi-dokana.toml` 中设置全局默认值。`PI_DOKANA_CONFIG` 可指定其他全局配置文件（值为空时不加载全局配置文件）。`<cwd>/.pi-dokana.toml` 可以覆盖同一角色的个别字段。例如，项目可以只修改 Alfred 的 `thinking`，继续沿用其全局 `model`。

```toml
[agents.jester]
model = "kimi-coding/kimi-for-coding"

[agents.alfred]
model = "kimi-coding/kimi-for-coding"
thinking = "high"
```

配置文件不存在或为空都有效。会话启动时，如果没有为 Jester 配置表，则保留前台的模型和思考级别设置。对于已配置的角色，省略 `model` 时会继承当前前台模型，省略 `thinking` 时默认使用 `off`。Worker 每次启动或恢复时都会应用这些规则。Pi 可能会将思考级别限制在所选模型支持的范围内。

仅接受 `agents`、上表中的角色 ID 和此处展示的两个字段。`model` 必须是 `provider/modelId` 格式的字符串。`thinking` 接受 `off`、`minimal`、`low`、`medium`、`high`、`xhigh` 或 `max`。如果 TOML 格式无效，或存在未知键、无效值，报错会指出有问题的文件。角色启动时，如果注册表中不存在配置的模型，模型选择会失败，报错会指出配置来源文件和角色。

## 恢复机制与限制

- 每个前台会话都有一个串行任务池，同一时间只能有一个 worker 轮次运行。Alfred 同时只能有一个尚未结束的子任务。任务日志会先记录子任务结果，然后任务池才会重新打开父任务原有的对话记录并注入结果。Alfred 随后可以委派下一个子任务，也可以结束任务并将汇总结果返回给 Jester。不提供后台服务、同级任务并行调度、worker 自动重试，也没有任务管理界面（包括取消功能）。
- 重启后，任务池会接着处理排队的任务和已持久化的子任务投递记录。残留在 `running` 状态的运行记录会被标记为 **`needs_review`**，因为无法确定其结果；这些运行不会自动重跑。对于根任务，前台可能收到此状态，而不是答复。父任务会收到子任务的终态（包括失败或 `needs_review`），而不会一直等待成功答复。退出 Pi 后，先检查 worker 的对话记录和任务日志，再决定是否提交新任务。
- 已写入前台对话记录的 `pi-dokana:result` 不会再次发送。如果在该分支收到下一条提示之前，自动跟进既没有产生正常的文本回复，也没有留下匹配的成功委派回执，Pi 会在恢复会话或返回该分支时显示 **`needs_review`** 警告。这与 worker 的 `needs_review` 状态不同：结果已经可用，但前台请求可能已经发出，也可能已经产生费用。扩展不会重试该请求。要手动整合结果，可以对当前模型说：`请把任务 <id> 已保存的结果整合到你的答复中，不要重新运行该任务。` 如果结果是 `/tree` 中的最后一条记录，选中它即可将文本放入编辑器；请将该文本与指令一并提交（若编辑器已经有文本，则从 `/tree` 中复制结果）。这条手动提示属于新请求，可能产生费用。
- 任务池仅通过 PID 判断占用它的进程是否仍在运行。崩溃后，操作系统可能将该 PID 分配给无关进程；`Pool already owned` 不代表一定有另一个 Pi 进程占用任务池。请确认原先的 Pi 进程是否仍在使用该作用域；如果是，请正常退出该进程。如果是仍在运行的无关进程占用了该 PID 并阻碍恢复，不要干预，等该 PID 不再被占用后重试。不要仅凭 PID 终止进程，也不要清除所有者记录或删除 SQLite 附属文件。请保留原作用域以便恢复；如果现在只需开展无关工作，请启动一个使用独立作用域的新前台会话。
- 任务日志与 Pi 对话记录分开存储。恢复与结果去重并不能保证在所有可能的崩溃时机下都恰好处理一次，也不能撤销已向提供商发出的请求。请用可以安全重复执行的小任务体验此示例。

要停止使用扩展，请退出 Pi，下次启动时省略 `-e ./index.ts`。`-e` 不会向 Pi 安装任何内容。关闭 Pi 后，如果不再需要，可以删除检出的仓库及其中的 `node_modules`。要清除持久化数据，请从基目录中删除目标任务池的作用域目录（包括其中的 SQLite 附属文件和 worker 对话记录）；如有需要，再通过 Pi 的会话选择器单独删除前台会话。删除任务池也会删除其中记录的结果；不要指望加载扩展并恢复旧的前台会话就能找回已删除的状态。

## 离线回归测试

在支持 `SIGKILL` 的 POSIX 系统上，从仓库根目录运行以下命令。在干净的检出目录中安装锁文件固定的 npm 依赖；它们提供的是用于 SDK 测试的 **Pi 1.7.0 SDK** 及其 npm `pi` 可执行文件，而非日常使用的 Pi 1.8.0 CLI。请显式传入后者的路径，以免 npm 优先使用本地的 `node_modules/.bin/pi`：

```sh
npm ci
PI_CLI="$(command -v pi)" npm run test:all
```

| 命令 | 测试范围 |
| --- | --- |
| `npm test` | `runtime/host-test.mjs` 逐项核对角色权限矩阵，并检查标题校验、Jester 通过真实 SDK 委派任务、按分支查询状态和投递结果、请求重放与去重，以及跟进轮次中断时的警告。`runtime/journal-test.mjs` 逐项核对状态字段，并检查历史记录筛选、时间戳、拒绝尚未记录角色的旧版日志，以及 SQLite 恢复（包括写入进程被终止和 `needs_review` 的情形）；`runtime/pool-test.mjs` 检查持久化任务池和同一时间只允许一个未结束子任务的规则。 |
| `npm run test:cli -- "$(command -v pi)"` | 在外部 Node CLI 中独立运行扩展，连接到本地回环 `kimi-coding` 端点。检查切换会话前后的 Jester 工具清单，并串行执行 Jester → Alfred → Oracle、Explorer 和 Low Worker 的委派流程，覆盖实际工具调用、权限拒绝、临时文件变更、角色持久化和结果注入，以及 Jester 整合结果前在三个层级调用 `task_status` 的情况。同一次测试还会检查实时状态、只读快照和 worker 授权。 |
| `npm run test:sigkill` | `runtime/sigkill-recovery-test.mjs` 在 Oracle 的结果已持久化、但 Alfred 尚未恢复时终止 SDK 宿主进程。重启后必须使用 Alfred 角色的工具重新打开同一份对话记录，并使用已保存的结果，不得重新运行 Oracle。 |

回归测试命令使用临时状态，不会读取你的 Pi 凭据，也不会联系真实的模型提供商。要验证 `grep` 和 `find` 在离线时能正常工作，请确保通过 `PATH` 可以找到 `rg` 和 `fd`/`fdfind`。如果缺少某个辅助工具，测试仍会调用对应工具并验证 Pi 的缺少依赖错误，不会下载任何内容。本地回环 CLI 检查不等同于手动 TUI 测试，也不是真实提供商测试。
