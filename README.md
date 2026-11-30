# Watchman 值守哨兵 (`@botmux-ai/plugin-watchman`)

全天候 Botmux 任务值守插件：给重要话题打标，支持白天/夜间手动开关与固定时段排班，零 token 后台轮询并在任务达标时触发分级提醒（飞书汇总 / 应用内加急 / 短信加急 / 电话加急）。

## 核心能力

- **零 token 后台轮询服务**（`service.mode = auto`，由 Botmux `FleetSupervisor` 自动托管）：定时读取本机 `botmux observe --active --include-task`，支持防抖确认与超长挂起僵尸会话过滤（默认 >6h）。
- **飞书确定性斜杠指令 + 交互卡片**（0 token）：
  - `/watch`（或 `/watch high`）：给当前话题打标值守
  - `/unwatch`：取消当前话题打标
  - `/watchman`（支持 `on` / `off` / `snap` / `clear` / `status`）：打开交互式值守控制卡
  - 支持 `afterClose: true`：话题被 `/close` 关闭后自动清理标记
- **Botmux Dashboard 独立控制台页面**（`#/plugins/watchman`，支持 Pin 到侧边栏）：
  - 查看本机所有在线 Bot 的活跃会话并一键打标
  - 手动值守总开关 & 一键快照在跑任务
  - 触发规则配置（全部完成 / 每满 N 个 / `needs_you` 提前叫 / 防骚扰上限 / 自动撤回响铃消息防 ⚡ 残留）
  - 固定时段值守排班（支持跨午夜窗口如 `23:30-08:00` 及按时段分级触达）
- **汇总与响铃解耦**：
  - 永久汇总消息不加急，完整保留各任务结果与话题直达链接；
  - 电话/短信/应用内加急单独走私聊纯文本短消息，并支持呼出后延迟自动撤回响铃短消息，杜绝飞书头像残留消不掉的 ⚡ 角标。

## 本地开发与安装

```bash
npm install
npm test
botmux plugin install . --link
botmux plugin enable watchman
botmux plugin service start watchman
```

## CLI 快捷命令

```bash
botmux watchman:status
botmux watchman:on --level phone
botmux watchman:off
botmux watchman:snapshot
botmux watchman:watch
botmux watchman:unwatch
botmux watchman:config --notify-bot <cli_xxx> --notify-user <ou_xxx>
botmux watchman:history
botmux watchman:test --level summary
```
