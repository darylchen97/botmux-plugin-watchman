---
name: watchman
description: Botmux 值守哨兵（Watchman）技能：给重要话题打标、开启/关闭白天或夜间值守、快照当前在跑任务、配置定时值守窗口与分级提醒（汇总/应用内/短信/电话加急）。当用户说“开值守”“夜间值守”“盯住当前任务”“帮我打标值守”“关值守”“查值守状态”时使用。
---

# Watchman 值守哨兵

当用户在飞书里用自然语言操作任务值守时，优先调用 Watchman 插件 CLI（背后直连零 token 本地守护服务）：

## 常用命令

```bash
# 查看当前值守状态、打标清单与活跃会话数
botmux watchman:status

# 开启手动值守（若未打标会自动快照当前在跑任务；可选 --level phone|sms|app|summary）
botmux watchman:on
botmux watchman:on --level phone

# 关闭手动值守
botmux watchman:off

# 将当前所有非僵尸在跑任务加入值守清单
botmux watchman:snapshot

# 将当前会话（或指定 sessionId）打标加入值守清单（可选 --high 设为高优）
botmux watchman:watch
botmux watchman:watch <sessionId> --high

# 取消打标或清理已结束话题
botmux watchman:unwatch
botmux watchman:unwatch --clear-done

# 查看/修改配置（如默认自动打标、按群加入/移出、通知 Bot、自动清理已通知）
botmux watchman:config
botmux watchman:config --auto-watch groups --add-group <oc_xxx> --auto-clean true
botmux watchman:config --mode batch_n --batch 5 --level phone --recall-sec 90

# 查看最近提醒记录
botmux watchman:history

# 触发一次端到端测试提醒（默认 summary；电话加急需用户明确要求才测）
botmux watchman:test --level summary
```

## 飞书确定性快捷指令（0 token）

用户在飞书话题内也可以直接发斜杠指令，无需唤醒模型：
- `/watch` 或 `/watch high`：给当前话题打标
- `/unwatch`：取消当前话题打标
- `/watchman`：打开带交互按钮的控制卡（支持 `/watchman on|off|snap|clear|status`）

## 注意事项

- 发起 `sms` / `phone` 测试提醒会消耗租户额度并拨打用户手机，**必须用户明确要求**才可执行 `botmux watchman:test --level phone`。
- 开启值守后向用户简要回显当前追踪的任务清单、提醒级别与防骚扰策略（如触发 1 次后自动关闭）。
