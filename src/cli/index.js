import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { ALERT_LEVELS, loadState, mergeConfig, resolvePluginHome, saveState } from '../core/store.js';
import { resolveActiveDuty } from '../core/evaluator.js';

function readServiceConnection() {
  const home = resolvePluginHome();
  const stateFile = join(home, 'service.json');
  const tokenFile = join(home, 'private', 'card-actions.token');
  let port = Number(process.env.BOTMUX_PLUGIN_WATCHMAN_PORT ?? 9360);
  if (existsSync(stateFile)) {
    try {
      const info = JSON.parse(readFileSync(stateFile, 'utf-8'));
      if (Number.isInteger(info?.port)) port = info.port;
    } catch {
      // use default port
    }
  }
  const token = existsSync(tokenFile) ? readFileSync(tokenFile, 'utf-8').trim() : '';
  return { baseUrl: `http://127.0.0.1:${port}`, token };
}

async function callService(path, method = 'GET', body) {
  const { baseUrl, token } = readServiceConnection();
  const res = await fetch(`${baseUrl}${path}`, {
    method,
    headers: {
      ...(token ? { authorization: `Bearer ${token}` } : {}),
      ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
    },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    signal: AbortSignal.timeout(30_000),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    throw new Error(data?.error || `HTTP ${res.status}`);
  }
  return data;
}

function parseFlagArgs(args = []) {
  const positional = [];
  const flags = {};
  for (let i = 0; i < args.length; i += 1) {
    const tok = args[i];
    if (tok.startsWith('--')) {
      const eq = tok.indexOf('=');
      if (eq > 2) {
        flags[tok.slice(2, eq)] = tok.slice(eq + 1);
      } else if (i + 1 < args.length && !args[i + 1].startsWith('--')) {
        flags[tok.slice(2)] = args[i + 1];
        i += 1;
      } else {
        flags[tok.slice(2)] = true;
      }
    } else {
      positional.push(tok);
    }
  }
  return { positional, flags };
}

export default {
  'watchman:status': {
    description: '查看 Watchman 值守状态、打标话题清单与实时活跃会话。',
    async run() {
      try {
        const data = await callService('/api/state');
        return JSON.stringify({
          ok: true,
          serviceOnline: true,
          duty: data.dutyCtx,
          config: data.state.config,
          watched: Object.values(data.state.watched),
          activeSessionsCount: data.observed?.sessions?.length ?? 0,
          workingSessionsCount: (data.observed?.sessions ?? []).filter(s => s.isWorking && !s.isStaleWorking).length,
        }, null, 2);
      } catch {
        const state = loadState();
        return JSON.stringify({
          ok: true,
          serviceOnline: false,
          duty: resolveActiveDuty(state),
          config: state.config,
          watched: Object.values(state.watched),
        }, null, 2);
      }
    },
  },

  'watchman:on': {
    description: '开启手动值守（可选 --level phone|sms|app|summary --no-snapshot）。',
    async run(ctx) {
      const { flags } = parseFlagArgs(ctx.args);
      const level = typeof flags.level === 'string' && ALERT_LEVELS.includes(flags.level) ? flags.level : undefined;
      const autoSnapshot = flags['no-snapshot'] ? false : true;
      const data = await callService('/api/duty', 'POST', { enabled: true, level, autoSnapshot });
      return JSON.stringify({
        ok: true,
        duty: data.dutyCtx,
        snapshotAdded: data.snapshotAdded ?? 0,
        watchedCount: Object.keys(data.state.watched).length,
      }, null, 2);
    },
  },

  'watchman:off': {
    description: '关闭手动值守开关。',
    async run() {
      const data = await callService('/api/duty', 'POST', { enabled: false });
      return JSON.stringify({ ok: true, duty: data.dutyCtx }, null, 2);
    },
  },

  'watchman:snapshot': {
    description: '将本机当前所有非僵尸运行中会话快照加入 Watchman 值守清单。',
    async run() {
      const data = await callService('/api/snapshot', 'POST', {});
      return JSON.stringify({
        ok: true,
        addedCount: data.addedCount,
        skippedStaleCount: data.skippedStaleCount,
        skippedScheduledCount: data.skippedScheduledCount ?? 0,
        watchedCount: Object.keys(data.state.watched).length,
      }, null, 2);
    },
  },

  'watchman:watch': {
    description: '按 sessionId 或当前会话打标值守（watchman:watch <sessionId> [--high]）。',
    async run(ctx) {
      const { positional, flags } = parseFlagArgs(ctx.args);
      const sessionId = positional[0] || process.env.BOTMUX_SESSION_ID || '';
      const chatId = flags['chat-id'] || process.env.BOTMUX_CHAT_ID || '';
      const rootMessageId = flags['root-msg-id'] || process.env.BOTMUX_ROOT_MESSAGE_ID || '';
      const priority = flags.high ? 'high' : 'normal';
      const data = await callService('/api/watch', 'POST', {
        action: 'add',
        sessionId,
        chatId,
        rootMessageId,
        priority,
        title: typeof flags.title === 'string' ? flags.title : undefined,
      });
      return JSON.stringify({
        ok: true,
        watchedCount: Object.keys(data.state.watched).length,
        watched: Object.values(data.state.watched),
      }, null, 2);
    },
  },

  'watchman:unwatch': {
    description: '取消指定话题打标（watchman:unwatch <topicKey> 或 --clear-done）。',
    async run(ctx) {
      const { positional, flags } = parseFlagArgs(ctx.args);
      if (flags['clear-done']) {
        const data = await callService('/api/watch', 'POST', { action: 'clear_done' });
        return JSON.stringify({ ok: true, watchedCount: Object.keys(data.state.watched).length }, null, 2);
      }
      const topicKey = positional[0]
        || (process.env.BOTMUX_CHAT_ID && process.env.BOTMUX_ROOT_MESSAGE_ID
          ? `${process.env.BOTMUX_CHAT_ID}:${process.env.BOTMUX_ROOT_MESSAGE_ID}`
          : '');
      const data = await callService('/api/watch', 'POST', { action: 'remove', topicKey });
      return JSON.stringify({ ok: true, watchedCount: Object.keys(data.state.watched).length }, null, 2);
    },
  },

  'watchman:config': {
    description: '查看或更新 Watchman 配置（支持 --auto-watch off|groups|all --add-group oc_xxx --remove-group oc_xxx --auto-clean true|false 等）。',
    async run(ctx) {
      const { flags } = parseFlagArgs(ctx.args);
      const current = loadState().config;
      const patch = {};
      if (typeof flags['notify-bot'] === 'string') patch.notifyBotAppId = flags['notify-bot'];
      if (typeof flags['notify-user'] === 'string') patch.notifyUserOpenId = flags['notify-user'];
      if (typeof flags['notify-chat'] === 'string') patch.notifyChatId = flags['notify-chat'];
      if (typeof flags.mode === 'string') patch.triggerMode = flags.mode;
      if (flags.batch !== undefined) patch.batchThreshold = Number(flags.batch);
      if (typeof flags.level === 'string') patch.manualLevel = flags.level;
      if (flags['recall-sec'] !== undefined) patch.autoRecallBuzzSec = Number(flags['recall-sec']);
      if (typeof flags.deadline === 'string') patch.deadlineTime = flags.deadline;
      if (typeof flags['auto-watch'] === 'string') patch.autoWatchMode = flags['auto-watch'];
      if (flags['auto-clean'] !== undefined) patch.autoCleanNotified = String(flags['auto-clean']) !== 'false';
      if (typeof flags['add-group'] === 'string') {
        const set = new Set(current.autoWatchChatIds ?? []);
        set.add(flags['add-group']);
        patch.autoWatchChatIds = [...set];
        if (!patch.autoWatchMode && current.autoWatchMode === 'off') patch.autoWatchMode = 'groups';
      }
      if (typeof flags['remove-group'] === 'string') {
        patch.autoWatchChatIds = (current.autoWatchChatIds ?? []).filter(id => id !== flags['remove-group']);
      }

      if (Object.keys(patch).length === 0) {
        return JSON.stringify({ ok: true, config: loadState().config }, null, 2);
      }
      try {
        const data = await callService('/api/config', 'PUT', patch);
        return JSON.stringify({ ok: true, config: data.state.config }, null, 2);
      } catch {
        const state = loadState();
        state.config = mergeConfig(state.config, patch);
        const saved = saveState(state);
        return JSON.stringify({ ok: true, serviceOnline: false, config: saved.config }, null, 2);
      }
    },
  },

  'watchman:history': {
    description: '查看 Watchman 最近提醒触发记录。',
    async run() {
      const state = loadState();
      return JSON.stringify({ ok: true, history: state.history }, null, 2);
    },
  },

  'watchman:test': {
    description: '触发一次端到端测试提醒（--level summary|app|sms|phone，默认 summary）。',
    async run(ctx) {
      const { flags } = parseFlagArgs(ctx.args);
      const level = typeof flags.level === 'string' && ALERT_LEVELS.includes(flags.level) ? flags.level : 'summary';
      const data = await callService('/api/test-notify', 'POST', { level });
      return JSON.stringify({ ok: data.ok, level, result: data.result }, null, 2);
    },
  },
};
