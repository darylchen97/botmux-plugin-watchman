import { execFile } from 'node:child_process';
import { basename } from 'node:path';
import { promisify } from 'node:util';
import { makeTopicKey } from './store.js';

const execFileAsync = promisify(execFile);

export function resolveBotmuxBin() {
  return process.env.BOTMUX_BIN?.trim() || 'botmux';
}

function summarizeTitle(session) {
  const summary = session?.task?.summary;
  if (typeof summary === 'string' && summary.trim()) {
    return summary.trim().slice(0, 80);
  }
  const detail = session?.task?.detail;
  if (typeof detail === 'string' && detail.trim()) {
    return detail.trim().slice(0, 80);
  }
  const dir = session?.workingDirectory;
  if (typeof dir === 'string' && dir.trim()) {
    const base = basename(dir.trim());
    if (base && base !== '/') return `${base} (${session?.identity?.sessionId?.slice(0, 8) ?? '?'})`;
  }
  return `会话 ${session?.identity?.sessionId?.slice(0, 8) ?? 'unknown'}`;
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
        taskSummary: s?.task?.summary ?? null,
        closed: Boolean(s?.closed),
        isWorking,
        isStaleWorking,
        busySinceAt,
        lastActivityAt,
        elapsedSeconds,
        workingDirectory: s?.workingDirectory ?? null,
        title: summarizeTitle(s),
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
  const { stdout } = await execFileAsync(bin, ['observe', '--active', '--include-task'], {
    timeout: options.timeoutMs ?? 15_000,
    maxBuffer: 8 * 1024 * 1024,
    env: process.env,
  });
  const payload = JSON.parse(stdout);
  return normalizeObservedPayload(payload, options);
}
