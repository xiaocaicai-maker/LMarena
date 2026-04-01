# 浏览器脚本安装说明

## 一、应该安装哪个脚本

当前项目按你要接入的网页安装对应脚本：

- `userscript/DeepSeek.personal.user.js`
- `userscript/Gemini.personal.user.js`

## 二、安装步骤

1. 先启动本地 bridge

```powershell
cd D:\arena\lmarena-bridge-personal
npm start
```

2. 打开 Tampermonkey
3. 新建脚本或导入脚本
4. 安装并启用对应脚本
5. 打开目标网页
   - DeepSeek: `https://chat.deepseek.com/`
   - Gemini: `https://gemini.google.com/app`
6. 确保已经登录
7. 进入目标聊天窗口

## 三、推荐测试流程

1. 在目标网页里先手动发 1 到 2 条消息
2. 再启动终端入口

```powershell
up-code
```

3. 进入终端继续对话或做代码工作

## 四、如果 bridge 重启了

通常按下面的顺序恢复：

1. 刷新当前聊天页
2. 在这个同一个聊天窗口里再手动发 1 条消息
3. 回终端执行 `/reset`
4. 再继续
