import { execFile } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { resolveBotmuxBin } from './observe.js';

const execFileAsync = promisify(execFile);

const LEVEL_LABELS = {
  summary: '飞书汇总',
  app: '应用内加急',
  sms: '短信加急',
  phone: '电话加急',
};

const REASON_LABELS = {
  all_done: '追踪任务已全部结束',
  batch_threshold_reached: '已完成任务达到批量阈值',
  needs_you_early: '有任务需要你介入或异常中断',
  deadline_reached: '到达值守截止时间收口汇报',
  manual_test: '手动触发测试通知',
};

function statusBadge(state) {
  switch (state) {
    case 'completed': return '✅ 已完成';
    case 'needs_you': return '⚠️ 待处理';
    case 'interrupted': return '❌ 中断/卡住';
    case 'closed': return '☑️ 已结束';
    default: return '🔄 运行中';
  }
}

export function formatSummaryText({ reason, level, itemsToNotify, allTracked, dutyCtx }) {
  const total = allTracked?.length ?? itemsToNotify.length;
  const doneCount = itemsToNotify.length;
  const titleReason = REASON_LABELS[reason] || reason;
  const lines = [
    `【Watchman 值守提醒】${titleReason}（本次 ${doneCount} 项 / 共追踪 ${total} 项）`,
    `值守来源：${dutyCtx?.label || 'Watchman'} ｜ 提醒级别：${LEVEL_LABELS[level] || level}`,
    '',
  ];

  for (const item of itemsToNotify) {
    const bot = item.botName || item.larkAppId || 'bot';
    const badge = statusBadge(item.terminalState);
    const detail = item.terminalDetail ? ` — ${item.terminalDetail}` : '';
    lines.push(`- ${badge} [${bot}] ${item.title}${detail}`);
    if (item.feishuThreadLink) {
      lines.push(`  直达话题：${item.feishuThreadLink}`);
    }
  }

  return lines.join('\n');
}

export function formatBuzzShortText({ reason, itemsToNotify, allTracked }) {
  const total = allTracked?.length ?? itemsToNotify.length;
  const doneCount = itemsToNotify.length;
  const titleReason = REASON_LABELS[reason] || '任务状态更新';
  return `【Watchman 提醒】${titleReason}（${doneCount}/${total}），详细汇总与话题直达链接已私聊发送，请查看飞书消息。`;
}

export async function postDirectSummary({ botAppId, userOpenId, chatId, text, botmuxBin }) {
  const bin = botmuxBin || resolveBotmuxBin();
  const args = ['post', '--bot', botAppId];
  if (userOpenId) {
    args.push('--user-open-id', userOpenId);
  } else if (chatId) {
    args.push('--chat-id', chatId);
  } else {
    throw new Error('watchman_missing_notify_target');
  }

  const tmpDir = mkdtempSync(join(tmpdir(), 'watchman-post-'));
  const textFile = join(tmpDir, 'summary.txt');
  try {
    writeFileSync(textFile, text, 'utf-8');
    args.push('--text-file', textFile);
    const { stdout } = await execFileAsync(bin, args, {
      timeout: 30_000,
      maxBuffer: 2 * 1024 * 1024,
      env: process.env,
    });
    return { ok: true, method: 'botmux_post', output: stdout.trim() };
  } finally {
    rmSync(tmpDir, { recursive: true, force: true });
  }
}

export function buildHeadlessUrgentPrompt({
  userOpenId,
  level,
  summaryText,
  buzzShortText,
  autoRecallBuzzSec,
}) {
  const urgentCmd = level === 'phone'
    ? 'urgent_phone'
    : level === 'sms'
      ? 'urgent_sms'
      : 'urgent_app';
  const recallSection = autoRecallBuzzSec > 0
    ? `
4. 为了避免飞书客户端残留消不掉的加急红标（⚡），在发起加急成功后，执行 \`sleep ${autoRecallBuzzSec}\`，然后**只撤回第 2 步发出的那条简短响铃消息**（保留第 1 步的永久汇总消息）：
   \`\`\`bash
   LARKSUITE_CLI_NO_UPDATE_NOTIFIER=1 LARKSUITE_CLI_NO_SKILLS_NOTIFIER=1 LARK_CLI_NO_PROXY_WARN=1 lark-cli im messages delete --as bot --message-id "$BUZZ_MSG_ID" --yes
   \`\`\`
   注意：撤回权限已经过用户提前授权，仅用于清理这条临时响铃消息。`
    : '\n4. 无需撤回响铃消息，完成后直接结束。';

  return `你是 Watchman 值守哨兵唤醒的一次性通知执行器。请严格按以下 4 步执行，不要做多余解释，不要修改代码文件：

1. 先以 bot 身份向用户 \`${userOpenId}\` 发送一条**不加急的永久汇总私聊消息**（完整保留以下正文）：
   \`\`\`bash
   LARKSUITE_CLI_NO_UPDATE_NOTIFIER=1 LARKSUITE_CLI_NO_SKILLS_NOTIFIER=1 LARK_CLI_NO_PROXY_WARN=1 lark-cli im +messages-send --as bot --user-id "${userOpenId}" --text - <<'WATCHMAN_SUMMARY_EOF'
${summaryText}
WATCHMAN_SUMMARY_EOF
   \`\`\`

2. 再向用户 \`${userOpenId}\` 发送一条**简短私聊纯文本响铃消息**，并提取返回 JSON 里的 \`data.message_id\` 到 \`BUZZ_MSG_ID\`：
   \`\`\`bash
   SEND_JSON=$(LARKSUITE_CLI_NO_UPDATE_NOTIFIER=1 LARKSUITE_CLI_NO_SKILLS_NOTIFIER=1 LARK_CLI_NO_PROXY_WARN=1 lark-cli im +messages-send --as bot --user-id "${userOpenId}" --text "${buzzShortText.replace(/"/g, '\\"')}")
   BUZZ_MSG_ID=$(printf '%s' "$SEND_JSON" | python3 -c 'import json,sys; d=json.load(sys.stdin); print(d.get("data",{}).get("message_id",""))')
   \`\`\`

3. 立即对 \`$BUZZ_MSG_ID\` 发起飞书 **${LEVEL_LABELS[level] || level}**（\`${urgentCmd}\`）：
   \`\`\`bash
   LARKSUITE_CLI_NO_UPDATE_NOTIFIER=1 LARKSUITE_CLI_NO_SKILLS_NOTIFIER=1 LARK_CLI_NO_PROXY_WARN=1 lark-cli im messages ${urgentCmd} --as bot --message-id "$BUZZ_MSG_ID" --user-id-type open_id --data '{"user_id_list":["${userOpenId}"]}'
   \`\`\`
${recallSection}

完成后输出简短 JSON 总结（包含 summarySent、buzzMessageId、urgentOk、recalled）。`;
}

export async function dispatchNotification({
  state,
  dutyCtx,
  reason,
  level,
  itemsToNotify,
  allTracked,
  botmuxBin,
}) {
  const botAppId = state.config.notifyBotAppId
    || itemsToNotify.find(i => i.larkAppId)?.larkAppId
    || '';
  const userOpenId = state.config.notifyUserOpenId || '';
  const chatId = state.config.notifyChatId || itemsToNotify.find(i => i.chatId)?.chatId || '';

  if (!botAppId) {
    throw new Error('watchman_missing_notify_bot_app_id');
  }

  const summaryText = formatSummaryText({ reason, level, itemsToNotify, allTracked, dutyCtx });

  // Zero-token fast path for plain summary level (or if no userOpenId is set yet for P2P buzz)
  if (level === 'summary' || !userOpenId) {
    return postDirectSummary({ botAppId, userOpenId, chatId, text: summaryText, botmuxBin });
  }

  const buzzShortText = formatBuzzShortText({ reason, itemsToNotify, allTracked });
  const autoRecallBuzzSec = state.config.autoRecallBuzzSec ?? 90;
  const prompt = buildHeadlessUrgentPrompt({
    userOpenId,
    level,
    summaryText,
    buzzShortText,
    autoRecallBuzzSec,
  });

  const bin = botmuxBin || resolveBotmuxBin();
  const tmpDir = mkdtempSync(join(tmpdir(), 'watchman-notify-'));
  const promptFile = join(tmpDir, 'prompt.md');
  try {
    writeFileSync(promptFile, prompt, 'utf-8');
    const timeoutSec = Math.max(120, autoRecallBuzzSec + 90);
    const { stdout } = await execFileAsync(
      bin,
      [
        'session', 'start', '--headless',
        '--bot', botAppId,
        '--working-dir', homedir(),
        '--prompt-file', promptFile,
        '--name', `Watchman ${LEVEL_LABELS[level] || level}`,
        '--timeout', String(timeoutSec),
        '--json',
      ],
      {
        timeout: (timeoutSec + 30) * 1000,
        maxBuffer: 4 * 1024 * 1024,
        env: process.env,
      },
    );
    return {
      ok: true,
      method: `headless_${level}`,
      output: stdout.trim().slice(0, 1000),
    };
  } catch (err) {
    // Safety net: never drop the alert completely if headless session fails
    const fallback = await postDirectSummary({
      botAppId,
      userOpenId,
      chatId,
      text: `${summaryText}\n\n（注：${LEVEL_LABELS[level]}唤醒失败，已降级为普通提醒：${err?.message || err}）`,
      botmuxBin,
    }).catch(() => null);
    return {
      ok: Boolean(fallback?.ok),
      method: 'fallback_post',
      error: err?.message || String(err),
    };
  } finally {
    rmSync(tmpDir, { recursive: true, force: true });
  }
}
