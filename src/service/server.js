import { timingSafeEqual } from 'node:crypto';
import { createServer } from 'node:http';
import {
  ALERT_LEVELS,
  appendHistory,
  loadState,
  makeTopicKey,
  mergeConfig,
  recordEventId,
  saveState,
} from '../core/store.js';
import { observeActiveSessions } from '../core/observe.js';
import {
  computeNextDeadlineIso,
  evaluateTick,
  findObservedSession,
  isScheduleWindowActive,
  resolveActiveDuty,
  snapshotWorkingSessions,
  upsertWatchedTopic,
} from '../core/evaluator.js';
import { dispatchNotification } from '../core/notifier.js';
import { buildControlCard, buildWatchMarkedCard } from '../core/cards.js';

const PORT = Number(process.env.PORT ?? 9360);
const HOST = '127.0.0.1';
const COMMANDS_ENDPOINT = process.env.BOTMUX_PLUGIN_COMMANDS_ENDPOINT || '/botmux/commands/v1';
const CARD_ACTIONS_ENDPOINT = process.env.BOTMUX_PLUGIN_CARD_ACTION_ENDPOINT || '/botmux/card-actions/v1';
const AUTH_TOKEN = process.env.BOTMUX_PLUGIN_CARD_ACTION_TOKEN || '';
const MAX_BODY_BYTES = 256 * 1024;

const startedAt = new Date().toISOString();
let state = loadState();
let lastObserved = { observedAt: 0, bots: [], sessions: [] };
let lastPollAt = null;
let lastPollError = null;
let pollInFlight = false;
let pollTimer = null;

function constantTimeTokenMatches(headerValue, expectedToken) {
  if (!expectedToken) return true;
  if (typeof headerValue !== 'string' || !headerValue.startsWith('Bearer ')) return false;
  const provided = Buffer.from(headerValue.slice('Bearer '.length), 'utf-8');
  const expected = Buffer.from(expectedToken, 'utf-8');
  if (provided.length !== expected.length) return false;
  return timingSafeEqual(provided, expected);
}

function sendJson(res, status, payload) {
  const body = Buffer.from(JSON.stringify(payload), 'utf-8');
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': String(body.byteLength),
    'cache-control': 'no-store',
  });
  res.end(body);
}

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > MAX_BODY_BYTES) {
        reject(Object.assign(new Error('payload_too_large'), { status: 413 }));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (chunks.length === 0) {
        resolve({});
        return;
      }
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString('utf-8')));
      } catch {
        reject(Object.assign(new Error('invalid_json'), { status: 400 }));
      }
    });
    req.on('error', reject);
  });
}

function learnDefaultTargets({ larkAppId, openId, chatId }) {
  let dirty = false;
  if (larkAppId && !state.config.notifyBotAppId) {
    state.config.notifyBotAppId = larkAppId;
    dirty = true;
  }
  if (openId && !state.config.notifyUserOpenId) {
    state.config.notifyUserOpenId = openId;
    dirty = true;
  }
  if (chatId && !state.config.notifyChatId) {
    state.config.notifyChatId = chatId;
    dirty = true;
  }
  return dirty;
}

async function refreshObservation() {
  try {
    lastObserved = await observeActiveSessions({
      staleWorkingHours: state.config.staleWorkingHours,
    });
    lastPollAt = new Date().toISOString();
    lastPollError = null;
  } catch (err) {
    lastPollError = err?.message || String(err);
  }
  return lastObserved;
}

function enableManualDuty({ level, autoSnapshot = true, excludeTopicKeys = [] } = {}) {
  if (level && ALERT_LEVELS.includes(level)) {
    state.config.manualLevel = level;
  }
  state.duty.manualEnabled = true;
  state.duty.manualEnabledAt = new Date().toISOString();
  state.duty.manualAlertsSent = 0;
  state.duty.manualDeadlineAt = state.config.deadlineTime
    ? computeNextDeadlineIso(state.config.deadlineTime)
    : null;

  let snapshotResult = { added: [], skippedStale: [], skippedScheduled: [] };
  if (autoSnapshot && state.config.autoSnapshotOnEmptyWatch && Object.keys(state.watched).length === 0) {
    snapshotResult = snapshotWorkingSessions(state, lastObserved.sessions, {
      excludeTopicKeys,
      source: 'auto-snapshot',
      addedBy: 'duty-on',
    });
  }
  state = saveState(state);
  return snapshotResult;
}

function disableManualDuty() {
  state.duty.manualEnabled = false;
  state.duty.manualDeadlineAt = null;
  state = saveState(state);
}

function onlineBotAppIdsFrom(observed) {
  const bots = Array.isArray(observed?.bots) ? observed.bots : [];
  return new Set(bots.filter(b => b.probeStatus === 'ok' && b.larkAppId).map(b => b.larkAppId));
}

async function runPollCycle() {
  if (pollInFlight) return { skipped: true };
  pollInFlight = true;
  try {
    const observed = await refreshObservation();
    const evaluation = evaluateTick(state, observed.sessions, Date.now(), {
      onlineBotAppIds: onlineBotAppIdsFrom(observed),
    });
    state = saveState(state);

    if (evaluation.shouldAlert) {
      const nowIso = new Date().toISOString();
      // Snapshot items by value so concurrent /api/state refreshes cannot mutate history payloads
      const itemsSnapshot = structuredClone(evaluation.itemsToNotify);
      const allTrackedSnapshot = structuredClone(evaluation.allTracked);
      // Mark counters & notifiedAt BEFORE dispatch to guarantee zero duplicate calls on crash/overlap
      for (const item of itemsSnapshot) {
        if (state.watched[item.topicKey]) {
          state.watched[item.topicKey].notifiedAt = nowIso;
        }
      }
      if (evaluation.dutyCtx.source === 'manual') {
        state.duty.manualAlertsSent = (state.duty.manualAlertsSent ?? 0) + 1;
        if (state.config.autoDisableAfterAlert) {
          state.duty.manualEnabled = false;
          state.duty.manualDeadlineAt = null;
        }
      } else if (evaluation.dutyCtx.source === 'schedule' && evaluation.dutyCtx.windowKey) {
        state.duty.windowAlerts[evaluation.dutyCtx.windowKey] =
          (state.duty.windowAlerts[evaluation.dutyCtx.windowKey] ?? 0) + 1;
      }
      state = saveState(state);

      let result;
      try {
        result = await dispatchNotification({
          state,
          dutyCtx: evaluation.dutyCtx,
          reason: evaluation.reason,
          level: evaluation.level,
          itemsToNotify: itemsSnapshot,
          allTracked: allTrackedSnapshot,
        });
      } catch (err) {
        result = { ok: false, method: 'error', error: err?.message || String(err) };
      }

      appendHistory(state, {
        reason: evaluation.reason,
        level: evaluation.level,
        source: evaluation.dutyCtx.source,
        windowKey: evaluation.dutyCtx.windowKey,
        itemCount: itemsSnapshot.length,
        items: itemsSnapshot.map(i => ({
          topicKey: i.topicKey,
          title: i.title,
          botName: i.botName,
          larkAppId: i.larkAppId || '',
          chatId: i.chatId || '',
          feishuThreadLink: i.feishuThreadLink || null,
          terminalState: i.terminalState,
          terminalDetail: i.terminalDetail || i.previewBotText || null,
        })),
        ok: Boolean(result?.ok),
        method: result?.method || 'unknown',
        error: result?.error || null,
      });
      if (result?.ok) {
        for (const item of itemsSnapshot) {
          const cur = state.watched[item.topicKey];
          if (!cur) continue;
          if (cur.terminalState === 'closed' || (state.config.autoCleanNotified && cur.terminalState)) {
            delete state.watched[item.topicKey];
          }
        }
      }
      state = saveState(state);
      return { alerted: true, evaluation, result };
    }

    return { alerted: false, reason: evaluation.reason };
  } finally {
    pollInFlight = false;
  }
}

function scheduleNextPoll() {
  if (pollTimer) clearTimeout(pollTimer);
  const intervalMs = Math.max(10, state.config.pollIntervalSec ?? 30) * 1000;
  pollTimer = setTimeout(async () => {
    try {
      await runPollCycle();
    } catch (err) {
      console.error('[watchman] poll error:', err?.message || err);
    } finally {
      scheduleNextPoll();
    }
  }, intervalMs);
  pollTimer.unref?.();
}

async function handleSlashCommand(reqBody) {
  if (reqBody?.schemaVersion !== 1) {
    return { status: 400, body: { error: 'invalid_schema_version' } };
  }

  const command = String(reqBody.command || '').trim().toLowerCase();
  const args = String(reqBody.args || '').trim();
  const chatId = reqBody.chat?.chatId || '';
  const anchor = reqBody.chat?.anchor || '';
  const larkAppId = reqBody.larkAppId || '';
  const senderOpenId = reqBody.sender?.openId || '';
  const canOperate = Boolean(reqBody.privileges?.canOperate);

  if (recordEventId(state, reqBody.eventId)) {
    return { status: 200, body: { schemaVersion: 1 } };
  }

  // Host afterClose hook: clean up watched entry when a topic is explicitly /close'd
  if (command === '/close') {
    if (chatId && anchor) {
      const topicKey = makeTopicKey({ chatId, rootMessageId: anchor });
      if (state.watched[topicKey]) {
        delete state.watched[topicKey];
        state = saveState(state);
      }
    }
    return { status: 200, body: { schemaVersion: 1 } };
  }

  if (!canOperate) {
    return {
      status: 200,
      body: {
        schemaVersion: 1,
        reply: { text: '仅具备该 Bot 管理权限的成员可操作 Watchman 值守设置。' },
      },
    };
  }

  learnDefaultTargets({ larkAppId, openId: senderOpenId, chatId });
  await refreshObservation();
  evaluateTick(state, lastObserved.sessions, Date.now(), { onlineBotAppIds: onlineBotAppIdsFrom(lastObserved) });

  if (command === '/watch') {
    if (!chatId || !anchor) {
      return {
        status: 200,
        body: { schemaVersion: 1, reply: { text: '无法识别当前话题锚点，请在目标话题内发送 `/watch`。' } },
      };
    }
    const priority = /\b(high|p0|urgent)\b/i.test(args) ? 'high' : 'normal';
    const live = findObservedSession({ chatId, rootMessageId: anchor }, lastObserved.sessions);
    const item = upsertWatchedTopic(state, {
      chatId,
      rootMessageId: anchor,
      larkAppId: live?.larkAppId || larkAppId,
      botName: live?.botName || '',
      sessionId: live?.sessionId || '',
      threadId: live?.threadId || null,
      feishuThreadLink: live?.feishuThreadLink || null,
      title: live?.title || `话题 ${anchor.slice(-8)}`,
      priority,
      isWorking: live?.isWorking ?? true,
      turn: live?.turn ?? 'working',
      taskKind: live?.taskKind ?? 'working',
      addedBy: senderOpenId || 'slash',
      source: 'slash',
    });
    state = saveState(state);
    return {
      status: 200,
      body: {
        schemaVersion: 1,
        reply: { card: buildWatchMarkedCard(state, item) },
      },
    };
  }

  if (command === '/unwatch') {
    if (!chatId || !anchor) {
      return {
        status: 200,
        body: { schemaVersion: 1, reply: { text: '无法识别当前话题锚点。' } },
      };
    }
    const topicKey = makeTopicKey({ chatId, rootMessageId: anchor });
    const existed = Boolean(state.watched[topicKey]);
    delete state.watched[topicKey];
    state.ignoredTopics[topicKey] = new Date().toISOString();
    state = saveState(state);
    return {
      status: 200,
      body: {
        schemaVersion: 1,
        reply: { text: existed ? '已取消当前话题的 Watchman 值守标记（不会再被默认打标自动重新加入）。' : '当前话题不在 Watchman 值守清单中（已加入忽略列表）。' },
      },
    };
  }

  if (command === '/watchman') {
    const tokens = args ? args.split(/\s+/) : [];
    const sub = (tokens[0] || 'status').toLowerCase();
    let notice = '';

    if (sub === 'group') {
      const action = (tokens[1] || 'on').toLowerCase();
      if (!chatId || !/^oc_/.test(chatId)) {
        notice = '仅群聊支持设置默认打标，请在目标群内发送 `/watchman group on` 或 `off`。';
      } else if (action === 'off') {
        state.config.autoWatchChatIds = (state.config.autoWatchChatIds ?? []).filter(id => id !== chatId);
        state = saveState(state);
        notice = '已将当前群移出默认打标列表。';
      } else {
        const nextSet = new Set(state.config.autoWatchChatIds ?? []);
        nextSet.add(chatId);
        state.config.autoWatchChatIds = [...nextSet];
        if (state.config.autoWatchMode === 'off') {
          state.config.autoWatchMode = 'groups';
        }
        evaluateTick(state, lastObserved.sessions, Date.now());
        state = saveState(state);
        notice = `已将当前群加入默认打标列表（当前模式：${state.config.autoWatchMode === 'all' ? '全部群' : `指定 ${state.config.autoWatchChatIds.length} 个群`}），新启动的任务会自动纳入值守。`;
      }
    } else if (sub === 'on') {
      const requestedLevel = ALERT_LEVELS.includes(tokens[1]) ? tokens[1] : undefined;
      const exclude = chatId && anchor ? [makeTopicKey({ chatId, rootMessageId: anchor })] : [];
      const snap = enableManualDuty({ level: requestedLevel, autoSnapshot: true, excludeTopicKeys: exclude });
      notice = snap.added.length > 0
        ? `已开启值守，并自动快照了 ${snap.added.length} 个正在运行的任务。`
        : '已开启手动值守。';
    } else if (sub === 'off') {
      disableManualDuty();
      notice = '已关闭手动值守。';
    } else if (sub === 'snap' || sub === 'snapshot') {
      const exclude = chatId && anchor ? [makeTopicKey({ chatId, rootMessageId: anchor })] : [];
      const snap = snapshotWorkingSessions(state, lastObserved.sessions, {
        excludeTopicKeys: exclude,
        source: 'snapshot',
        addedBy: senderOpenId || 'slash',
      });
      state = saveState(state);
      const skipNotes = [];
      if (snap.skippedStale.length) skipNotes.push(`${snap.skippedStale.length} 个超长挂起会话`);
      if (snap.skippedScheduled.length) skipNotes.push(`${snap.skippedScheduled.length} 个定时任务`);
      const skipSuffix = skipNotes.length ? `（已跳过 ${skipNotes.join('、')}）` : '';
      notice = snap.added.length > 0
        ? `已新增快照 ${snap.added.length} 个正在运行的任务${skipSuffix}。`
        : `未发现新的活跃运行中任务${skipSuffix}。`;
    } else if (sub === 'clear') {
      let removed = 0;
      for (const [key, item] of Object.entries(state.watched)) {
        if (item.terminalState) {
          delete state.watched[key];
          removed += 1;
        }
      }
      state = saveState(state);
      notice = `已清理 ${removed} 个已结束的话题标记。`;
    } else if (sub === 'level' && ALERT_LEVELS.includes(tokens[1])) {
      state.config.manualLevel = tokens[1];
      state = saveState(state);
      notice = `已将手动值守提醒级别切换为 ${tokens[1]}。`;
    } else {
      state = saveState(state);
    }

    return {
      status: 200,
      body: {
        schemaVersion: 1,
        reply: { card: buildControlCard(state, { notice }) },
      },
    };
  }

  return {
    status: 200,
    body: { schemaVersion: 1, reply: { text: `未知 Watchman 指令: ${command}` } },
  };
}

async function handleCardAction(reqBody) {
  if (reqBody?.schemaVersion !== 1) {
    return { status: 400, body: { error: 'invalid_schema_version' } };
  }
  if (!reqBody.privileges?.canOperate) {
    return {
      status: 200,
      body: {
        schemaVersion: 1,
        ack: {
          toast: { type: 'error', content: '无权限：仅 Bot 管理员可操作 Watchman 值守控制卡' },
        },
      },
    };
  }

  const actionName = String(reqBody.actionName || '');
  const value = reqBody.action?.value ?? {};
  const operatorOpenId = reqBody.operator?.open_id || '';
  learnDefaultTargets({ larkAppId: reqBody.larkAppId, openId: operatorOpenId });
  await refreshObservation();
  evaluateTick(state, lastObserved.sessions, Date.now(), { onlineBotAppIds: onlineBotAppIdsFrom(lastObserved) });

  let toast = { type: 'success', content: '已更新' };
  let notice = '';

  if (actionName === 'watchman:toggle_duty') {
    const turnOn = value.target ? value.target === 'on' : !state.duty.manualEnabled;
    if (turnOn) {
      const snap = enableManualDuty({ autoSnapshot: true });
      toast = { type: 'success', content: snap.added.length > 0 ? `已开启值守并快照 ${snap.added.length} 个任务` : '已开启手动值守' };
      notice = toast.content;
    } else {
      disableManualDuty();
      toast = { type: 'info', content: '已关闭手动值守' };
      notice = toast.content;
    }
  } else if (actionName === 'watchman:snapshot_working') {
    const snap = snapshotWorkingSessions(state, lastObserved.sessions, {
      source: 'snapshot',
      addedBy: operatorOpenId || 'card',
    });
    state = saveState(state);
    toast = {
      type: 'success',
      content: snap.added.length > 0 ? `新增 ${snap.added.length} 个在跑任务` : '没有新的活跃运行任务',
    };
    notice = toast.content;
  } else if (actionName === 'watchman:set_level' && ALERT_LEVELS.includes(value.level)) {
    state.config.manualLevel = value.level;
    state = saveState(state);
    toast = { type: 'success', content: `提醒级别已切为 ${value.level}` };
    notice = toast.content;
  } else if (actionName === 'watchman:set_mode' && (value.mode === 'all_done' || value.mode === 'batch_n')) {
    state.config.triggerMode = value.mode;
    state = saveState(state);
    toast = { type: 'success', content: value.mode === 'all_done' ? '已切换为全部完成触发' : `已切换为满 ${state.config.batchThreshold} 个触发` };
    notice = toast.content;
  } else if (actionName === 'watchman:unwatch_topic' && typeof value.topicKey === 'string') {
    delete state.watched[value.topicKey];
    state.ignoredTopics[value.topicKey] = new Date().toISOString();
    state = saveState(state);
    toast = { type: 'info', content: '已取消该话题打标' };
    notice = toast.content;
  } else if (actionName === 'watchman:clear_done') {
    let count = 0;
    for (const [k, item] of Object.entries(state.watched)) {
      if (item.terminalState) {
        delete state.watched[k];
        count += 1;
      }
    }
    state = saveState(state);
    toast = { type: 'info', content: `已清理 ${count} 个已结束话题` };
    notice = toast.content;
  } else if (actionName === 'watchman:refresh') {
    state = saveState(state);
    toast = { type: 'info', content: '状态已刷新' };
  }

  return {
    status: 200,
    body: {
      schemaVersion: 1,
      ack: {
        toast,
        card: buildControlCard(state, { notice }),
      },
    },
  };
}

function buildApiStatePayload() {
  const dutyCtx = resolveActiveDuty(state);
  return {
    ok: true,
    pluginId: 'watchman',
    startedAt,
    lastPollAt,
    lastPollError,
    dutyCtx,
    state,
    observed: lastObserved,
  };
}

const server = createServer(async (req, res) => {
  const url = new URL(req.url || '/', `http://${HOST}:${PORT}`);
  const pathname = url.pathname;

  if (req.method === 'GET' && pathname === '/health') {
    const dutyCtx = resolveActiveDuty(state);
    sendJson(res, 200, {
      ok: true,
      pluginId: 'watchman',
      pid: process.pid,
      startedAt,
      dutyActive: dutyCtx.active,
      dutyLabel: dutyCtx.label,
      watchedCount: Object.keys(state.watched).length,
      lastPollAt,
      lastPollError,
    });
    return;
  }

  if (req.method === 'GET' && pathname === '/') {
    res.writeHead(200, { 'content-type': 'text/plain; charset=utf-8' });
    res.end('Watchman service is running.\n');
    return;
  }

  if (!constantTimeTokenMatches(req.headers.authorization, AUTH_TOKEN)) {
    sendJson(res, 401, { ok: false, error: 'unauthorized' });
    return;
  }

  try {
    if (req.method === 'POST' && pathname === COMMANDS_ENDPOINT) {
      const body = await readJsonBody(req);
      const result = await handleSlashCommand(body);
      sendJson(res, result.status, result.body);
      return;
    }

    if (req.method === 'POST' && pathname === CARD_ACTIONS_ENDPOINT) {
      const body = await readJsonBody(req);
      const result = await handleCardAction(body);
      sendJson(res, result.status, result.body);
      return;
    }

    if (req.method === 'GET' && pathname === '/api/state') {
      if (url.searchParams.get('refresh') !== '0') {
        await refreshObservation();
        evaluateTick(state, lastObserved.sessions, Date.now(), { onlineBotAppIds: onlineBotAppIdsFrom(lastObserved) });
        state = saveState(state);
      }
      sendJson(res, 200, buildApiStatePayload());
      return;
    }

    if (req.method === 'POST' && pathname === '/api/duty') {
      const body = await readJsonBody(req);
      await refreshObservation();
      if (body.enabled) {
        const snap = enableManualDuty({
          level: body.level,
          autoSnapshot: body.autoSnapshot !== false,
        });
        sendJson(res, 200, { ...buildApiStatePayload(), snapshotAdded: snap.added.length });
      } else {
        disableManualDuty();
        sendJson(res, 200, buildApiStatePayload());
      }
      return;
    }

    if (req.method === 'POST' && pathname === '/api/snapshot') {
      await refreshObservation();
      const snap = snapshotWorkingSessions(state, lastObserved.sessions, {
        source: 'dashboard-snapshot',
        addedBy: 'dashboard',
      });
      state = saveState(state);
      sendJson(res, 200, {
        ...buildApiStatePayload(),
        addedCount: snap.added.length,
        skippedStaleCount: snap.skippedStale.length,
        skippedScheduledCount: snap.skippedScheduled.length,
      });
      return;
    }

    if (req.method === 'POST' && pathname === '/api/watch') {
      const body = await readJsonBody(req);
      const action = body.action || 'add';
      if (action === 'remove') {
        if (typeof body.topicKey === 'string') {
          delete state.watched[body.topicKey];
          state.ignoredTopics[body.topicKey] = new Date().toISOString();
        }
      } else if (action === 'clear_done') {
        for (const [k, item] of Object.entries(state.watched)) {
          if (item.terminalState) delete state.watched[k];
        }
      } else if (action === 'priority' && typeof body.topicKey === 'string' && state.watched[body.topicKey]) {
        state.watched[body.topicKey].priority = body.priority === 'high' ? 'high' : 'normal';
      } else {
        await refreshObservation();
        const live = lastObserved.sessions.find(
          s => (body.sessionId && s.sessionId === body.sessionId) || (body.topicKey && s.topicKey === body.topicKey),
        );
        upsertWatchedTopic(state, {
          sessionId: live?.sessionId || body.sessionId || '',
          chatId: live?.chatId || body.chatId || '',
          rootMessageId: live?.rootMessageId || body.rootMessageId || '',
          larkAppId: live?.larkAppId || body.larkAppId || '',
          botName: live?.botName || body.botName || '',
          threadId: live?.threadId || null,
          feishuThreadLink: live?.feishuThreadLink || null,
          title: body.title || live?.title || '手动标记话题',
          priority: body.priority === 'high' ? 'high' : 'normal',
          isWorking: live?.isWorking ?? true,
          isStaleWorking: Boolean(live?.isStaleWorking),
          elapsedSeconds: live?.elapsedSeconds ?? null,
          turn: live?.turn ?? 'unknown',
          taskKind: live?.taskKind ?? 'unknown',
          source: 'dashboard',
          addedBy: 'dashboard',
        });
      }
      state = saveState(state);
      sendJson(res, 200, buildApiStatePayload());
      return;
    }

    if (req.method === 'PUT' && pathname === '/api/config') {
      const body = await readJsonBody(req);
      const prevSchedules = new Map((state.config.schedules ?? []).map(s => [s.id, s]));
      state.config = mergeConfig(state.config, body);
      const nowMs = Date.now();
      const nowIso = new Date(nowMs).toISOString();
      if (!state.duty.windowActivatedAt) state.duty.windowActivatedAt = {};
      for (const sched of state.config.schedules ?? []) {
        const prev = prevSchedules.get(sched.id);
        const justEnabled = sched.enabled && (!prev || !prev.enabled || prev.start !== sched.start || prev.end !== sched.end);
        if (justEnabled) {
          const match = isScheduleWindowActive(sched, nowMs);
          if (match) {
            state.duty.windowActivatedAt[match.windowKey] = nowIso;
          }
        }
      }
      await refreshObservation();
      evaluateTick(state, lastObserved.sessions, nowMs, { onlineBotAppIds: onlineBotAppIdsFrom(lastObserved) });
      state = saveState(state);
      scheduleNextPoll();
      sendJson(res, 200, buildApiStatePayload());
      return;
    }

    if (req.method === 'POST' && pathname === '/api/poll') {
      const pollResult = await runPollCycle();
      sendJson(res, 200, { ...buildApiStatePayload(), pollResult });
      return;
    }

    if (req.method === 'POST' && pathname === '/api/test-notify') {
      const body = await readJsonBody(req);
      const level = ALERT_LEVELS.includes(body.level) ? body.level : 'summary';
      const dutyCtx = resolveActiveDuty(state);
      const sampleItem = Object.values(state.watched)[0] || {
        topicKey: 'test:sample',
        title: 'Watchman 端到端测试任务',
        botName: 'Watchman',
        larkAppId: state.config.notifyBotAppId,
        terminalState: 'completed',
        terminalDetail: '这是一条来自 Watchman 的提醒链路测试',
        feishuThreadLink: null,
      };
      const result = await dispatchNotification({
        state,
        dutyCtx,
        reason: 'manual_test',
        level,
        itemsToNotify: [sampleItem],
        allTracked: [sampleItem],
      });
      appendHistory(state, {
        reason: 'manual_test',
        level,
        source: 'test',
        windowKey: null,
        itemCount: 1,
        items: [{
          topicKey: sampleItem.topicKey,
          title: sampleItem.title,
          botName: sampleItem.botName,
          larkAppId: sampleItem.larkAppId || '',
          chatId: sampleItem.chatId || '',
          feishuThreadLink: sampleItem.feishuThreadLink || null,
          terminalState: sampleItem.terminalState,
          terminalDetail: sampleItem.terminalDetail || sampleItem.previewBotText || null,
        }],
        ok: Boolean(result?.ok),
        method: result?.method || 'unknown',
        error: result?.error || null,
      });
      state = saveState(state);
      sendJson(res, 200, { ok: Boolean(result?.ok), result, ...buildApiStatePayload() });
      return;
    }

    sendJson(res, 404, { ok: false, error: 'not_found' });
  } catch (err) {
    const status = Number.isInteger(err?.status) ? err.status : 500;
    sendJson(res, status, { ok: false, error: err?.message || 'internal_error' });
  }
});

server.listen(PORT, HOST, () => {
  void refreshObservation().finally(() => scheduleNextPoll());
});

function shutdown() {
  if (pollTimer) clearTimeout(pollTimer);
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(0), 1000).unref();
}

process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
