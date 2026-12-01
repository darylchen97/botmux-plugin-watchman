import { spawn } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { resolveBotmuxBin } from './observe.js';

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
    `【Watchman 值守提醒】${titleReason}（本次触发 ${doneCount} 项 / 清单共 ${total} 项）`,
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
  if (doneCount === 1 && itemsToNotify[0]?.title) {
    const shortTitle = String(itemsToNotify[0].title).slice(0, 36);
    return `【Watchman 提醒】${titleReason}：${shortTitle}（本次 1 项 / 共 ${total} 项），详情与直达链接已私聊发送。`;
  }
  return `【Watchman 提醒】${titleReason}（本次 ${doneCount} 项 / 共 ${total} 项），详细汇总与话题直达链接已私聊发送，请查看飞书消息。`;
}

export function runBotmuxCommand(bin, args, { timeoutMs = 30_000 } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(bin, args, {
      stdio: ['ignore', 'pipe', 'pipe'],
      env: process.env,
    });
    let stdout = '';
    let stderr = '';
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      child.kill('SIGTERM');
      reject(new Error(`botmux command timed out after ${timeoutMs}ms: ${stderr.trim() || stdout.trim()}`));
    }, timeoutMs);
    timer.unref?.();

    child.stdout.setEncoding('utf-8');
    child.stderr.setEncoding('utf-8');
    child.stdout.on('data', chunk => { stdout += chunk; });
    child.stderr.on('data', chunk => { stderr += chunk; });
    child.on('error', (err) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      reject(err);
    });
    child.on('close', (code) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (code !== 0) {
        const detail = stderr.trim() || stdout.trim() || `exit code ${code}`;
        reject(new Error(`botmux post failed (exit ${code}): ${detail}`));
        return;
      }
      resolve({ stdout: stdout.trim(), stderr: stderr.trim() });
    });
  });
}

function createPostTempDir() {
  const candidates = [];
  const primary = tmpdir();
  if (primary) candidates.push({ dir: primary, ensure: false });
  const pluginHome = process.env.BOTMUX_PLUGIN_HOME?.trim();
  if (pluginHome) candidates.push({ dir: join(pluginHome, 'tmp'), ensure: true });
  if (process.platform !== 'win32') candidates.push({ dir: '/tmp', ensure: false });

  const seen = new Set();
  let lastError;
  for (const { dir, ensure } of candidates) {
    if (seen.has(dir)) continue;
    seen.add(dir);
    try {
      if (ensure) mkdirSync(dir, { recursive: true, mode: 0o700 });
      return mkdtempSync(join(dir, 'watchman-post-'));
    } catch (err) {
      lastError = err;
    }
  }
  throw lastError;
}

export async function postMessage({
  botAppId,
  userOpenId,
  chatId,
  text,
  urgent,
  urgentUsers,
  recallAfterSec,
  botmuxBin,
  runner = runBotmuxCommand,
}) {
  const bin = botmuxBin || resolveBotmuxBin();
  const args = ['post', '--bot', botAppId];
  if (userOpenId) {
    args.push('--user-open-id', userOpenId);
  } else if (chatId) {
    args.push('--chat-id', chatId);
  } else {
    throw new Error('watchman_missing_notify_target');
  }

  if (urgent && urgent !== 'summary') {
    args.push('--urgent', urgent);
    if (!userOpenId && Array.isArray(urgentUsers) && urgentUsers.length > 0) {
      args.push('--urgent-user', urgentUsers.join(','));
    }
  }
  if (Number.isInteger(recallAfterSec) && recallAfterSec > 0) {
    args.push('--recall-after', String(recallAfterSec));
  }

  const tmpDir = createPostTempDir();
  const textFile = join(tmpDir, 'message.txt');
  try {
    writeFileSync(textFile, text, 'utf-8');
    args.push('--text-file', textFile);
    const { stdout } = await runner(bin, args, { timeoutMs: 30_000 });
    let receipt = null;
    try {
      receipt = JSON.parse(stdout);
    } catch {
      receipt = { raw: stdout };
    }
    return { ok: true, receipt };
  } finally {
    rmSync(tmpDir, { recursive: true, force: true });
  }
}

export async function dispatchNotification({
  state,
  dutyCtx,
  reason,
  level,
  itemsToNotify,
  allTracked,
  botmuxBin,
  runner = runBotmuxCommand,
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

  // Step 1: Always send the permanent non-urgent summary first (0 token, fast)
  const summaryRes = await postMessage({
    botAppId,
    userOpenId,
    chatId,
    text: summaryText,
    botmuxBin,
    runner,
  });

  if (level === 'summary' || !userOpenId) {
    return {
      ok: true,
      method: 'botmux_post_summary',
      summaryMessageId: summaryRes.receipt?.messageId || null,
    };
  }

  // Step 2: Send separate short DM text with --urgent <level> and optional --recall-after
  // so permanent summary stays intact and ⚡ badge is automatically cleaned up
  const buzzShortText = formatBuzzShortText({ reason, itemsToNotify, allTracked });
  const recallAfterSec = state.config.autoRecallBuzzSec > 0 ? state.config.autoRecallBuzzSec : undefined;

  try {
    const buzzRes = await postMessage({
      botAppId,
      userOpenId,
      text: buzzShortText,
      urgent: level,
      recallAfterSec,
      botmuxBin,
      runner,
    });
    const urgentInfo = buzzRes.receipt?.urgent;
    if (urgentInfo && urgentInfo.sent === false) {
      return {
        ok: false,
        method: `botmux_post_urgent_${level}`,
        summaryMessageId: summaryRes.receipt?.messageId || null,
        buzzMessageId: buzzRes.receipt?.messageId || null,
        error: urgentInfo.error || 'urgent_not_sent',
      };
    }
    return {
      ok: true,
      method: `botmux_post_urgent_${level}`,
      summaryMessageId: summaryRes.receipt?.messageId || null,
      buzzMessageId: buzzRes.receipt?.messageId || null,
      recallScheduledSec: buzzRes.receipt?.recallScheduledSec ?? null,
    };
  } catch (err) {
    return {
      ok: false,
      method: `botmux_post_urgent_${level}_failed`,
      summaryMessageId: summaryRes.receipt?.messageId || null,
      error: err?.message || String(err),
    };
  }
}
