import { makeTopicKey } from './store.js';
import { isWeakTitle } from './observe.js';

const AUTO_TAGGED_SOURCES = new Set(['auto-watch', 'auto-snapshot', 'schedule-snapshot']);

function shouldSkipAutoTagging(session) {
  return Boolean(session?.isScheduled || session?.isSilentScheduleTurn);
}

function parseHHMM(hhmm) {
  if (typeof hhmm !== 'string') return null;
  const match = /^([01]\d|2[0-3]):([0-5]\d)$/.exec(hhmm.trim());
  if (!match) return null;
  return Number(match[1]) * 60 + Number(match[2]);
}

function localDateKey(date) {
  const y = date.getFullYear();
  const m = String(date.getMonth() + 1).padStart(2, '0');
  const d = String(date.getDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}

export function computeNextDeadlineIso(deadlineHHMM, nowMs = Date.now()) {
  const targetMins = parseHHMM(deadlineHHMM);
  if (targetMins === null) return null;
  const now = new Date(nowMs);
  const currentMins = now.getHours() * 60 + now.getMinutes();
  const target = new Date(nowMs);
  target.setHours(Math.floor(targetMins / 60), targetMins % 60, 0, 0);
  if (targetMins <= currentMins) {
    target.setDate(target.getDate() + 1);
  }
  return target.toISOString();
}

export function isScheduleWindowActive(schedule, nowMs = Date.now()) {
  if (!schedule?.enabled) return null;
  const startMins = parseHHMM(schedule.start);
  const endMins = parseHHMM(schedule.end);
  if (startMins === null || endMins === null) return null;

  const now = new Date(nowMs);
  const day = now.getDay();
  const nowMins = now.getHours() * 60 + now.getMinutes();
  const days = Array.isArray(schedule.days) ? schedule.days : [0, 1, 2, 3, 4, 5, 6];

  // Full 24h window when start === end (e.g. 00:00 -> 00:00)
  if (startMins === endMins) {
    if (!days.includes(day)) return null;
    return {
      windowKey: `${schedule.id}:${localDateKey(now)}`,
      schedule,
      isAllDay: true,
    };
  }

  if (startMins < endMins) {
    if (!days.includes(day)) return null;
    if (nowMins >= startMins && nowMins < endMins) {
      return {
        windowKey: `${schedule.id}:${localDateKey(now)}`,
        schedule,
        isAllDay: false,
      };
    }
    return null;
  }

  // Overnight window (e.g., 23:30 -> 08:00)
  if (nowMins >= startMins) {
    if (!days.includes(day)) return null;
    return {
      windowKey: `${schedule.id}:${localDateKey(now)}`,
      schedule,
      isAllDay: false,
    };
  }
  if (nowMins < endMins) {
    const yesterday = new Date(nowMs - 24 * 3600 * 1000);
    if (!days.includes(yesterday.getDay())) return null;
    return {
      windowKey: `${schedule.id}:${localDateKey(yesterday)}`,
      schedule,
      isAllDay: false,
    };
  }
  return null;
}

export function resolveActiveDuty(state, nowMs = Date.now()) {
  const { config, duty } = state;

  if (duty.manualEnabled) {
    const deadlineMs = duty.manualDeadlineAt ? Date.parse(duty.manualDeadlineAt) : NaN;
    const deadlineReached = Number.isFinite(deadlineMs) && nowMs >= deadlineMs;
    return {
      active: true,
      source: 'manual',
      label: '手动值守中',
      windowKey: 'manual',
      activatedAt: duty.manualEnabledAt || null,
      level: config.manualLevel || 'phone',
      maxAlerts: config.autoDisableAfterAlert ? 1 : config.maxAlertsPerWindow,
      alertsSent: duty.manualAlertsSent ?? 0,
      autoDisableAfterAlert: Boolean(config.autoDisableAfterAlert),
      autoSnapshot: false,
      deadlineReached,
    };
  }

  for (const sched of config.schedules ?? []) {
    const match = isScheduleWindowActive(sched, nowMs);
    if (match) {
      const rangeText = match.isAllDay ? '全天 24h' : `${sched.start}-${sched.end}`;
      return {
        active: true,
        source: 'schedule',
        label: `定时窗口: ${sched.name} (${rangeText})`,
        windowKey: match.windowKey,
        scheduleId: sched.id,
        activatedAt: duty.windowActivatedAt?.[match.windowKey] || null,
        level: sched.level || 'phone',
        maxAlerts: sched.maxAlerts ?? config.maxAlertsPerWindow,
        alertsSent: duty.windowAlerts?.[match.windowKey] ?? 0,
        autoDisableAfterAlert: false,
        autoSnapshot: Boolean(sched.autoSnapshot),
        deadlineReached: false,
      };
    }
  }

  return {
    active: false,
    source: 'idle',
    label: '待机（未开启值守）',
    windowKey: null,
    activatedAt: null,
    level: config.manualLevel || 'phone',
    maxAlerts: config.maxAlertsPerWindow,
    alertsSent: 0,
    autoDisableAfterAlert: Boolean(config.autoDisableAfterAlert),
    autoSnapshot: false,
    deadlineReached: false,
  };
}

export function isBotAllowed(larkAppId, config) {
  if (!Array.isArray(config?.monitoredBots) || config.monitoredBots.length === 0) return true;
  return config.monitoredBots.includes(larkAppId);
}

export function findObservedSession(watchedItem, observedSessions) {
  if (!Array.isArray(observedSessions)) return null;
  if (watchedItem.sessionId) {
    const byId = observedSessions.find(s => s.sessionId === watchedItem.sessionId);
    if (byId) return byId;
  }
  if (watchedItem.chatId && watchedItem.rootMessageId) {
    const byTopic = observedSessions.find(
      s => s.chatId === watchedItem.chatId && s.rootMessageId === watchedItem.rootMessageId,
    );
    if (byTopic) return byTopic;
  }
  return null;
}

export function classifyTerminalState(session) {
  if (!session) return null;
  if (session.closed || session.liveness === 'closed' || session.taskKind === 'closed') {
    return { state: 'closed', detail: '会话已关闭' };
  }
  if (session.taskKind === 'needs_you') {
    const reason = session.taskReason || 'needs_you';
    const detail = session.taskDetail || `需要人工处理 (${reason})`;
    return { state: 'needs_you', detail };
  }
  if (session.turn === 'interrupted' || session.turn === 'stalled' || session.turn === 'limited') {
    return { state: 'interrupted', detail: session.taskDetail || `会话状态: ${session.turn}` };
  }
  if (!session.isWorking && (session.turn === 'idle' || session.taskKind === 'delivered' || session.taskKind === 'idle' || session.taskKind === 'unfinished')) {
    return {
      state: 'completed',
      detail: session.taskSummary || session.previewBotText || (session.taskKind === 'unfinished' ? '已停止运行（仍有未完成 TODO）' : '已进入空闲/完成态'),
    };
  }
  return null;
}

export function snapshotWorkingSessions(state, observedSessions, options = {}) {
  const nowIso = new Date(options.nowMs ?? Date.now()).toISOString();
  const added = [];
  const skippedStale = [];
  const skippedScheduled = [];
  const excludeTopicKeys = new Set(options.excludeTopicKeys ?? []);

  for (const s of observedSessions) {
    if (!isBotAllowed(s.larkAppId, state.config)) continue;
    if (!s.isWorking) continue;
    if (excludeTopicKeys.has(s.topicKey)) continue;
    if (shouldSkipAutoTagging(s)) {
      skippedScheduled.push(s);
      continue;
    }
    if (s.isStaleWorking) {
      skippedStale.push(s);
      continue;
    }
    if (state.watched[s.topicKey]) continue;

    const entry = {
      topicKey: s.topicKey,
      sessionId: s.sessionId,
      larkAppId: s.larkAppId,
      botName: s.botName,
      chatId: s.chatId,
      rootMessageId: s.rootMessageId,
      threadId: s.threadId,
      feishuThreadLink: s.feishuThreadLink,
      title: s.title,
      priority: 'normal',
      addedAt: nowIso,
      addedBy: options.addedBy ?? 'snapshot',
      source: options.source ?? 'snapshot',
      everSeenWorking: true,
      lastTurn: s.turn,
      lastTaskKind: s.taskKind,
      nonWorkingStreak: 0,
      terminalState: null,
      terminalAt: null,
      terminalDetail: null,
      notifiedAt: null,
    };
    state.watched[s.topicKey] = entry;
    added.push(entry);
  }

  return { added, skippedStale, skippedScheduled };
}

export function applyAutoWatch(state, observedSessions, nowMs = Date.now()) {
  const mode = state.config?.autoWatchMode || 'off';
  if (mode === 'off' || !Array.isArray(observedSessions)) return [];

  const allowedChats = new Set(state.config?.autoWatchChatIds ?? []);
  const ignored = state.ignoredTopics ?? {};
  const nowIso = new Date(nowMs).toISOString();
  const added = [];

  for (const s of observedSessions) {
    if (!s.isWorking || s.isStaleWorking) continue;
    if (shouldSkipAutoTagging(s)) continue;
    if (!isBotAllowed(s.larkAppId, state.config)) continue;
    if (mode === 'groups' && (!s.chatId || !allowedChats.has(s.chatId))) continue;
    if (state.watched[s.topicKey]) continue;
    if (ignored[s.topicKey]) continue;

    const entry = {
      topicKey: s.topicKey,
      sessionId: s.sessionId,
      larkAppId: s.larkAppId,
      botName: s.botName,
      chatId: s.chatId,
      rootMessageId: s.rootMessageId,
      threadId: s.threadId,
      feishuThreadLink: s.feishuThreadLink,
      title: s.title,
      previewUserText: s.previewUserText ?? null,
      previewBotText: s.previewBotText ?? null,
      priority: 'normal',
      addedAt: nowIso,
      addedBy: mode === 'groups' ? 'auto-group' : 'auto-all',
      source: 'auto-watch',
      everSeenWorking: true,
      lastTurn: s.turn,
      lastTaskKind: s.taskKind,
      nonWorkingStreak: 0,
      terminalState: null,
      terminalAt: null,
      terminalDetail: null,
      notifiedAt: null,
    };
    state.watched[s.topicKey] = entry;
    added.push(entry);
  }
  return added;
}

export function evaluateTick(state, observedSessions, nowMs = Date.now(), options = {}) {
  const dutyCtx = resolveActiveDuty(state, nowMs);
  const nowIso = new Date(nowMs).toISOString();
  const debounce = Math.max(1, state.config.debouncePolls ?? 2);
  const onlineBotAppIds = options.onlineBotAppIds instanceof Set
    ? options.onlineBotAppIds
    : Array.isArray(options.onlineBotAppIds)
      ? new Set(options.onlineBotAppIds)
      : null;

  // Continuous default auto-tagging for newly started working sessions (per-group or global)
  applyAutoWatch(state, observedSessions, nowMs);

  // Record the exact timestamp when the current duty window activated so pre-existing
  // historical completions from before this window do not burst-fire as false alerts.
  if (dutyCtx.active) {
    if (dutyCtx.source === 'manual') {
      if (!state.duty.manualEnabledAt) state.duty.manualEnabledAt = nowIso;
      dutyCtx.activatedAt = state.duty.manualEnabledAt;
    } else if (dutyCtx.source === 'schedule' && dutyCtx.windowKey) {
      if (!state.duty.windowActivatedAt) state.duty.windowActivatedAt = {};
      if (!state.duty.windowActivatedAt[dutyCtx.windowKey]) {
        state.duty.windowActivatedAt[dutyCtx.windowKey] = nowIso;
      }
      dutyCtx.activatedAt = state.duty.windowActivatedAt[dutyCtx.windowKey];
    }
  }

  // If a scheduled window with autoSnapshot just became active and has no watched items yet
  if (
    dutyCtx.active
    && dutyCtx.source === 'schedule'
    && dutyCtx.autoSnapshot
    && !state.duty.windowSnapshots?.[dutyCtx.windowKey]
  ) {
    state.duty.windowSnapshots[dutyCtx.windowKey] = nowIso;
    if (Object.keys(state.watched).length === 0) {
      snapshotWorkingSessions(state, observedSessions, {
        nowMs,
        source: 'schedule-snapshot',
        addedBy: dutyCtx.scheduleId,
      });
    }
  }

  const keysToRemove = [];

  // Always update tracked metadata/transitions so UI & /watchman status stay fresh
  for (const item of Object.values(state.watched)) {
    const live = findObservedSession(item, observedSessions);
    if (live) {
      // Automatically prune previously auto-tagged scheduled tasks (preserve explicit manual /watch or dashboard tags)
      if (live.isScheduled && AUTO_TAGGED_SOURCES.has(item.source)) {
        keysToRemove.push(item.topicKey);
        continue;
      }
      item.sessionId = live.sessionId || item.sessionId;
      item.larkAppId = live.larkAppId || item.larkAppId;
      item.botName = live.botName || item.botName;
      item.threadId = live.threadId || item.threadId;
      item.feishuThreadLink = live.feishuThreadLink || item.feishuThreadLink;
      if (live.previewUserText) item.previewUserText = live.previewUserText;
      if (live.previewBotText) item.previewBotText = live.previewBotText;
      const isFallbackTitle = isWeakTitle(item.title, live.botName || item.botName);
      if (live.title && (live.hasRichTitle || isFallbackTitle)) {
        item.title = live.title;
      }
      item.lastTurn = live.turn;
      item.lastTaskKind = live.taskKind;
      item.isStaleWorking = Boolean(live.isStaleWorking);
      item.elapsedSeconds = Number.isFinite(live.elapsedSeconds) ? live.elapsedSeconds : null;
      item.missingStreak = 0;

      if (live.closed || live.liveness === 'closed' || live.taskKind === 'closed') {
        const needsFinalAlert = dutyCtx.active && item.everSeenWorking && !item.notifiedAt;
        if (needsFinalAlert) {
          item.terminalState = 'closed';
          item.terminalAt = item.terminalAt || nowIso;
          item.terminalDetail = '会话已关闭';
        } else {
          keysToRemove.push(item.topicKey);
        }
        continue;
      }

      if (live.isWorking) {
        item.everSeenWorking = true;
        item.nonWorkingStreak = 0;
        // If a previously completed topic started a new turn, track it again!
        if (item.terminalState) {
          item.terminalState = null;
          item.terminalAt = null;
          item.terminalDetail = null;
          item.notifiedAt = null;
        }
      } else {
        const terminal = classifyTerminalState(live);
        if (terminal) {
          // Urgent attention states (`needs_you` / `interrupted`) trigger immediately without waiting for debounce
          const immediate = terminal.state === 'needs_you' || terminal.state === 'interrupted';
          // If a user tagged an already-idle topic that has not started a new turn yet,
          // keep it waiting instead of falsely firing a `completed` alert.
          if (terminal.state === 'completed' && !item.everSeenWorking) {
            item.nonWorkingStreak = 0;
            continue;
          }
          item.nonWorkingStreak = (item.nonWorkingStreak ?? 0) + 1;
          if (immediate || item.nonWorkingStreak >= debounce) {
            if (!item.terminalState) {
              item.terminalState = terminal.state;
              item.terminalAt = nowIso;
            } else if (immediate && item.terminalState !== terminal.state) {
              item.terminalState = terminal.state;
              item.terminalAt = nowIso;
              item.notifiedAt = null;
            }
            item.terminalDetail = terminal.detail;
          }
        }
      }
    } else {
      // Only treat a missing session as closed when its daemon was confirmed online
      const daemonConfirmedOnline = onlineBotAppIds === null
        ? true
        : (!item.larkAppId || onlineBotAppIds.has(item.larkAppId));
      if (!daemonConfirmedOnline) continue;

      item.missingStreak = (item.missingStreak ?? 0) + 1;
      // Already-notified sessions can be pruned right away once missing from active list;
      // others wait for debouncePolls to guard against transient glitches.
      const pruneImmediately = Boolean(item.notifiedAt);
      if (pruneImmediately || item.missingStreak >= debounce) {
        const needsFinalAlert = dutyCtx.active && item.everSeenWorking && !item.notifiedAt && item.terminalState !== 'completed';
        if (needsFinalAlert) {
          item.lastTurn = 'closed';
          item.lastTaskKind = 'closed';
          item.isStaleWorking = false;
          item.terminalState = 'closed';
          item.terminalAt = item.terminalAt || nowIso;
          item.terminalDetail = '会话已关闭或离开活跃列表';
        } else {
          keysToRemove.push(item.topicKey);
        }
      }
    }
  }

  for (const key of keysToRemove) {
    delete state.watched[key];
  }

  const watchedEntries = Object.values(state.watched);

  if (!dutyCtx.active) {
    return { dutyCtx, shouldAlert: false, reason: 'duty_inactive', itemsToNotify: [] };
  }

  // maxAlerts === 0 means unlimited alerts within this window
  if (dutyCtx.maxAlerts > 0 && dutyCtx.alertsSent >= dutyCtx.maxAlerts) {
    return { dutyCtx, shouldAlert: false, reason: 'max_alerts_reached', itemsToNotify: [] };
  }

  const monitoredItems = watchedEntries.filter(item => !item.larkAppId || isBotAllowed(item.larkAppId, state.config));
  const activatedAtMs = dutyCtx.activatedAt ? Date.parse(dutyCtx.activatedAt) : NaN;
  const isEligibleForWindow = (item) => {
    if (!item.terminalState || item.notifiedAt) return false;
    if (Number.isFinite(activatedAtMs) && item.terminalAt) {
      const termMs = Date.parse(item.terminalAt);
      if (Number.isFinite(termMs) && termMs < activatedAtMs) return false;
    }
    return true;
  };

  // Deadline conclusion for manual duty
  if (dutyCtx.deadlineReached) {
    const unnotified = monitoredItems.filter(isEligibleForWindow);
    state.duty.manualEnabled = false;
    state.duty.manualDeadlineAt = null;
    if (unnotified.length > 0 || monitoredItems.length > 0) {
      return {
        dutyCtx,
        shouldAlert: true,
        reason: 'deadline_reached',
        level: dutyCtx.level,
        itemsToNotify: unnotified.length > 0 ? unnotified : monitoredItems,
        allTracked: monitoredItems,
      };
    }
    return { dutyCtx, shouldAlert: false, reason: 'deadline_empty', itemsToNotify: [] };
  }

  if (monitoredItems.length === 0) {
    return { dutyCtx, shouldAlert: false, reason: 'no_watched_items', itemsToNotify: [] };
  }

  const unnotifiedTerminal = monitoredItems.filter(isEligibleForWindow);
  if (unnotifiedTerminal.length === 0) {
    return { dutyCtx, shouldAlert: false, reason: 'none_finished', itemsToNotify: [] };
  }

  const stillWorking = monitoredItems.filter(item => !item.terminalState && item.everSeenWorking);
  const urgentBlocked = unnotifiedTerminal.filter(
    item => item.terminalState === 'needs_you' || item.terminalState === 'interrupted',
  );

  // Determine effective alert level (high-priority item escalates to phone if lower)
  const hasHighPriority = unnotifiedTerminal.some(item => item.priority === 'high');
  const effectiveLevel = hasHighPriority && dutyCtx.level === 'summary' ? 'app' : dutyCtx.level;

  if (state.config.alertOnNeedsYou && urgentBlocked.length > 0) {
    return {
      dutyCtx,
      shouldAlert: true,
      reason: 'needs_you_early',
      level: effectiveLevel,
      itemsToNotify: unnotifiedTerminal,
      allTracked: monitoredItems,
    };
  }

  const mode = state.config.triggerMode || 'all_done';
  if (mode === 'batch_n') {
    const threshold = Math.max(1, state.config.batchThreshold ?? 5);
    if (unnotifiedTerminal.length >= threshold || stillWorking.length === 0) {
      return {
        dutyCtx,
        shouldAlert: true,
        reason: stillWorking.length === 0 ? 'all_done' : 'batch_threshold_reached',
        level: effectiveLevel,
        itemsToNotify: unnotifiedTerminal,
        allTracked: monitoredItems,
      };
    }
    return { dutyCtx, shouldAlert: false, reason: 'batch_waiting', itemsToNotify: [] };
  }

  // Default: all_done
  if (stillWorking.length === 0) {
    return {
      dutyCtx,
      shouldAlert: true,
      reason: 'all_done',
      level: effectiveLevel,
      itemsToNotify: unnotifiedTerminal,
      allTracked: monitoredItems,
    };
  }

  return { dutyCtx, shouldAlert: false, reason: 'still_working', itemsToNotify: [] };
}

export function upsertWatchedTopic(state, params) {
  const topicKey = makeTopicKey(params);
  const existing = state.watched[topicKey];
  const nowIso = new Date().toISOString();
  const entry = {
    topicKey,
    sessionId: params.sessionId ?? existing?.sessionId ?? '',
    larkAppId: params.larkAppId ?? existing?.larkAppId ?? '',
    botName: params.botName ?? existing?.botName ?? '',
    chatId: params.chatId ?? existing?.chatId ?? '',
    rootMessageId: params.rootMessageId ?? existing?.rootMessageId ?? '',
    threadId: params.threadId ?? existing?.threadId ?? null,
    feishuThreadLink: params.feishuThreadLink ?? existing?.feishuThreadLink ?? null,
    title: params.title ?? existing?.title ?? `话题 ${String(params.rootMessageId || params.sessionId || '').slice(-8)}`,
    priority: params.priority === 'high' ? 'high' : (existing?.priority ?? 'normal'),
    addedAt: existing?.addedAt ?? nowIso,
    addedBy: params.addedBy ?? existing?.addedBy ?? 'user',
    source: params.source ?? existing?.source ?? 'slash',
    everSeenWorking: existing?.everSeenWorking ?? Boolean(params.isWorking),
    lastTurn: params.turn ?? existing?.lastTurn ?? 'unknown',
    lastTaskKind: params.taskKind ?? existing?.lastTaskKind ?? 'unknown',
    isStaleWorking: params.isStaleWorking ?? existing?.isStaleWorking ?? false,
    elapsedSeconds: params.elapsedSeconds ?? existing?.elapsedSeconds ?? null,
    nonWorkingStreak: existing?.nonWorkingStreak ?? 0,
    terminalState: existing?.terminalState ?? null,
    terminalAt: existing?.terminalAt ?? null,
    terminalDetail: existing?.terminalDetail ?? null,
    notifiedAt: existing?.notifiedAt ?? null,
  };
  if (state.ignoredTopics && state.ignoredTopics[topicKey]) {
    delete state.ignoredTopics[topicKey];
  }
  state.watched[topicKey] = entry;
  return entry;
}
