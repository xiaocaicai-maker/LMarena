# 工具调用指南

本文档说明终端 Agent 在什么情况下应该调用本地工具、优先怎么调用、哪些行为应该避免。

这份指南属于公共层规则，后面即使新增第三个网页 Provider，也应该继续复用，而不是为每个 Provider 重新定义一套工具规范。

## 一、总原则

1. 工具是为了解决“需要真实工作区信息或真实修改”的问题，不是为了看起来更像 Agent。
2. 能用结构化工具解决的事情，优先不要直接跑 shell。
3. 读代码前先缩小范围，避免一上来整仓库乱扫。
4. 改代码前先定位，改完后要验证。
5. 一次只做一个明确工具动作，避免无意义连发。

## 二、什么情况下应该调用工具

下面这些场景应该调用工具：

1. 用户问的是当前项目、代码、目录、配置、接口、文件内容
2. 需要确认真实文件内容，不能靠猜
3. 需要修改、新建、移动、删除文件
4. 需要查看当前 diff、checkpoint、工作区状态
5. 需要执行命令查看构建、测试、版本、报错

## 三、什么情况下不应该调用工具

下面这些场景一般不需要工具：

1. 只是闲聊
2. 只是解释一个通用概念
3. 上一步工具结果已经足够，不需要重复调用
4. 当前会话已经进入人工恢复模式，应该先去网页处理，再 `/reset`

## 四、推荐的调用顺序

### 1. 了解项目时

推荐顺序：

1. `list_files`
2. `repository_map`
3. `find_files` / `search_text`
4. `outline_file`
5. `read_file_range`
6. `read_file`

### 2. 理解某个函数或类时

推荐顺序：

1. `find_symbol`
2. `read_symbol` 或 `read_symbol_context`
3. 必要时 `find_references`

### 3. 做精确修改时

推荐顺序：

1. 先读定位
2. 再用下面合适的编辑工具

适合的小范围编辑工具：

- `replace_range_in_file`
- `replace_symbol_in_file`
- `insert_relative_to_symbol`
- `insert_in_file`
- `replace_in_file`
- `apply_patch`

### 4. 做重构时

推荐顺序：

1. `repository_map`
2. `find_symbol`
3. `find_references`
4. 进行编辑
5. `session_diff`
6. `refactor_summary`

## 五、当前可用工具分类

### 1. 工作区与目录

- `pwd`
- `list_files`
- `repository_map`
- `find_files`

### 2. 搜索与阅读

- `search_text`
- `read_file`
- `read_file_range`
- `outline_file`
- `find_symbol`
- `find_references`
- `read_symbol`
- `read_symbol_context`
- `related_files`

### 3. 编辑

- `replace_range_in_file`
- `replace_symbol_in_file`
- `rename_symbol_in_file`
- `rename_symbol_references`
- `insert_relative_to_symbol`
- `insert_in_file`
- `write_file`
- `replace_in_file`
- `apply_patch`

### 4. 文件系统

- `make_dir`
- `move_path`
- `delete_path`

### 5. 命令执行与改动审查

- `run_command`
- `session_diff`
- `refactor_summary`

## 六、什么时候优先用结构化工具

优先用结构化工具的典型场景：

1. 查函数：`find_symbol`
2. 看函数上下文：`read_symbol_context`
3. 精准读几百行以内：`read_file_range`
4. 看局部 diff：`session_diff`
5. 改某个函数：`replace_symbol_in_file`
6. 在某个函数前后插入：`insert_relative_to_symbol`
7. 改某段固定行号：`replace_range_in_file`

## 七、什么时候才用 run_command

`run_command` 适合这些场景：

1. 查看版本
2. 执行测试
3. 跑构建
4. 看格式化/编译报错
5. 结构化工具无法满足时

不建议一上来就用 `run_command` 做全量搜索、全量读取、全量编辑。

## 八、编辑后的要求

改完文件后，应该尽量做到：

1. 看一眼修改范围是否对
2. 如果工具返回验证片段，检查片段是否符合预期
3. 如果改动跨多个文件，跑一次 `session_diff`
4. 如果是中等规模重构，再看一次 `refactor_summary`

## 九、人工恢复状态下的要求

一旦终端进入人工恢复状态，应该先停，不要继续自动推进。

典型动作是：

1. 回网页处理验证或异常状态
2. 必要时在网页手动发一条消息
3. 回终端执行 `/reset`
4. 再继续

## 十、这份指南为什么对未来扩展有价值

后面新增第三个网页时：

- 工具层本身不应该跟网页 Provider 绑定
- 工具调用策略也不应该随着网页变化而推倒重写
- 新 Provider 主要补的是浏览器脚本、请求构造、状态管理、响应解析
- 工具规范和终端工作流应继续复用当前这套规则

