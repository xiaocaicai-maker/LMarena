# 浏览器脚本说明

当前项目启用两份浏览器脚本：

- `userscript/DeepSeek.personal.user.js`
- `userscript/Gemini.personal.user.js`

这份脚本的职责是：

1. 复用浏览器里已经登录好的官方网页会话
2. 把当前页面上下文上报给本地 bridge
3. 捕获可复用的续聊请求模板
4. 在需要时上报真实请求链和 Provider 特有运行时信息

它会连接本地 bridge 暴露的这些接口：

- `WS /ws`
- `GET /health`
- `GET /internal/status`
- `GET /v1/models`

这份脚本不是用来大规模做网页 UI 自动点击的。

当前项目的主路径仍然是：

- 观察真实网页请求链
- 在本地 bridge 里复用请求链
- 用终端继续聊天和做代码工作
