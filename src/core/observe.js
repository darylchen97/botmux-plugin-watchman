import { execFile } from 'node:child_process';
import { basename } from 'node:path';
import { promisify } from 'node:util';
import { makeTopicKey } from './store.js';

const execFileAsync = promisify(execFile);

export function resolveBotmuxBin() {
  return process.env.BOTMUX_BIN?.trim() || 'botmux';
}

const EXPLICIT_TITLE_SOURCES = new Set(['user', 'agent', 'dashboard']);
const SCHEDULED_TITLE_PREFIX_RE = /^\[(?:定时|Scheduled)\](?:\s|$)/i;

export function isScheduledSession(session) {
  const creationSource = session?.raw?.creationSource;
  if (creationSource === 'schedule') return true;
  // Legacy scheduled sessions created before creationSource was persisted
  if (!creationSource && typeof session?.raw?.title === 'string') {
    return SCHEDULED_TITLE_PREFIX_RE.test(session.raw.title.trim());
  }
  return false;
}

const LOW_INFO_TITLE_RE = /^(?:(?:请|麻烦|帮我|帮忙|再|先|直接|快|赶紧)?(?:分析|看|查|排查|检查|处理|修|修复|解决|解释|总结|确认|继续|重试|优化|改|核对|迁移|评估|评审|review)(?:一下|下|看|看看)?(?:这个|这里|这|原因|问题|报错|报错原因|错误|日志|情况|结果|吗)?|(?:看不懂|没看懂|不太懂|什么意思|啥意思|为什么|怎么回事|咋回事|怎么了|不行|可以|收到|好的|好|行|ok|yes|no|done|确认|继续|补上|迁移一下|合并转发|合并转发消息))$/i;

const BOILERPLATE_HEADINGS = new Set([
  '直接执行',
  '直接结论',
  '一句话结论',
  '一句话回答',
  '一句话总结',
  '核心结论',
  '结论先行',
  '结论',
  '总体判断',
  '已验证事实',
  '下一步',
  '背景',
  '复盘',
  '深度交互',
  '总结',
]);

function escapeRegExp(text) {
  return String(text).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function truncateChars(text, maxLen) {
  const chars = Array.from(text);
  if (chars.length <= maxLen) return text;
  return `${chars.slice(0, maxLen - 1).join('').trimEnd()}…`;
}

export function stripMarkupTags(raw) {
  if (typeof raw !== 'string') return '';
  return raw
    .replace(/<participants\b[\s\S]*?(?:<\/participants>|$)/gi, '\n')
    .replace(/<(?:br\s*\/?|\/(?:p|div|li|msg|h[1-6]))>/gi, '\n')
    .replace(/<\/?[a-zA-Z][a-zA-Z0-9:_-]*(?:\s[^<>]*)?\/?>/g, ' ')
    .replace(/<\/?[a-zA-Z][a-zA-Z0-9:_-]*(?:\s[^<>]*)?$/g, '');
}

function stripLeadingMentions(text, botName) {
  let out = String(text ?? '').trimStart();
  const botPattern = typeof botName === 'string' && botName.trim()
    ? new RegExp(`^@+${escapeRegExp(botName.trim())}(?=[\\s,:：;；，。!?！？]|$)`, 'i')
    : null;

  let changed = true;
  while (changed) {
    changed = false;
    if (botPattern && botPattern.test(out)) {
      out = out.replace(botPattern, '').trimStart();
      changed = true;
      continue;
    }
    const generic = out.match(/^@+[^\s@,:：;；，。!?！？]+/);
    if (generic) {
      out = out.slice(generic[0].length).trimStart();
      changed = true;
    }
  }
  return out;
}

function stripMarkdownSyntax(text) {
  return String(text ?? '')
    .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
    .replace(/`([^`]+)`/g, '$1')
    .replace(/\*\*([^*]+)\*\*/g, '$1')
    .replace(/__([^_]+)__/g, '$1')
    .replace(/(^|\s)[*_]([^*_]+)[*_](?=\s|$)/g, '$1$2')
    .replace(/\s+/g, ' ')
    .trim();
}

function cleanSnippet(raw, maxLen = 80) {
  if (typeof raw !== 'string') return '';
  const stripped = stripMarkupTags(raw)
    .replace(/\s+/g, ' ')
    .replace(/\s*@[0-9a-zA-Z]?$/, '')
    .trim();
  if (!stripped) return '';
  return truncateChars(stripped, maxLen);
}

export function isLowInfoTitle(text) {
  if (typeof text !== 'string') return true;
  const core = text.trim().replace(/[。！？?!.,，~～:：;；\s]+$/g, '');
  if (!core) return true;
  if (Array.from(core).length < 4) return true;
  return LOW_INFO_TITLE_RE.test(core);
}

export function isWeakTitle(title, botName = '') {
  if (typeof title !== 'string') return true;
  const trimmed = title.trim();
  if (!trimmed) return true;
  if (
    trimmed.startsWith('话题 ')
    || trimmed.startsWith('会话 ')
    || trimmed.startsWith('@')
    || /\([0-9a-f]{8}\)$/.test(trimmed)
    || /<\/?[a-zA-Z][a-zA-Z0-9:_-]*(?:\s|$|>)/.test(trimmed)
  ) {
    return true;
  }
  return isLowInfoTitle(stripLeadingMentions(trimmed, botName));
}

function stripLineNoise(line, botName) {
  let out = stripLeadingMentions(line, botName);
  out = out
    .replace(/\[(?:图片|文件|视频|语音|表情)(?:\s*\d+)?\]/g, ' ')
    .replace(/https?:\/\/\S*/gi, ' ')
    .replace(/(?:^|\s)https?:?$/i, '')
    .replace(/\s*@[0-9a-zA-Z]?$/, '')
    .replace(/\s+/g, ' ')
    .trim();
  out = stripLeadingMentions(out, botName);
  return out.replace(/[\s:：;；(\[（【-]+$/g, '').trim();
}

function cleanCandidateTitle(raw, { botName = '', maxLen = 72 } = {}) {
  if (typeof raw !== 'string') return '';
  const lines = stripMarkupTags(raw)
    .split(/\r?\n/)
    .map(l => l.trim())
    .filter(Boolean);
  if (lines.length === 0) return '';

  const topicMatch = lines[0].match(/^主题[:：]\s*(.+)$/);
  if (topicMatch) {
    const topicBody = stripLineNoise(topicMatch[1], botName);
    if (topicBody) return truncateChars(topicBody, maxLen);
  }

  for (const line of lines) {
    const cleaned = stripLineNoise(line, botName);
    if (cleaned) return truncateChars(cleaned, maxLen);
  }
  return '';
}

function extractStructuredBotTitle(rawBotText, maxLen = 72) {
  if (typeof rawBotText !== 'string' || !rawBotText.trim()) return '';
  const text = stripMarkupTags(rawBotText).replace(/\r\n?/g, '\n').trim();

  // 1) Explicit labeled title such as "**任务标题**：搭建权限故障演练环境与告警"
  const labeled = text.match(/(?:^|[\s\-*•])(?:\*{0,2})(?:任务标题|工作项标题|话题标题)(?:\*{0,2})\s*[:：]\s*([^\n]+)/);
  if (labeled) {
    const rawVal = labeled[1]
      .split(/\s+-\s+(?:\*\*|[^\s]{1,12}[:：])|(?:\s*\*{2}[^\s*]{1,10}\*{2}\s*[:：])/)[0];
    const cleaned = stripMarkdownSyntax(rawVal).replace(/[。；;，,\s]+$/g, '');
    if (cleaned && !isLowInfoTitle(cleaned)) {
      return truncateChars(cleaned, maxLen);
    }
  }

  // 2) Meaningful top-level Markdown heading such as "# 报错根因分析：..."
  const heading = text.match(/^#{1,3}\s+(.+)/);
  if (heading) {
    const body = heading[1]
      .split(/\s+(?:#{1,3}\s+|\*\*(?:直接结论|核心结论|结论先行|总体判断|下一步|背景|直接执行)\*\*)/)[0];
    const cleaned = stripMarkdownSyntax(body).replace(/[。；;，,：:\s]+$/g, '');
    const headBase = cleaned.split(/[:：\s]/)[0].trim();
    if (cleaned && !BOILERPLATE_HEADINGS.has(cleaned) && !BOILERPLATE_HEADINGS.has(headBase) && !isLowInfoTitle(cleaned)) {
      return truncateChars(cleaned, maxLen);
    }
  }

  return '';
}

function extractSemanticBotSummary(rawBotText, maxLen = 72) {
  if (typeof rawBotText !== 'string' || !rawBotText.trim()) return '';
  let text = stripMarkupTags(rawBotText).replace(/\s+/g, ' ').trim();
  if (!text) return '';

  // Jump directly to conclusion section if present after apologies/preambles
  const sectionMarker = text.match(/(?:^|\s)(?:#{1,4}\s*(?:一句话结论|一句话回答|一句话总结|核心结论|直接结论|直接执行(?:[:：][^\s*]+)?)\s+|\*\*(?:结论先行|直接结论|核心结论|总体判断|结论)\*\*\s*[:：]?\s*)/);
  if (sectionMarker && sectionMarker.index !== undefined) {
    const after = text.slice(sectionMarker.index + sectionMarker[0].length).trim();
    if (after) text = after;
  }

  // Strip any second stacked boilerplate marker (e.g. "### 直接执行：根因分析结论 **结论先行**：...")
  text = text
    .replace(/^(?:#{1,4}\s*(?:直接执行|直接结论|一句话结论|一句话回答|一句话总结|核心结论|结论先行|结论)(?:[:：][^\s*]+)?\s+)+/, '')
    .replace(/^(?:\*\*(?:结论先行|直接结论|核心结论|总体判断|结论)\*\*\s*[:：]?\s*)+/, '')
    .replace(/^#{1,4}\s+/, '')
    .trim();

  const plain = stripMarkdownSyntax(text);
  if (!plain) return '';

  // Prefer the first full sentence if it's informative and fits nicely
  const firstSentenceMatch = plain.match(/^(.{10,}?)(?:[。！？]|[!?.](?=\s|$))/);
  const candidate = firstSentenceMatch && Array.from(firstSentenceMatch[1]).length <= maxLen
    ? firstSentenceMatch[1].trim()
    : plain;
  const cleaned = candidate.replace(/[。；;，,：:\s]+$/g, '').trim();
  if (!cleaned || isLowInfoTitle(cleaned)) return '';
  return truncateChars(cleaned, maxLen);
}

export function resolveSessionTitle(session) {
  const botName = session?.identity?.botName ?? '';
  const titleSource = session?.raw?.titleSource ?? null;

  // 1) Explicit user / agent / dashboard title always wins
  if (EXPLICIT_TITLE_SOURCES.has(titleSource)) {
    const explicit = cleanSnippet(session?.raw?.title, 72);
    if (explicit) return { title: explicit, hasRichTitle: true };
  }

  // 2) Clean raw.title (strips XML/HTML/mentions/attachments and extracts first-line 主题：xxx)
  const rawCandidate = cleanCandidateTitle(session?.raw?.title, { botName, maxLen: 72 });
  if (rawCandidate && !isLowInfoTitle(rawCandidate)) {
    return { title: rawCandidate, hasRichTitle: true };
  }

  // 3) Explicit structured title from bot reply (e.g. "**任务标题**：..." or real "# 标题")
  const botStructured = extractStructuredBotTitle(session?.raw?.previewBotText, 72);
  if (botStructured) return { title: botStructured, hasRichTitle: true };

  // 4) Structured task.summary (e.g. review conclusion / cron summary)
  const summary = cleanSnippet(session?.task?.summary, 72);
  if (summary && !isLowInfoTitle(summary)) return { title: summary, hasRichTitle: true };

  // 5) Semantic sentence summary from bot reply
  const botSemantic = extractSemanticBotSummary(session?.raw?.previewBotText, 72);
  if (botSemantic) return { title: botSemantic, hasRichTitle: true };

  // 6) Clean latest user prompt if informative
  const userCandidate = cleanCandidateTitle(session?.raw?.previewUserText, { botName, maxLen: 72 });
  if (userCandidate && !isLowInfoTitle(userCandidate)) {
    return { title: userCandidate, hasRichTitle: true };
  }

  // 7) Task detail
  const detail = cleanSnippet(session?.task?.detail, 72);
  if (detail && !isLowInfoTitle(detail)) return { title: detail, hasRichTitle: true };

  // 8) Keep low-info cleaned title as temporary placeholder (hasRichTitle: false so next reply upgrades it)
  if (rawCandidate) return { title: rawCandidate, hasRichTitle: false };
  if (userCandidate) return { title: userCandidate, hasRichTitle: false };

  const dir = session?.workingDirectory;
  if (typeof dir === 'string' && dir.trim()) {
    const base = basename(dir.trim());
    if (base && base !== '/') {
      return { title: `${base} (${session?.identity?.sessionId?.slice(0, 8) ?? '?'})`, hasRichTitle: false };
    }
  }
  return { title: `会话 ${session?.identity?.sessionId?.slice(0, 8) ?? 'unknown'}`, hasRichTitle: false };
}

export function normalizeObservedPayload(payload, options = {}) {
  const nowMs = options.nowMs ?? Date.now();
  const staleHours = Number.isFinite(options.staleWorkingHours) ? options.staleWorkingHours : 6;
  const staleMs = staleHours * 3600 * 1000;
  const daemons = Array.isArray(payload?.daemons) ? payload.daemons : [];
  const bots = [];
  const sessions = [];

  for (const daemon of daemons) {
    const daemonAppId = daemon?.larkAppId ?? '';
    const probeStatus = daemon?.probe?.status ?? 'unknown';
    const rawSessions = Array.isArray(daemon?.sessions) ? daemon.sessions : [];
    let botName = '';

    for (const s of rawSessions) {
      const id = s?.identity ?? {};
      if (!botName && id.botName) botName = id.botName;
      const sessionId = id.sessionId ?? '';
      const chatId = id.chatId ?? '';
      const rootMessageId = id.rootMessageId ?? '';
      if (!sessionId && !(chatId && rootMessageId)) continue;

      const turn = s?.turn ?? 'unknown';
      const taskKind = s?.task?.kind ?? 'unknown';
      const busySinceAt = Number.isFinite(s?.task?.busySinceAt)
        ? s.task.busySinceAt
        : Number.isFinite(s?.executionActivity?.startedAtMs)
          ? s.executionActivity.startedAtMs
          : null;
      const lastActivityAt = Number.isFinite(s?.lastActivityAt) ? s.lastActivityAt : null;
      const elapsedSeconds = Number.isFinite(s?.executionActivity?.elapsedSeconds)
        ? s.executionActivity.elapsedSeconds
        : busySinceAt !== null
          ? Math.max(0, Math.floor((nowMs - busySinceAt) / 1000))
          : null;

      const isWorking = turn === 'working' || turn === 'starting' || turn === 'analyzing' || taskKind === 'working';
      const staleByElapsed = isWorking && elapsedSeconds !== null && elapsedSeconds * 1000 > staleMs;
      const staleByActivity = isWorking && lastActivityAt !== null && (nowMs - lastActivityAt) > staleMs;
      const isStaleWorking = staleByElapsed && (lastActivityAt === null || staleByActivity);

      const resolvedTitle = resolveSessionTitle(s);

      sessions.push({
        topicKey: makeTopicKey({ chatId, rootMessageId, sessionId }),
        sessionId,
        larkAppId: id.larkAppId || daemonAppId,
        botName: id.botName || daemonAppId,
        chatId,
        chatType: id.chatType ?? null,
        rootMessageId,
        threadId: id.threadId ?? null,
        feishuThreadLink: id.feishuThreadLink || id.feishuChatLink || null,
        cliId: s?.cli?.id ?? 'unknown',
        liveness: s?.liveness ?? 'unknown',
        turn,
        taskKind,
        taskReason: s?.task?.reason ?? null,
        taskDetail: s?.task?.detail ?? null,
        taskSummary: cleanSnippet(s?.task?.summary, 140) || null,
        previewUserText: cleanSnippet(s?.raw?.previewUserText, 120) || null,
        previewBotText: cleanSnippet(s?.raw?.previewBotText, 140) || null,
        hasRichTitle: resolvedTitle.hasRichTitle,
        creationSource: s?.raw?.creationSource ?? null,
        isScheduled: isScheduledSession(s),
        isSilentScheduleTurn: s?.raw?.activeTurnSilentSchedule === true,
        closed: Boolean(s?.closed),
        isWorking,
        isStaleWorking,
        busySinceAt,
        lastActivityAt,
        elapsedSeconds,
        workingDirectory: s?.workingDirectory ?? null,
        title: resolvedTitle.title,
      });
    }

    bots.push({
      larkAppId: daemonAppId,
      botName: botName || daemonAppId,
      probeStatus,
      activeSessions: rawSessions.length,
    });
  }

  sessions.sort((a, b) => {
    if (a.isWorking !== b.isWorking) return a.isWorking ? -1 : 1;
    return (b.lastActivityAt ?? 0) - (a.lastActivityAt ?? 0);
  });

  return {
    observedAt: payload?.observedAt ?? nowMs,
    bots,
    sessions,
  };
}

export async function observeActiveSessions(options = {}) {
  const bin = options.botmuxBin || resolveBotmuxBin();
  const { stdout } = await execFileAsync(bin, ['observe', '--active', '--include-task', '--include-raw'], {
    timeout: options.timeoutMs ?? 15_000,
    maxBuffer: 16 * 1024 * 1024,
    env: process.env,
  });
  const payload = JSON.parse(stdout);
  return normalizeObservedPayload(payload, options);
}
