import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  writeFileSync,
} from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';

export const ALERT_LEVELS = Object.freeze(['summary', 'app', 'sms', 'phone']);
export const TRIGGER_MODES = Object.freeze(['all_done', 'batch_n']);
export const AUTO_WATCH_MODES = Object.freeze(['off', 'groups', 'all']);

export function resolvePluginHome() {
  if (process.env.BOTMUX_PLUGIN_HOME?.trim()) {
    return process.env.BOTMUX_PLUGIN_HOME.trim();
  }
  return join(homedir(), '.botmux', 'plugins', 'watchman');
}

export function resolveStatePath(pluginHome = resolvePluginHome()) {
  return join(pluginHome, 'watchman-state.json');
}

export function createDefaultSchedules() {
  return [
    {
      id: 'night-default',
      name: '夜间值守',
      enabled: false,
      days: [0, 1, 2, 3, 4, 5, 6],
      start: '23:30',
      end: '08:00',
      level: 'phone',
      autoSnapshot: false,
      maxAlerts: 1,
    },
    {
      id: 'lunch-default',
      name: '工作日午休',
      enabled: false,
      days: [1, 2, 3, 4, 5],
      start: '12:00',
      end: '14:00',
      level: 'app',
      autoSnapshot: false,
      maxAlerts: 1,
    },
  ];
}

export function createDefaultConfig() {
  return {
    notifyBotAppId: '',
    notifyUserOpenId: '',
    notifyChatId: '',
    pollIntervalSec: 30,
    debouncePolls: 2,
    staleWorkingHours: 6,
    monitoredBots: [],
    triggerMode: 'all_done',
    batchThreshold: 5,
    alertOnNeedsYou: true,
    manualLevel: 'phone',
    autoDisableAfterAlert: true,
    maxAlertsPerWindow: 2,
    autoRecallBuzzSec: 90,
    deadlineTime: '08:00',
    autoSnapshotOnEmptyWatch: true,
    autoWatchMode: 'off',
    autoWatchChatIds: [],
    autoCleanNotified: false,
    schedules: createDefaultSchedules(),
  };
}

export function createDefaultState() {
  return {
    schemaVersion: 1,
    updatedAt: new Date().toISOString(),
    config: createDefaultConfig(),
    duty: {
      manualEnabled: false,
      manualEnabledAt: null,
      manualDeadlineAt: null,
      manualAlertsSent: 0,
      windowAlerts: {},
      windowSnapshots: {},
      windowActivatedAt: {},
    },
    watched: {},
    ignoredTopics: {},
    history: [],
    processedEvents: [],
  };
}

function clampInt(value, fallback, min, max) {
  const num = Number(value);
  if (!Number.isFinite(num)) return fallback;
  return Math.min(max, Math.max(min, Math.round(num)));
}

function sanitizeTimeHHMM(value, fallback) {
  if (typeof value !== 'string') return fallback;
  const trimmed = value.trim();
  if (/^([01]\d|2[0-3]):[0-5]\d$/.test(trimmed)) return trimmed;
  return fallback;
}

export function sanitizeSchedule(raw, index = 0) {
  const fallback = createDefaultSchedules()[0];
  const id = typeof raw?.id === 'string' && /^[a-z0-9][a-z0-9_-]{0,47}$/i.test(raw.id.trim())
    ? raw.id.trim()
    : `window-${index + 1}`;
  const name = typeof raw?.name === 'string' && raw.name.trim()
    ? raw.name.trim().slice(0, 48)
    : `时段 ${index + 1}`;
  const rawDays = Array.isArray(raw?.days) ? raw.days : [0, 1, 2, 3, 4, 5, 6];
  const days = [...new Set(rawDays.map(Number).filter(d => Number.isInteger(d) && d >= 0 && d <= 6))].sort((a, b) => a - b);
  const level = ALERT_LEVELS.includes(raw?.level) ? raw.level : 'phone';
  return {
    id,
    name,
    enabled: Boolean(raw?.enabled),
    days: days.length > 0 ? days : [0, 1, 2, 3, 4, 5, 6],
    start: sanitizeTimeHHMM(raw?.start, fallback.start),
    end: sanitizeTimeHHMM(raw?.end, fallback.end),
    level,
    autoSnapshot: Boolean(raw?.autoSnapshot),
    maxAlerts: clampInt(raw?.maxAlerts, 1, 0, 100),
  };
}

export function mergeConfig(base, patch = {}) {
  const defaults = createDefaultConfig();
  const src = { ...defaults, ...(base ?? {}), ...(patch ?? {}) };
  const monitoredBots = Array.isArray(src.monitoredBots)
    ? [...new Set(src.monitoredBots.filter(x => typeof x === 'string' && x.trim()).map(x => x.trim()))]
    : [];
  const autoWatchChatIds = Array.isArray(src.autoWatchChatIds)
    ? [...new Set(src.autoWatchChatIds.filter(x => typeof x === 'string' && /^oc_[A-Za-z0-9_-]+$/.test(x.trim())).map(x => x.trim()))]
    : [];
  const schedules = Array.isArray(src.schedules)
    ? src.schedules.slice(0, 12).map((item, idx) => sanitizeSchedule(item, idx))
    : createDefaultSchedules();

  return {
    notifyBotAppId: typeof src.notifyBotAppId === 'string' ? src.notifyBotAppId.trim() : '',
    notifyUserOpenId: typeof src.notifyUserOpenId === 'string' ? src.notifyUserOpenId.trim() : '',
    notifyChatId: typeof src.notifyChatId === 'string' ? src.notifyChatId.trim() : '',
    pollIntervalSec: clampInt(src.pollIntervalSec, defaults.pollIntervalSec, 10, 600),
    debouncePolls: clampInt(src.debouncePolls, defaults.debouncePolls, 1, 10),
    staleWorkingHours: clampInt(src.staleWorkingHours, defaults.staleWorkingHours, 1, 72),
    monitoredBots,
    triggerMode: TRIGGER_MODES.includes(src.triggerMode) ? src.triggerMode : 'all_done',
    batchThreshold: clampInt(src.batchThreshold, defaults.batchThreshold, 1, 50),
    alertOnNeedsYou: Boolean(src.alertOnNeedsYou),
    manualLevel: ALERT_LEVELS.includes(src.manualLevel) ? src.manualLevel : 'phone',
    autoDisableAfterAlert: Boolean(src.autoDisableAfterAlert),
    maxAlertsPerWindow: clampInt(src.maxAlertsPerWindow, defaults.maxAlertsPerWindow, 0, 100),
    autoRecallBuzzSec: clampInt(src.autoRecallBuzzSec, defaults.autoRecallBuzzSec, 0, 300),
    deadlineTime: src.deadlineTime === '' ? '' : sanitizeTimeHHMM(src.deadlineTime, defaults.deadlineTime),
    autoSnapshotOnEmptyWatch: Boolean(src.autoSnapshotOnEmptyWatch),
    autoWatchMode: AUTO_WATCH_MODES.includes(src.autoWatchMode) ? src.autoWatchMode : 'off',
    autoWatchChatIds,
    autoCleanNotified: Boolean(src.autoCleanNotified),
    schedules,
  };
}

export function normalizeState(raw) {
  const defaults = createDefaultState();
  if (!raw || typeof raw !== 'object') return defaults;
  const rawIgnored = raw.ignoredTopics && typeof raw.ignoredTopics === 'object' ? raw.ignoredTopics : {};
  const ignoredEntries = Object.entries(rawIgnored).slice(-300);
  return {
    schemaVersion: 1,
    updatedAt: typeof raw.updatedAt === 'string' ? raw.updatedAt : defaults.updatedAt,
    config: mergeConfig(defaults.config, raw.config),
    duty: {
      manualEnabled: Boolean(raw.duty?.manualEnabled),
      manualEnabledAt: typeof raw.duty?.manualEnabledAt === 'string' ? raw.duty.manualEnabledAt : null,
      manualDeadlineAt: typeof raw.duty?.manualDeadlineAt === 'string' ? raw.duty.manualDeadlineAt : null,
      manualAlertsSent: clampInt(raw.duty?.manualAlertsSent, 0, 0, 1000),
      windowAlerts: raw.duty?.windowAlerts && typeof raw.duty.windowAlerts === 'object' ? { ...raw.duty.windowAlerts } : {},
      windowSnapshots: raw.duty?.windowSnapshots && typeof raw.duty.windowSnapshots === 'object' ? { ...raw.duty.windowSnapshots } : {},
      windowActivatedAt: raw.duty?.windowActivatedAt && typeof raw.duty.windowActivatedAt === 'object' ? { ...raw.duty.windowActivatedAt } : {},
    },
    watched: raw.watched && typeof raw.watched === 'object' ? { ...raw.watched } : {},
    ignoredTopics: Object.fromEntries(ignoredEntries),
    history: Array.isArray(raw.history) ? raw.history.slice(0, 50) : [],
    processedEvents: Array.isArray(raw.processedEvents) ? raw.processedEvents.slice(-200) : [],
  };
}

export function loadState(statePath = resolveStatePath()) {
  if (!existsSync(statePath)) return createDefaultState();
  try {
    const parsed = JSON.parse(readFileSync(statePath, 'utf-8'));
    return normalizeState(parsed);
  } catch {
    return createDefaultState();
  }
}

export function saveState(state, statePath = resolveStatePath()) {
  const normalized = normalizeState(state);
  normalized.updatedAt = new Date().toISOString();
  mkdirSync(dirname(statePath), { recursive: true, mode: 0o700 });
  const tempPath = `${statePath}.tmp-${process.pid}-${Date.now()}`;
  writeFileSync(tempPath, JSON.stringify(normalized, null, 2) + '\n', { mode: 0o600 });
  renameSync(tempPath, statePath);
  try {
    chmodSync(statePath, 0o600);
  } catch {
    // best effort
  }
  return normalized;
}

export function makeTopicKey({ chatId, rootMessageId, sessionId }) {
  if (chatId && rootMessageId) return `${chatId}:${rootMessageId}`;
  if (sessionId) return `session:${sessionId}`;
  throw new Error('watchman_invalid_topic_key');
}

export function recordEventId(state, eventId) {
  if (!eventId || typeof eventId !== 'string') return false;
  if (state.processedEvents.includes(eventId)) return true;
  state.processedEvents.push(eventId);
  if (state.processedEvents.length > 200) {
    state.processedEvents = state.processedEvents.slice(-200);
  }
  return false;
}

export function appendHistory(state, entry) {
  state.history.unshift({
    id: `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
    at: new Date().toISOString(),
    ...entry,
  });
  if (state.history.length > 50) {
    state.history = state.history.slice(0, 50);
  }
}
