# 多 Provider 网页桥接终端项目

这是一个“复用已登录网页会话”的本地桥接项目。

它的目标不是重做一个聊天网页，而是：

- 继续使用你已经登录好的 DeepSeek / Gemini 官方网页
- 在本地暴露一个 OpenAI 兼容接口
- 在终端里提供一个偏编码助手风格的工作流
- 让“网页里的真实聊天窗口”和“终端里的工作流”可以接起来

当前版本启用两个网页 Provider：

- DeepSeek Web
  - 地址：`https://chat.deepseek.com/`
  - 模型入口：`deepseek-current`
- Gemini Web
  - 地址：`https://gemini.google.com/app`
  - 模型入口：`gemini-current`

项目内部仍然保留了 Provider 骨架，后面如果要扩第三个网页，不需要推倒重来，只需要按现有结构补新的 Provider 即可。

## 一、项目定位

这个项目适合下面这类场景：

- 你已经在浏览器里登录了 DeepSeek 或 Gemini 官方网页
- 你希望继续复用这个网页会话，而不是切到官方 API
- 你希望终端里可以直接发问、继续上下文、读写本地项目、做代码修改
- 你希望后面还能继续接入新的网页 Provider

这个项目不适合下面这类目标：

- 追求官方 API 那种稳定 SLA
- 想完全脱离浏览器
- 想用真实网页 UI 点击、输入、选按钮来当主方案

当前实现明确遵循一个原则：

- 主路径是“观察真实网页请求链 + 本地 bridge 复用请求链”
- 不是“让脚本在网页里疯狂点按钮和模拟输入”

## 二、当前支持内容

当前支持：

1. DeepSeek 官方网页会话复用
2. Gemini 官方网页会话复用
3. 本地 OpenAI 兼容接口
4. 终端工作流
5. 本地项目读写、diff、checkpoint、handoff、人工恢复等能力
6. 终端命令执行工具 `run_command`（非交互式）
7. 额外只读目录挂载能力（不切 workspace 也能看其他文件夹）

不再启用：

1. LMArena / Arena Provider

## 三、整体架构

项目分成 4 层：

1. 浏览器层
   - 文件：`userscript/DeepSeek.personal.user.js`、`userscript/Gemini.personal.user.js`
   - 作用：
     - 复用浏览器登录态
     - 上报当前页面状态
     - 捕获可复用的续聊请求模板
     - 在需要时上报真实请求链、Provider 特有运行时信息

2. 本地 Bridge 层
   - 目录：`src/`
   - 作用：
     - 提供 HTTP 接口和 WebSocket 通道
     - 管理浏览器客户端连接
     - 校验当前聊天窗口是否可续聊
     - 构建 Provider 对应的真实请求
     - 处理 Provider 特有挑战
     - 解析流式响应
     - 输出状态与诊断信息

3. 终端 Agent 层
   - 目录：`cli/`
   - 作用：
   - 提供 `up-code` / `npm run up-code` 终端入口
     - 提供终端命令
     - 提供本地工具调用能力
     - 维护会话、diff、checkpoint、handoff、人工恢复状态
     - 把工作区指令和工具约束注入到模型提示词里

4. 公共复用层
   - 目录：`src/common/`、`cli/tools.js`、`cli/ui.js`
   - 作用：
     - 放未来多个 Provider 可复用的逻辑
     - 当前已抽出的共享逻辑包括消息转 prompt
     - 后面新增网页时，优先把可复用部分放这里，而不是直接塞进某个 Provider 私有文件

## 四、目录说明

当前主要目录如下：

- `src/`
  - 本地 bridge 主体
- `src/routes/`
  - HTTP 路由
- `src/state/`
  - Provider 状态持久化
- `src/common/`
  - 可被多个 Provider 共用的辅助逻辑
- `src/ws/`
  - 浏览器 WebSocket 客户端注册与管理
- `src/vendor/`
  - PoW 相关依赖资源
- `cli/`
  - 终端入口、工具运行时、UI、提示词与会话管理
- `userscript/`
  - 浏览器侧脚本
- `data/`
  - 本地运行状态、缓存和调试文件

## 五、关键文件

下面这些文件是当前版本最重要的入口：

- `src/index.js`
  - 启动 bridge，挂载 HTTP 路由和 WebSocket 服务
- `src/bridgeRuntime.js`
  - 多 Provider 续聊调度核心
- `src/deepseekRequestBuilder.js`
  - 把终端消息转成 DeepSeek 网页真实请求格式
- `src/geminiRequestBuilder.js`
  - 把终端消息转成 Gemini 网页真实请求格式
- `src/deepseekPow.js`
  - 处理 DeepSeek PoW challenge
- `src/responseProcessor.js`
  - 解析 DeepSeek / Gemini 返回的流式内容
- `src/state/deepseekState.js`
  - 维护当前会话、模板、续聊锚点等状态
- `src/state/geminiState.js`
  - 维护 Gemini 当前会话、模板和 metadata 锚点状态
- `src/common/messageFormatter.js`
  - 当前已抽出的共享消息格式化逻辑
- `src/common/geminiProtocol.js`
  - Gemini 请求/流式协议辅助逻辑
- `cli/agent.js`
  - 终端主循环、提示词构造、命令处理、handoff、人工恢复
- `cli/tools.js`
  - 本地工具层，供终端 Agent 调用
- `cli/providerModes.js`
  - Provider 骨架，当前启用 DeepSeek 与 Gemini
- `userscript/DeepSeek.personal.user.js`
  - 浏览器侧脚本入口
- `userscript/Gemini.personal.user.js`
  - Gemini 浏览器侧脚本入口

## 六、部署与启动方式

### 1. 环境要求

建议环境：

- Windows
- Node.js 18 及以上
- Edge 或 Chrome
- Tampermonkey

### 2. 安装依赖

```powershell
cd D:\arena\lmarena-bridge-personal
npm install
```

### 3. 安装浏览器脚本

按你要接入的网页，把对应脚本安装到 Tampermonkey：

- DeepSeek: `userscript/DeepSeek.personal.user.js`
- Gemini: `userscript/Gemini.personal.user.js`

然后：

1. 打开对应官方网页
   - DeepSeek: `https://chat.deepseek.com/`
   - Gemini: `https://gemini.google.com/app`
2. 确保已经登录
3. 进入你要继续使用的那个聊天窗口

### 4. 启动本地 Bridge

```powershell
cd D:\arena\lmarena-bridge-personal
npm start
```

开发模式：

```powershell
npm run dev
```

默认本地地址：

- `http://127.0.0.1:61011`

### 5. 启动终端入口

推荐的单命令入口：

```powershell
up-code
```

如果你暂时还没有把 bin 命令安装到全局，也可以用 npm 脚本：

```powershell
npm run up-code
```

说明：

- `up-code` 是推荐的新启动命令名
- `up-code` 会自动确保 bridge 已启动，然后进入终端 Agent
- 现在实际启用 DeepSeek 与 Gemini 两个 Provider

### 6. 一键关闭

推荐的单命令关闭入口：

```powershell
down-code
```

如果你暂时还没有把 bin 命令安装到全局，也可以用：

```powershell
npm run down-code
```

说明：

- `down-code` 会尝试关闭当前项目的 bridge 进程
- 也会尝试关闭当前项目启动出来的 `up-code` 终端 Agent 进程
- 浏览器网页本身不会被它关闭

## 七、推荐使用流程

日常最稳的流程是：

1. 先启动 bridge
2. 打开对应网页并确认已登录
3. 进入目标聊天窗口
4. 先在网页里手动发 1 到 2 条消息
5. 再启动 `up-code`
6. 从终端继续聊天、读写项目、做代码工作

如果网页切换了聊天、出现验证、或者状态不对：

1. 先回网页把状态处理好
2. 必要时在那个网页窗口里再手动发 1 条消息
3. 回终端执行 `/reset`
4. 再继续

## 八、对外接口

本地 bridge 当前暴露这些接口：

- `GET /health`
  - 健康检查
- `GET /internal/status`
  - 当前 bridge、客户端、会话和运行状态
- `GET /v1/models`
  - 返回当前启用的动态模型列表
- `POST /v1/chat/completions`
  - OpenAI 兼容聊天接口
- `WS /ws`
  - 浏览器 userscript 与本地 bridge 通信通道

当前对外动态模型入口包括：

- `deepseek-current`
- `gemini-current`

## 九、终端命令

终端内置的主要命令包括：

- `/help`
  - 查看帮助
- `/status`
  - 查看 bridge、当前聊天绑定、本地改动、摘要状态
- `/diff [path]`
  - 查看当前终端会话记录到的本地 diff
- `/cwd`
  - 查看当前工作目录
- `/workspace`
  - 查看当前工作区
- `/workspace <path>`
  - 切换工作区并重开终端会话
- `/mount`
  - 查看当前额外只读目录
- `/mount <path>`
  - 增加一个额外只读目录，不切换主工作区
- `/unmount <path|all>`
  - 移除额外只读目录
- `/uploaded <说明>`
  - 记录“我刚在网页手动上传了什么”
- `/uploaded clear`
  - 清除上传说明
- `/pin`
  - 查看当前固定上下文
- `/pin <path>`
  - 固定某个文件或目录
- `/pin diff`
  - 固定当前 diff 摘要
- `/unpin <path|diff|all>`
  - 取消固定上下文
- `/checkpoint [name]`
  - 创建一个会话内检查点
- `/checkpoints`
  - 查看检查点列表
- `/undo [last|session-start|id]`
  - 回退到最近检查点或会话起点
- `/reset`
  - 硬重置当前终端会话
- `/restart`
  - 生成新窗口接管摘要预览
- `/restart confirm`
  - 带着摘要重开终端会话
- `/restart plain`
  - 不带摘要直接重开终端会话
- `/expand [n|all|last]`
  - 展开被折叠的长代码块
- `/exit`
  - 退出

### 9.1 本地工具里的“终端操控”能力

目前这个项目已经有一版可用的“终端操控”能力，但它的真实边界是：

1. 已支持的是“非交互式命令执行”
   - 工具名：`run_command`
   - 定义位置：`cli/tools.js`
   - 会在当前 workspace 下执行命令，并把 `stdout` / `stderr` 回传给终端 Agent

2. 这能力已经能被 `up-code` 使用
   - `cli/agent.js` 会把本地工具列表注入提示词
   - 模型可以通过 `<tool_call>` 触发 `run_command`
   - 常见别名已经兼容到 `shell`、`powershell`、`terminal`、`cmd`、`bash`

3. 当前不是“完整交互式终端”
   - 不是持久 PTY
   - 不能像真实终端那样持续保持一个前台 shell 会话
   - 不支持连续 stdin 交互、实时流式回显、`top` / `ssh` / 交互安装器这类长驻交互程序

4. 当前执行边界
   - 默认在当前 workspace 目录下执行
   - 默认超时是 `20000ms`
   - 返回给模型的输出会截断，避免单次结果过大
   - 如果你通过 `/mount <path>` 挂了额外只读目录，读文件、搜文本、列目录这类读操作可以访问那些目录
   - 但写文件、删除、移动、checkpoint、diff、`run_command` 仍然只针对主 workspace

5. 当前 OpenAI 兼容接口层还没有做原生 tools 协议
   - `POST /v1/chat/completions` 当前只接 `model`、`messages`、`stream`、`session_id`
   - 所以 `run_command` 现在是 `up-code` 终端 Agent 的本地工具能力
   - 不是 bridge 对外暴露的原生函数调用接口

如果后面要扩成“真正的终端操控”，通常要新增：

1. 持久终端 session 管理
2. 进程生命周期管理
3. stdin / stdout 流式桥接
4. 明确的安全边界和白名单策略

## 十、状态与诊断文件

运行时常见文件位于 `data/`：

- `deepseek_state.json`
  - DeepSeek 会话模板与续聊状态
- `gemini_state.json`
  - Gemini 会话模板、conversation metadata 与续聊状态
- `deepseek_network_trace.jsonl`
  - 捕获到的网络链路信息
- `gemini_network_trace.jsonl`
  - Gemini 请求模板与响应预览链路信息
- `deepseek_pow_runtime.jsonl`
  - PoW 运行时信息
- `deepseek_stream_debug.log`
  - 流式返回调试信息
- `models.json` / `available_models.json`
  - 本地模型缓存
- `session_handoffs.json`
  - 会话接管摘要记录

## 十一、后续扩展的设计边界

这部分不是“理想上的设计”，而是当前代码里已经落地的真实边界。

先看结论：

1. DeepSeek 和 Gemini 的“会话状态、请求模板、续聊锚点、调试文件”已经分开
2. Bridge 进程、CLI、限流、会话接管、客户端注册中心仍然共用
3. 当前还没有做到“每个 Provider 完全插件化接入”
4. 新增下一个网页时，除了新增 Provider 私有文件，仍然需要在少数共享入口做接线

### 11.1 当前已经真正分开的部分

下面这些层面，DeepSeek 和 Gemini 现在是隔离的：

1. 浏览器脚本隔离
   - `userscript/DeepSeek.personal.user.js`
   - `userscript/Gemini.personal.user.js`
   - 两者独立维护各自的页面观察、请求拦截、模板捕获和回传逻辑

2. 传输策略隔离
   - DeepSeek 当前走 `WS /ws`
   - Gemini 当前走 `POST /internal/browser/register|message|poll`
   - 这是因为 Gemini 页面 CSP 更严格，所以单独走了 polling transport

3. Provider 状态隔离
   - DeepSeek: `src/state/deepseekState.js` + `data/deepseek_state.json`
   - Gemini: `src/state/geminiState.js` + `data/gemini_state.json`
   - 两边的状态结构也不同
   - DeepSeek 关注 `chatSessionId`、`parent_message_id`、临时 auth headers
   - Gemini 关注 `conversationId`、`replyId`、`candidateId`、metadata

4. 请求构造隔离
   - DeepSeek: `src/deepseekRequestBuilder.js`
   - Gemini: `src/geminiRequestBuilder.js`
   - 两边都从终端消息构造真实网页请求，但请求结构完全不同

5. 动态模型入口隔离
   - DeepSeek: `deepseek-current`
   - Gemini: `gemini-current`
   - `cli/providerModes.js` 负责把终端会话锁到单一 Provider

6. 调试与诊断文件隔离
   - DeepSeek 调试文件前缀是 `deepseek_*`
   - Gemini 调试文件前缀是 `gemini_*`

7. 终端会话绑定隔离
   - 同一个终端 session 只绑定一个 Provider
   - session 记录里会显式带上 `provider`
   - 终端显示的 `Provider boundary: ... only` 就是这一层约束

### 11.2 当前明确共用的部分

下面这些部分目前是全 Provider 共用的，不是各自独立一份：

1. 单一 bridge 进程与端口
   - 入口都挂在同一个 `src/index.js`
   - 默认共用 `http://127.0.0.1:61011`

2. 共用 HTTP/OpenAI 兼容入口
   - `src/routes/chat.js`
   - `src/routes/models.js`
   - 对外还是同一套 `/v1/chat/completions` 和 `/v1/models`

3. 共用浏览器客户端注册中心
   - `src/ws/clientRegistry.js`
   - 不管是 WebSocket 还是 polling client，都进同一个 registry

4. 共用 bridge 运行时框架
   - `src/bridgeRuntime.js`
   - `pendingRequests` 是全局的
   - `sessionState` 是全局的
   - `clientPageContext` 是全局的

5. 共用限流与冷却策略
   - `maxConcurrentRequests`
   - `minRequestIntervalMs`
   - `cooldownUntil`
   - 这些现在都是 bridge 全局，不是按 Provider 拆开的
   - 也就是说，一个 Provider 正在跑请求时，另一个 Provider 也会受影响

6. 共用终端层和工具层
   - `cli/agent.js`
   - `cli/tools.js`
   - `cli/ui.js`
   - handoff、checkpoint、diff、人工恢复、workspace 规则都是共用的

7. 共用配置和状态观察入口
   - `src/config.js`
   - `GET /internal/status`
   - 健康检查、模型列表、运行态查看都是同一套入口

### 11.3 当前仍然是“共享入口 + Provider 分支”的部分

这几块虽然没有混状态，但代码还不是完全插件式的：

1. `src/bridgeRuntime.js`
   - 是当前最核心的共享调度器
   - 里面有 DeepSeek 和 Gemini 两条分支
   - 新增第三个网页时，这里仍然要加接线

2. `src/responseProcessor.js`
   - 也是共享文件
   - 里面根据 model/provider 分别处理 DeepSeek 与 Gemini 的流式响应
   - 如果下一个网页协议差异很大，这里要么继续加分支，要么抽成独立 parser

3. `src/index.js`
   - 共用启动入口
   - 所有 Provider 都挂在同一个 server 上

4. `cli/providerModes.js`
   - Provider 列表、默认入口、snapshot 展示都在这里接线

5. `src/routes/browserTransport.js`
   - 这是共享 transport 路由
   - 但当前主要是 Gemini 在用
   - 后面新网页如果也不能稳定用 WebSocket，可以复用这套 polling transport

### 11.4 当前真实边界结论

对“下一个网页怎么扩”最有用的结论是：

1. 现在已经做到“Provider 状态隔离”，但还没有做到“Provider 完全插件化”
2. 所以新增网页时，私有协议与状态必须拆开，共享入口处只做最小接线
3. 共享入口应该尽量只改这些地方：
   - `cli/providerModes.js`
   - `src/bridgeRuntime.js`
   - `src/routes/models.js`
   - 必要时 `src/responseProcessor.js`
4. 不要把新 Provider 的细节散落到更多共享文件里
5. 如果某段逻辑未来可能复用，优先抽到 `src/common/`

### 11.5 后面继续扩网页时，必须保持的边界

后面如果要继续加第三个网页，请保持这几个边界：

1. 一个终端会话只能绑定一个 Provider
2. 不要把不同网页的状态混在一起
3. 公共层继续放公共逻辑
4. Provider 私有逻辑单独拆文件
5. 第一版先做文本续聊，不要一上来就堆很多兜底
6. 不要回到“用真实网页 UI 驱动一切”的方案

### Provider 隔离原则

后面如果新增第三个网页，必须按“Provider 完全隔离，公共层继续共用”的方式实现。

这里的“完全隔离”指的是：

1. 现有 Provider 和第三个网页必须有各自独立的 userscript
2. 各自独立的 request builder
3. 各自独立的 state 文件和会话状态
4. 各自独立的 request template、auth header、续聊锚点、PoW 或 challenge 逻辑
5. 各自独立的调试文件和诊断状态
6. 各自独立的动态模型入口，例如 `deepseek-current`、`gemini-current`、`provider3-current`
7. 同一个终端会话里不能混用两个 Provider

这里的“继续共用”指的是：

1. 终端命令体系继续共用
2. 本地工具层继续共用
3. 提示词框架继续共用
4. handoff、checkpoint、diff、人工恢复机制继续共用
5. OpenAI 兼容接口继续共用
6. WebSocket 客户端管理继续共用
7. `src/common/*` 里的可复用辅助逻辑继续共用

简单说就是：

- Provider 私有逻辑只处理“这个网页自己的协议和状态”
- 公共层只处理“所有网页都通用的终端和桥接能力”

### 哪些部分是后面可以公用的

这些部分后面新增网页时通常可以继续复用：

- `cli/tools.js`
  - 本地工具层
- `cli/ui.js`
  - 终端 UI 层
- `cli/openaiClient.js`
  - 本地 OpenAI 兼容调用客户端
- `cli/agent.js`
  - 终端命令、会话控制、handoff、人工恢复、提示词注入主框架
- `src/index.js`
  - HTTP + WebSocket 主入口
- `src/routes/chat.js`
  - 聊天接口入口
- `src/routes/models.js`
  - 模型接口入口
- `src/ws/clientRegistry.js`
  - 浏览器客户端管理
- `src/config.js`
  - 配置加载
- `src/common/*`
  - 明确面向多 Provider 的共享辅助逻辑

### 哪些部分通常需要新增或替换

新增网页时，通常要新建这些 Provider 私有文件：

- `userscript/<Provider>.personal.user.js`
- `src/<provider>RequestBuilder.js`
- `src/state/<provider>State.js`
- `src/common/<provider>Protocol.js` 或等价协议辅助文件

有时还需要按该 Provider 的特点新增：

- `<provider>Pow.js`
- `<provider>ResponseParser.js`
- `<provider>RequestValidator.js`

除了上面这些私有文件，当前代码结构下通常还要做这些共享接线：

- 在 `cli/providerModes.js` 里声明新 Provider
- 在 `src/bridgeRuntime.js` 里接入状态更新、client 选择和请求派发
- 在 `src/routes/models.js` / 动态模型列表里暴露新的 `*-current`
- 如果流式协议不同，在 `src/responseProcessor.js` 里接入对应解析分支
- 如果页面传输受 CSP 限制，决定是走 `WS /ws` 还是复用 `/internal/browser/*` polling transport

### 现在就应该遵守的扩展规则

1. 共用工具、终端命令、提示词框架、UI、workspace 规则，尽量不要重复造轮子
2. 如果消息格式化、流解析、挑战处理有一部分将来能复用，优先抽到 `src/common/`
3. `cli/providerModes.js` 负责“启用哪些 Provider”，不是把所有 Provider 逻辑堆在一起
4. `bridgeRuntime` 负责调度，不要把每个 Provider 的细节硬编码得到处都是

## 十二、建议先看哪份文档

如果你是第一次接手这个项目，推荐顺序：

1. 先看本 README
2. 再看 `项目能力与功能说明.zh-CN.md`
3. 如果你要理解终端工具调用规范，再看 `TOOL_CALLING_GUIDE.zh-CN.md`
## 2026-03 CLI 简化与工具边界更新

### 默认命令面板

当前终端默认只强调最常用命令：

- `/help`
- `/status`
- `/workspace`
- `/workspace <path>`
- `/reset`
- `/restart`
- `/down-code`
- `/exit`

高级命令仍然保留，但默认隐藏；需要时使用 `/help advanced` 查看。

### 读写权限边界

- 读取：默认允许读取本机任意本地文件夹。
- 写入与编辑：仍然只允许当前 workspace。
- `run_command`：允许通过显式 `cwd` 在 workspace 外执行命令。

因此，`/mount` 与 `/unmount` 已不再是日常必需命令，终端会提示用户直接使用绝对路径读取其他目录。

### 新增工具

为了减少无效工具轮次和 shell 转义问题，当前额外提供：

- `read_many_files`
  - 一次读取多个已知文件，减少连续多次 `read_file`
- `http_request`
  - 直接发送 HTTP / JSON API 请求
  - 优先用于接口调用，不再鼓励模型用 `curl` 或 `Invoke-RestMethod` 绕 shell

### 提示词约束

当前提示词遵循以下单线逻辑：

1. 普通问答：直接回答，不调用本地工具。
2. 网页模型自带 web/search：直接使用该能力，不伪造 `web_search` 之类工具。
3. 本地查看：优先发现，再读取；多文件已知场景优先 `read_many_files`。
4. 本地修改：先读，再改，再校验。
5. HTTP / JSON 请求：优先 `http_request`，不是 `curl`。
6. 工具失败：先说明原因，等待用户下一次指示，不自行连续重试。

### 当前策略

- 没有改动工具轮次之间的随机冷却。
- 高级命令仍然保留，方便大项目与复杂排障时使用。
- 命令展示尽量简化，但不牺牲恢复、回滚与排错能力。
