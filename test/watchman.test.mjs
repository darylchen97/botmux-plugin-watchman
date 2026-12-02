import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { createDefaultState, loadState, saveState } from '../src/core/store.js';
import { normalizeObservedPayload } from '../src/core/observe.js';
import {
  evaluateTick,
  isScheduleWindowActive,
  resolveActiveDuty,
  snapshotWorkingSessions,
  upsertWatchedTopic,
} from '../src/core/evaluator.js';
import { buildControlCard, buildWatchMarkedCard } from '../src/core/cards.js';
import { dispatchNotification, formatBuzzShortText, formatSummaryText, postMessage } from '../src/core/notifier.js';

const repoRoot = dirname(dirname(fileURLToPath(import.meta.url)));

function findDisallowedCardFields(node, allowedPrefix = 'watchman:') {
  if (Array.isArray(node)) {
    for (const item of node) {
      const err = findDisallowedCardFields(item, allowedPrefix);
      if (err) return err;
    }
    return null;
  }
  if (!node || typeof node !== 'object') return null;
  if (node.value && typeof node.value === 'object') {
    if ('key' in node.value || 'root_id' in node.value) return 'reserved_key_or_root_id';
    if (typeof node.value.action === 'string' && !node.value.action.startsWith(allowedPrefix)) {
      return `disallowed_action:${node.value.action}`;
    }
  }
  for (const child of Object.values(node)) {
    const err = findDisallowedCardFields(child, allowedPrefix);
    if (err) return err;
  }
  return null;
}

test('store saves and loads atomically with defaults', () => {
  const dir = mkdtempSync(join(tmpdir(), 'watchman-store-'));
  try {
    const path = join(dir, 'watchman-state.json');
    const st = createDefaultState();
    st.config.batchThreshold = 3;
    st.duty.manualEnabled = true;
    saveState(st, path);
    const loaded = loadState(path);
    assert.equal(loaded.config.batchThreshold, 3);
    assert.equal(loaded.duty.manualEnabled, true);
    assert.equal(loaded.config.schedules.length, 2);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('isScheduleWindowActive handles daytime and overnight windows accurately', () => {
  const night = { id: 'n', enabled: true, days: [1], start: '23:30', end: '08:00', level: 'phone' };
  // Monday 23:45 local -> active
  const monLate = new Date(2026, 10, 30, 23, 45).getTime(); // 2026-11-30 is Monday
  assert.ok(isScheduleWindowActive(night, monLate));
  // Tuesday 02:15 local -> active (carried over from Monday's overnight window)
  const tueEarly = new Date(2026, 11, 1, 2, 15).getTime();
  assert.equal(isScheduleWindowActive(night, tueEarly)?.windowKey, 'n:2026-11-30');
  // Tuesday 09:00 local -> inactive
  const tueMorning = new Date(2026, 11, 1, 9, 0).getTime();
  assert.equal(isScheduleWindowActive(night, tueMorning), null);
  // Wednesday 02:15 local -> inactive (Tuesday not in days)
  const wedEarly = new Date(2026, 11, 2, 2, 15).getTime();
  assert.equal(isScheduleWindowActive(night, wedEarly), null);

  // All-day 24h window (00:00 -> 00:00)
  const allDay = { id: 'allday', enabled: true, days: [1], start: '00:00', end: '00:00', level: 'phone', maxAlerts: 0 };
  assert.equal(isScheduleWindowActive(allDay, new Date(2026, 10, 30, 14, 0).getTime())?.isAllDay, true);
  assert.equal(isScheduleWindowActive(allDay, new Date(2026, 11, 1, 14, 0).getTime()), null);
});

test('autoWatchMode tags matching groups/all without resurrecting manually unwatched topics', () => {
  const now = Date.now();
  const state = createDefaultState();
  state.config.autoWatchMode = 'groups';
  state.config.autoWatchChatIds = ['oc_groupA'];
  state.config.debouncePolls = 1;
  state.config.schedules = [
    { id: 'allday', name: '全天', enabled: true, days: [0, 1, 2, 3, 4, 5, 6], start: '00:00', end: '00:00', level: 'phone', autoSnapshot: false, maxAlerts: 0 },
  ];

  const sessions = [
    { topicKey: 'oc_groupA:om_1', sessionId: 's1', chatId: 'oc_groupA', rootMessageId: 'om_1', larkAppId: 'cli_1', botName: '1300 GS', isWorking: true, isStaleWorking: false, turn: 'working', taskKind: 'working', title: '群A任务1' },
    { topicKey: 'oc_groupB:om_2', sessionId: 's2', chatId: 'oc_groupB', rootMessageId: 'om_2', larkAppId: 'cli_1', botName: '1300 GS', isWorking: true, isStaleWorking: false, turn: 'working', taskKind: 'working', title: '群B任务2' },
    { topicKey: 'oc_groupA:om_3', sessionId: 's3', chatId: 'oc_groupA', rootMessageId: 'om_3', larkAppId: 'cli_1', botName: '1300 GS', isWorking: true, isStaleWorking: false, turn: 'working', taskKind: 'working', title: '群A已忽略任务' },
  ];
  state.ignoredTopics['oc_groupA:om_3'] = new Date(now).toISOString();

  const tick1 = evaluateTick(state, sessions, now);
  assert.equal(tick1.dutyCtx.active, true);
  assert.equal(tick1.dutyCtx.maxAlerts, 0);
  assert.ok(state.watched['oc_groupA:om_1']);
  assert.equal(state.watched['oc_groupB:om_2'], undefined);
  assert.equal(state.watched['oc_groupA:om_3'], undefined);

  // Even after 25 alerts already sent, maxAlerts=0 allows continued alerts
  state.duty.windowAlerts[tick1.dutyCtx.windowKey] = 25;
  const tick2 = evaluateTick(state, [
    { ...sessions[0], isWorking: false, turn: 'idle', taskKind: 'idle' },
  ], now + 60_000);
  assert.equal(tick2.shouldAlert, true);

  // Explicit manual watch clears ignoredTopics
  upsertWatchedTopic(state, { chatId: 'oc_groupA', rootMessageId: 'om_3', sessionId: 's3', title: '手动加回' });
  assert.equal(state.ignoredTopics['oc_groupA:om_3'], undefined);
});

test('scheduled sessions and silent schedule turns are skipped by auto-watch/snapshot while manual watch is preserved', () => {
  const now = Date.now();
  const payload = {
    observedAt: now,
    daemons: [
      {
        larkAppId: 'cli_1',
        probe: { status: 'ok' },
        sessions: [
          {
            identity: { sessionId: 'sched-new', larkAppId: 'cli_1', botName: '1300 GS', chatId: 'oc_groupA', rootMessageId: 'om_sched_new' },
            turn: 'working',
            liveness: 'alive',
            task: { kind: 'working' },
            raw: { creationSource: 'schedule', title: '已改名的巡检任务' },
          },
          {
            identity: { sessionId: 'sched-legacy-zh', larkAppId: 'cli_1', botName: '450 MT', chatId: 'oc_groupA', rootMessageId: 'om_sched_zh' },
            turn: 'working',
            liveness: 'alive',
            task: { kind: 'working' },
            raw: { title: '[定时] AI 工作环境巡检' },
          },
          {
            identity: { sessionId: 'sched-legacy-en', larkAppId: 'cli_1', botName: '450 MT', chatId: 'oc_groupA', rootMessageId: 'om_sched_en' },
            turn: 'working',
            liveness: 'alive',
            task: { kind: 'working' },
            raw: { title: '[Scheduled] Daily Check' },
          },
          {
            identity: { sessionId: 'ordinary-bracket', larkAppId: 'cli_1', botName: '1300 GS', chatId: 'oc_groupA', rootMessageId: 'om_ordinary_bracket' },
            turn: 'working',
            liveness: 'alive',
            task: { kind: 'working' },
            raw: { creationSource: 'ordinary-feishu', title: '[定时] 排查定时任务告警' },
          },
          {
            identity: { sessionId: 'ordinary-silent-turn', larkAppId: 'cli_1', botName: '1300 GS', chatId: 'oc_groupA', rootMessageId: 'om_silent_turn' },
            turn: 'working',
            liveness: 'alive',
            task: { kind: 'working' },
            raw: { creationSource: 'ordinary-feishu', activeTurnSilentSchedule: true, title: '普通群任务' },
          },
        ],
      },
    ],
  };

  const normalized = normalizeObservedPayload(payload, { nowMs: now });
  const byId = Object.fromEntries(normalized.sessions.map(s => [s.sessionId, s]));

  // Detection accuracy & false-positive counterexample
  assert.equal(byId['sched-new'].isScheduled, true);
  assert.equal(byId['sched-legacy-zh'].isScheduled, true);
  assert.equal(byId['sched-legacy-en'].isScheduled, true);
  assert.equal(byId['ordinary-bracket'].isScheduled, false);
  assert.equal(byId['ordinary-silent-turn'].isScheduled, false);
  assert.equal(byId['ordinary-silent-turn'].isSilentScheduleTurn, true);

  // snapshotWorkingSessions skips all scheduled sessions & silent schedule turns
  const snapState = createDefaultState();
  const snap = snapshotWorkingSessions(snapState, normalized.sessions, { nowMs: now });
  assert.deepEqual(snap.added.map(x => x.sessionId), ['ordinary-bracket']);
  assert.equal(snap.skippedScheduled.length, 4);

  // autoWatchMode skips scheduled sessions & silent schedule turns, prunes legacy auto-watched scheduled items,
  // preserves manually watched scheduled items, and preserves auto-watched ordinary items on a silent turn
  const state = createDefaultState();
  state.config.autoWatchMode = 'groups';
  state.config.autoWatchChatIds = ['oc_groupA'];
  state.config.debouncePolls = 1;
  state.config.schedules = [
    { id: 'allday', name: '全天', enabled: true, days: [0, 1, 2, 3, 4, 5, 6], start: '00:00', end: '00:00', level: 'phone', autoSnapshot: false, maxAlerts: 0 },
  ];

  // Pre-existing auto-watched scheduled item (like boe-meego-auth-watch before this fix)
  upsertWatchedTopic(state, {
    sessionId: 'sched-new', chatId: 'oc_groupA', rootMessageId: 'om_sched_new',
    larkAppId: 'cli_1', botName: '1300 GS', title: '[定时] boe-meego-auth-watch',
    source: 'auto-watch', addedBy: 'auto-group', isWorking: true,
  });
  // Explicitly manually watched scheduled item must NOT be pruned
  upsertWatchedTopic(state, {
    sessionId: 'sched-legacy-zh', chatId: 'oc_groupA', rootMessageId: 'om_sched_zh',
    larkAppId: 'cli_1', botName: '450 MT', title: '[定时] AI 工作环境巡检',
    source: 'slash', addedBy: 'ou_user', isWorking: true,
  });
  // Pre-existing auto-watched ordinary item currently running a silent schedule turn must NOT be pruned
  upsertWatchedTopic(state, {
    sessionId: 'ordinary-silent-turn', chatId: 'oc_groupA', rootMessageId: 'om_silent_turn',
    larkAppId: 'cli_1', botName: '1300 GS', title: '普通群任务',
    source: 'auto-watch', addedBy: 'auto-group', isWorking: true,
  });

  const tick = evaluateTick(state, normalized.sessions, now);
  assert.equal(tick.shouldAlert, false);
  assert.equal(state.watched['oc_groupA:om_sched_new'], undefined);
  assert.equal(state.watched['oc_groupA:om_sched_en'], undefined);
  assert.ok(state.watched['oc_groupA:om_ordinary_bracket']);
  assert.ok(state.watched['oc_groupA:om_sched_zh']);
  assert.ok(state.watched['oc_groupA:om_silent_turn']);
});

test('evaluateTick prunes closed sessions safely while preserving items if daemon is offline', () => {
  const now = Date.now();
  const state = createDefaultState();
  state.config.debouncePolls = 2;
  state.duty.manualEnabled = true;

  // 1) Already-notified completed session that gets closed -> pruned immediately when daemon is online
  const notified = upsertWatchedTopic(state, {
    sessionId: 's-notified', chatId: 'oc_1', rootMessageId: 'om_1', larkAppId: 'cli_1', title: '已通知后关闭', isWorking: true,
  });
  notified.terminalState = 'completed';
  notified.notifiedAt = new Date(now - 60_000).toISOString();

  // 2) Working unnotified session that gets closed -> triggers closed alert first instead of silently vanishing
  upsertWatchedTopic(state, {
    sessionId: 's-running', chatId: 'oc_1', rootMessageId: 'om_2', larkAppId: 'cli_1', title: '运行中关闭', isWorking: true,
  });

  // Daemon offline: neither item is pruned or marked closed
  evaluateTick(state, [], now, { onlineBotAppIds: new Set() });
  assert.ok(state.watched['oc_1:om_1']);
  assert.ok(state.watched['oc_1:om_2']);
  assert.equal(state.watched['oc_1:om_2'].terminalState, null);

  // Daemon online, poll 1: s-notified pruned immediately, s-running waits debounce (streak=1)
  evaluateTick(state, [], now + 30_000, { onlineBotAppIds: new Set(['cli_1']) });
  assert.equal(state.watched['oc_1:om_1'], undefined);
  assert.ok(state.watched['oc_1:om_2']);
  assert.equal(state.watched['oc_1:om_2'].terminalState, null);

  // Daemon online, poll 2: s-running hits debounce -> marked closed & triggers alert
  const res = evaluateTick(state, [], now + 60_000, { onlineBotAppIds: new Set(['cli_1']) });
  assert.equal(res.shouldAlert, true);
  assert.equal(state.watched['oc_1:om_2'].terminalState, 'closed');
});

test('snapshotWorkingSessions skips stale working sessions (>6h)', () => {
  const now = Date.now();
  const payload = {
    observedAt: now,
    daemons: [
      {
        larkAppId: 'cli_bot1',
        probe: { status: 'ok' },
        sessions: [
          {
            identity: { sessionId: 'fresh-1', larkAppId: 'cli_bot1', botName: '1300 GS', chatId: 'oc_1', rootMessageId: 'om_1' },
            turn: 'working',
            liveness: 'alive',
            lastActivityAt: now - 5 * 60 * 1000,
            executionActivity: { elapsedSeconds: 300 },
            task: { kind: 'working', busySinceAt: now - 300 * 1000 },
          },
          {
            identity: { sessionId: 'zombie-1', larkAppId: 'cli_bot1', botName: '1300 GS', chatId: 'oc_1', rootMessageId: 'om_2' },
            turn: 'working',
            liveness: 'alive',
            lastActivityAt: now - 10 * 3600 * 1000,
            executionActivity: { elapsedSeconds: 10 * 3600 },
            task: { kind: 'working', busySinceAt: now - 10 * 3600 * 1000 },
          },
        ],
      },
    ],
  };

  const normalized = normalizeObservedPayload(payload, { nowMs: now, staleWorkingHours: 6 });
  const state = createDefaultState();
  const snap = snapshotWorkingSessions(state, normalized.sessions, { nowMs: now });
  assert.equal(snap.added.length, 1);
  assert.equal(snap.added[0].sessionId, 'fresh-1');
  assert.equal(snap.skippedStale.length, 1);
  assert.equal(snap.skippedStale[0].sessionId, 'zombie-1');
});

test('normalizeObservedPayload extracts clean raw.title and previewBotText and upgrades legacy titles', () => {
  const now = Date.now();
  const payload = {
    observedAt: now,
    daemons: [
      {
        larkAppId: 'cli_bot1',
        probe: { status: 'ok' },
        sessions: [
          {
            identity: { sessionId: 'af2bd751-1111', larkAppId: 'cli_bot1', botName: '1300 GS', chatId: 'oc_1', rootMessageId: 'om_1' },
            turn: 'idle',
            liveness: 'alive',
            workingDirectory: '/home/chenjihong.daryl',
            task: { kind: 'idle' },
            raw: {
              title: '<p>主题：【配置代码化1.5】发布权限排查</p>\n@1',
              previewUserText: '@1300 GS 分析一下原因',
              previewBotText: '已定位根因：权限缓存未刷新',
            },
          },
        ],
      },
    ],
  };

  const normalized = normalizeObservedPayload(payload, { nowMs: now });
  assert.equal(normalized.sessions[0].title, '【配置代码化1.5】发布权限排查');
  assert.equal(normalized.sessions[0].previewBotText, '已定位根因：权限缓存未刷新');
  assert.equal(normalized.sessions[0].hasRichTitle, true);

  const state = createDefaultState();
  state.config.debouncePolls = 1;
  upsertWatchedTopic(state, {
    sessionId: 'af2bd751-1111',
    chatId: 'oc_1',
    rootMessageId: 'om_1',
    title: 'chenjihong.daryl (af2bd751)',
    isWorking: true,
  });
  evaluateTick(state, normalized.sessions, now);
  assert.equal(state.watched['oc_1:om_1'].title, '【配置代码化1.5】发布权限排查');
  assert.equal(state.watched['oc_1:om_1'].terminalDetail, '已定位根因：权限缓存未刷新');
});

test('normalizeObservedPayload cleans truncated forwarded XML, strips noise, falls back on low-info prompts, and respects explicit titles', () => {
  const now = Date.now();
  const payload = {
    observedAt: now,
    daemons: [
      {
        larkAppId: 'cli_bot1',
        probe: { status: 'ok' },
        sessions: [
          {
            identity: { sessionId: '01c66c67-1111', larkAppId: 'cli_bot1', botName: '450 MT', chatId: 'oc_1', rootMessageId: 'om_fwd' },
            turn: 'idle',
            liveness: 'alive',
            task: { kind: 'idle', summary: '已写入 Task，并回读核对成功。' },
            raw: {
              title: '<forwarded_messages>\n  <participants>\n    <p id="A',
              previewUserText: '@450 MT 确认',
              previewBotText: '**已写入 Task**，并回读核对成功。 - **TaskID**：20261202001 - **任务标题**：搭建权限故障演练环境与告警 - **状态**：待办',
            },
          },
          {
            identity: { sessionId: 'cdd35700-2222', larkAppId: 'cli_bot1', botName: '1300 GS', chatId: 'oc_1', rootMessageId: 'om_low_pending' },
            turn: 'working',
            liveness: 'alive',
            task: { kind: 'working' },
            raw: {
              title: '@1300 GS 分析一下',
              previewUserText: '@1300 GS 分析一下',
              previewBotText: null,
            },
          },
          {
            identity: { sessionId: '367d9ff8-3333', larkAppId: 'cli_bot1', botName: '1300 GS', chatId: 'oc_1', rootMessageId: 'om_low_done' },
            turn: 'idle',
            liveness: 'alive',
            task: { kind: 'idle' },
            raw: {
              title: '<p>@1300 GS 分析一下报错原因</p>',
              previewUserText: '@1300 GS 分析一下报错原因',
              previewBotText: '# 报错根因分析：`MObjectAuthentication` SLI 下降 **直接结论**：本次告警由下游超时引发。',
            },
          },
          {
            identity: { sessionId: '50f357a2-4444', larkAppId: 'cli_bot1', botName: '1300 GS', chatId: 'oc_1', rootMessageId: 'om_topic' },
            turn: 'idle',
            liveness: 'alive',
            task: { kind: 'idle' },
            raw: {
              title: '主题：任务名称优化（MTTR < 15 分钟）\n[图片 1]\n@1300 GS 这个看着不太方便\nhttps',
              previewUserText: '@1300 GS A',
              previewBotText: '已完成',
            },
          },
          {
            identity: { sessionId: 'explicit-5555', larkAppId: 'cli_bot1', botName: '1300 GS', chatId: 'oc_1', rootMessageId: 'om_explicit' },
            turn: 'idle',
            liveness: 'alive',
            task: { kind: 'idle', summary: '不该覆盖显式命名' },
            raw: {
              title: '分析',
              titleSource: 'agent',
              previewBotText: '# 其他标题',
            },
          },
        ],
      },
    ],
  };

  const normalized = normalizeObservedPayload(payload, { nowMs: now });
  const byRoot = Object.fromEntries(normalized.sessions.map(s => [s.rootMessageId, s]));

  assert.equal(byRoot.om_fwd.title, '搭建权限故障演练环境与告警');
  assert.equal(byRoot.om_fwd.hasRichTitle, true);

  assert.equal(byRoot.om_low_pending.title, '分析一下');
  assert.equal(byRoot.om_low_pending.hasRichTitle, false);

  assert.equal(byRoot.om_low_done.title, '报错根因分析：MObjectAuthentication SLI 下降');
  assert.equal(byRoot.om_low_done.hasRichTitle, true);

  assert.equal(byRoot.om_topic.title, '任务名称优化（MTTR < 15 分钟）');
  assert.equal(byRoot.om_topic.hasRichTitle, true);

  assert.equal(byRoot.om_explicit.title, '分析');
  assert.equal(byRoot.om_explicit.hasRichTitle, true);

  // Verify stale dirty title in watchman state ("<p id=\"A") upgrades automatically on next tick
  const state = createDefaultState();
  upsertWatchedTopic(state, {
    sessionId: '01c66c67-1111',
    chatId: 'oc_1',
    rootMessageId: 'om_fwd',
    title: '<p id="A',
    isWorking: true,
  });
  upsertWatchedTopic(state, {
    sessionId: 'cdd35700-2222',
    chatId: 'oc_1',
    rootMessageId: 'om_low_pending',
    title: '@1300 GS 分析一下',
    isWorking: true,
  });
  evaluateTick(state, normalized.sessions, now);
  assert.equal(state.watched['oc_1:om_fwd'].title, '搭建权限故障演练环境与告警');
  assert.equal(state.watched['oc_1:om_low_pending'].title, '分析一下');

  // Once the bot replies on the low-info session, evaluateTick upgrades its title automatically
  const afterReply = normalizeObservedPayload({
    observedAt: now + 30_000,
    daemons: [{
      larkAppId: 'cli_bot1',
      probe: { status: 'ok' },
      sessions: [{
        identity: { sessionId: 'cdd35700-2222', larkAppId: 'cli_bot1', botName: '1300 GS', chatId: 'oc_1', rootMessageId: 'om_low_pending' },
        turn: 'idle',
        liveness: 'alive',
        task: { kind: 'idle' },
        raw: {
          title: '@1300 GS 分析一下',
          previewUserText: '@1300 GS 分析一下',
          previewBotText: '### 一句话结论 夜间值守的「自动快照」并没有触发。截图里任务被自动加入清单是因为全局自动打标。',
        },
      }],
    }],
  }, { nowMs: now + 30_000 });
  evaluateTick(state, afterReply.sessions, now + 30_000);
  assert.equal(state.watched['oc_1:om_low_pending'].title, '夜间值守的「自动快照」并没有触发');
});

test('evaluateTick enforces debounce, all_done, batch_n, and needs_you early alerts', () => {
  const state = createDefaultState();
  state.config.debouncePolls = 2;
  state.duty.manualEnabled = true;

  upsertWatchedTopic(state, { sessionId: 's1', chatId: 'oc_1', rootMessageId: 'om_1', larkAppId: 'cli_1', botName: '1300 GS', title: 'Task 1', isWorking: true });
  upsertWatchedTopic(state, { sessionId: 's2', chatId: 'oc_1', rootMessageId: 'om_2', larkAppId: 'cli_1', botName: '1300 GS', title: 'Task 2', isWorking: true });

  const obs = (s1State, s2State) => [
    { topicKey: 'oc_1:om_1', sessionId: 's1', chatId: 'oc_1', rootMessageId: 'om_1', larkAppId: 'cli_1', botName: '1300 GS', isWorking: s1State === 'working', turn: s1State, taskKind: s1State, title: 'Task 1' },
    { topicKey: 'oc_1:om_2', sessionId: 's2', chatId: 'oc_1', rootMessageId: 'om_2', larkAppId: 'cli_1', botName: '1300 GS', isWorking: s2State === 'working', turn: s2State, taskKind: s2State, title: 'Task 2' },
  ];

  // Poll 1: s1 idle (streak=1 < debounce=2), s2 still working -> no alert
  let res = evaluateTick(state, obs('idle', 'working'));
  assert.equal(res.shouldAlert, false);

  // Poll 2: s1 idle (streak=2 -> completed), s2 still working -> still waiting under all_done
  res = evaluateTick(state, obs('idle', 'working'));
  assert.equal(res.shouldAlert, false);
  assert.equal(state.watched['oc_1:om_1'].terminalState, 'completed');

  // Poll 3: s2 enters needs_you -> immediate early alert!
  res = evaluateTick(state, [
    { topicKey: 'oc_1:om_1', sessionId: 's1', chatId: 'oc_1', rootMessageId: 'om_1', larkAppId: 'cli_1', botName: '1300 GS', isWorking: false, turn: 'idle', taskKind: 'idle', title: 'Task 1' },
    { topicKey: 'oc_1:om_2', sessionId: 's2', chatId: 'oc_1', rootMessageId: 'om_2', larkAppId: 'cli_1', botName: '1300 GS', isWorking: false, turn: 'idle', taskKind: 'needs_you', taskDetail: '需要确认 prod 审批', title: 'Task 2' },
  ]);
  assert.equal(res.shouldAlert, true);
  assert.equal(res.reason, 'needs_you_early');
  assert.equal(res.itemsToNotify.length, 2);

  // Formatting sanity
  const summary = formatSummaryText({
    reason: res.reason,
    level: 'phone',
    itemsToNotify: res.itemsToNotify,
    allTracked: res.allTracked,
    dutyCtx: resolveActiveDuty(state),
  });
  assert.match(summary, /Task 1/);
  assert.match(summary, /Task 2/);
  assert.match(formatBuzzShortText({ reason: res.reason, itemsToNotify: res.itemsToNotify, allTracked: res.allTracked }), /本次 2 项/);
});

test('evaluateTick ignores pre-existing backlog before window activation and already-idle newly tagged topics', () => {
  const baseMs = new Date(2026, 11, 1, 22, 0, 0).getTime();
  const state = createDefaultState();
  state.config.triggerMode = 'batch_n';
  state.config.batchThreshold = 1;
  state.config.debouncePolls = 1;
  state.config.schedules = [
    { id: 'day', name: '全天值守', enabled: true, days: [0, 1, 2, 3, 4, 5, 6], start: '00:00', end: '00:00', level: 'app', autoSnapshot: false, maxAlerts: 0 },
  ];

  // 1) Backlog item that already completed 1 hour BEFORE the window activated
  const oldDone = upsertWatchedTopic(state, {
    sessionId: 's-old', chatId: 'oc_1', rootMessageId: 'om_old', larkAppId: 'cli_1', botName: '1300 GS', title: '旧已完成任务', isWorking: true,
  });
  oldDone.terminalState = 'completed';
  oldDone.terminalAt = new Date(baseMs - 3600_000).toISOString();

  // 2) Newly tagged session that is ALREADY idle (never seen working yet)
  upsertWatchedTopic(state, {
    sessionId: 's-idle', chatId: 'oc_1', rootMessageId: 'om_idle', larkAppId: 'cli_1', botName: '1300 GS', title: '空闲新打标话题', isWorking: false, turn: 'idle', taskKind: 'idle',
  });

  // 3) Currently working task
  upsertWatchedTopic(state, {
    sessionId: 's-new', chatId: 'oc_1', rootMessageId: 'om_new', larkAppId: 'cli_1', botName: '1300 GS', title: '正在跑的新任务', isWorking: true, turn: 'working', taskKind: 'working',
  });

  const makeSessions = (newWorking, idleWorking = false) => [
    { topicKey: 'oc_1:om_old', sessionId: 's-old', chatId: 'oc_1', rootMessageId: 'om_old', larkAppId: 'cli_1', botName: '1300 GS', isWorking: false, turn: 'idle', taskKind: 'idle', title: '旧已完成任务' },
    { topicKey: 'oc_1:om_idle', sessionId: 's-idle', chatId: 'oc_1', rootMessageId: 'om_idle', larkAppId: 'cli_1', botName: '1300 GS', isWorking: idleWorking, turn: idleWorking ? 'working' : 'idle', taskKind: idleWorking ? 'working' : 'idle', title: '空闲新打标话题' },
    { topicKey: 'oc_1:om_new', sessionId: 's-new', chatId: 'oc_1', rootMessageId: 'om_new', larkAppId: 'cli_1', botName: '1300 GS', isWorking: newWorking, turn: newWorking ? 'working' : 'idle', taskKind: newWorking ? 'working' : 'idle', title: '正在跑的新任务' },
  ];

  // Tick 1 at window activation: old backlog must NOT fire, already-idle topic must NOT become completed
  const tick1 = evaluateTick(state, makeSessions(true, false), baseMs);
  assert.equal(tick1.shouldAlert, false);
  assert.equal(state.watched['oc_1:om_idle'].terminalState, null);
  assert.ok(state.duty.windowActivatedAt['day:2026-12-01']);

  // Tick 2: s-new finishes -> ONLY s-new (1 item) triggers, NOT oldDone!
  const tick2 = evaluateTick(state, makeSessions(false, false), baseMs + 30_000);
  assert.equal(tick2.shouldAlert, true);
  assert.equal(tick2.itemsToNotify.length, 1);
  assert.equal(tick2.itemsToNotify[0].topicKey, 'oc_1:om_new');
  state.watched['oc_1:om_new'].notifiedAt = new Date(baseMs + 30_000).toISOString();

  // Tick 3: s-idle finally starts a real turn
  const tick3 = evaluateTick(state, makeSessions(false, true), baseMs + 60_000);
  assert.equal(tick3.shouldAlert, false);
  assert.equal(state.watched['oc_1:om_idle'].everSeenWorking, true);

  // Tick 4: s-idle finishes its new turn -> NOW triggers ONLY s-idle (1 item)
  const tick4 = evaluateTick(state, makeSessions(false, false), baseMs + 90_000);
  assert.equal(tick4.shouldAlert, true);
  assert.equal(tick4.itemsToNotify.length, 1);
  assert.equal(tick4.itemsToNotify[0].topicKey, 'oc_1:om_idle');
});

test('dispatchNotification sends permanent summary then zero-token urgent buzz with recall-after', async () => {
  const state = createDefaultState();
  state.config.notifyBotAppId = 'cli_bot';
  state.config.notifyUserOpenId = 'ou_user';
  state.config.autoRecallBuzzSec = 90;

  const calls = [];
  const fakeRunner = async (bin, args) => {
    calls.push({ bin, args });
    if (args.includes('--urgent')) {
      return {
        stdout: JSON.stringify({
          ok: true,
          messageId: 'om_buzz',
          urgent: { mode: 'phone', sent: true },
          recallScheduledSec: 90,
        }),
        stderr: '',
      };
    }
    return {
      stdout: JSON.stringify({ ok: true, messageId: 'om_summary' }),
      stderr: '',
    };
  };

  const result = await dispatchNotification({
    state,
    dutyCtx: { label: '手动值守中' },
    reason: 'all_done',
    level: 'phone',
    itemsToNotify: [{ topicKey: 'k1', title: 'T1', botName: '1300 GS', terminalState: 'completed' }],
    allTracked: [{ topicKey: 'k1', title: 'T1', botName: '1300 GS', terminalState: 'completed' }],
    botmuxBin: 'botmux',
    runner: fakeRunner,
  });

  assert.equal(result.ok, true);
  assert.equal(result.method, 'botmux_post_urgent_phone');
  assert.equal(result.summaryMessageId, 'om_summary');
  assert.equal(result.buzzMessageId, 'om_buzz');
  assert.equal(calls.length, 2);
  assert.equal(calls[0].args.includes('--urgent'), false);
  assert.equal(calls[1].args.includes('--urgent'), true);
  assert.equal(calls[1].args[calls[1].args.indexOf('--urgent') + 1], 'phone');
  assert.equal(calls[1].args[calls[1].args.indexOf('--recall-after') + 1], '90');
});

test('postMessage falls back when TMPDIR points to a deleted directory', async () => {
  const prevEnv = {
    TMPDIR: process.env.TMPDIR,
    TEMP: process.env.TEMP,
    TMP: process.env.TMP,
    BOTMUX_PLUGIN_HOME: process.env.BOTMUX_PLUGIN_HOME,
  };
  const pluginHome = mkdtempSync(join(tmpdir(), 'watchman-fallback-home-'));
  const missingTmp = join(pluginHome, 'deleted-session-tmp');
  const seenFiles = [];
  const fakeRunner = async (_bin, args) => {
    const idx = args.indexOf('--text-file');
    assert.notEqual(idx, -1);
    const filePath = args[idx + 1];
    seenFiles.push({ filePath, content: readFileSync(filePath, 'utf-8') });
    return { stdout: JSON.stringify({ ok: true, messageId: 'om_fallback' }), stderr: '' };
  };

  try {
    process.env.TMPDIR = missingTmp;
    process.env.TEMP = missingTmp;
    process.env.TMP = missingTmp;
    process.env.BOTMUX_PLUGIN_HOME = pluginHome;

    const resWithHome = await postMessage({
      botAppId: 'cli_bot',
      userOpenId: 'ou_user',
      text: 'hello plugin home fallback',
      botmuxBin: 'botmux',
      runner: fakeRunner,
    });
    assert.equal(resWithHome.ok, true);
    assert.equal(seenFiles.length, 1);
    assert.ok(seenFiles[0].filePath.startsWith(join(pluginHome, 'tmp', 'watchman-post-')));
    assert.equal(seenFiles[0].content, 'hello plugin home fallback');
    assert.equal(existsSync(dirname(seenFiles[0].filePath)), false);

    if (process.platform !== 'win32') {
      delete process.env.BOTMUX_PLUGIN_HOME;
      const resSystemTmp = await postMessage({
        botAppId: 'cli_bot',
        userOpenId: 'ou_user',
        text: 'hello /tmp fallback',
        botmuxBin: 'botmux',
        runner: fakeRunner,
      });
      assert.equal(resSystemTmp.ok, true);
      assert.equal(seenFiles.length, 2);
      assert.ok(seenFiles[1].filePath.startsWith('/tmp/watchman-post-'));
      assert.equal(seenFiles[1].content, 'hello /tmp fallback');
      assert.equal(existsSync(dirname(seenFiles[1].filePath)), false);
    }
  } finally {
    for (const [k, v] of Object.entries(prevEnv)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    rmSync(pluginHome, { recursive: true, force: true });
  }
});

test('Feishu cards pass callback policy without disallowed fields', () => {
  const state = createDefaultState();
  const item = upsertWatchedTopic(state, {
    chatId: 'oc_1',
    rootMessageId: 'om_1',
    larkAppId: 'cli_1',
    botName: '1300 GS',
    title: '重要发布任务',
    priority: 'high',
  });
  const controlCard = buildControlCard(state);
  const markedCard = buildWatchMarkedCard(state, item);
  assert.equal(controlCard.schema, '2.0');
  assert.equal(findDisallowedCardFields(controlCard), null);
  assert.equal(findDisallowedCardFields(markedCard), null);
});

test('HTTP service enforces auth and handles /watch, /watchman, /close, and card actions', async () => {
  const pluginHome = mkdtempSync(join(tmpdir(), 'watchman-svc-'));
  const port = 19360 + Math.floor(Math.random() * 500);
  const token = 'test-secret-token-123';
  const child = spawn(process.execPath, [join(repoRoot, 'dist', 'service', 'server.js')], {
    env: {
      ...process.env,
      PORT: String(port),
      BOTMUX_PLUGIN_HOME: pluginHome,
      BOTMUX_PLUGIN_CARD_ACTION_TOKEN: token,
      BOTMUX_BIN: '/bin/false',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });

  try {
    // Wait for /health
    let healthy = false;
    for (let i = 0; i < 30; i += 1) {
      try {
        const res = await fetch(`http://127.0.0.1:${port}/health`);
        if (res.ok) {
          healthy = true;
          break;
        }
      } catch {
        // retry
      }
      await new Promise(r => setTimeout(r, 100));
    }
    assert.equal(healthy, true, 'watchman service did not become healthy');

    // Unauthorized request rejected
    const unauth = await fetch(`http://127.0.0.1:${port}/api/state`);
    assert.equal(unauth.status, 401);

    const headers = {
      authorization: `Bearer ${token}`,
      'content-type': 'application/json',
    };

    // /watch slash command marks current topic
    const watchRes = await fetch(`http://127.0.0.1:${port}/botmux/commands/v1`, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        schemaVersion: 1,
        eventId: 'evt-1',
        larkAppId: 'cli_test',
        command: '/watch',
        args: 'high',
        chat: { chatId: 'oc_chat1', chatType: 'group', anchor: 'om_root1' },
        sender: { openId: 'ou_user1', unionId: null },
        privileges: { canOperate: true, canTalk: true },
        locale: 'zh',
      }),
    });
    assert.equal(watchRes.status, 200);
    const watchJson = await watchRes.json();
    assert.equal(watchJson.schemaVersion, 1);
    assert.equal(watchJson.reply?.card?.schema, '2.0');

    // Non-operator card action rejected fail-closed
    const deniedCard = await fetch(`http://127.0.0.1:${port}/botmux/card-actions/v1`, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        schemaVersion: 1,
        eventId: 'evt-card-deny',
        larkAppId: 'cli_test',
        operator: { open_id: 'ou_other' },
        context: {},
        actionName: 'watchman:toggle_duty',
        action: { name: null, value: { action: 'watchman:toggle_duty', target: 'on' }, option: null, formValue: {} },
        privileges: { canOperate: false, canTalk: true },
      }),
    });
    const deniedJson = await deniedCard.json();
    assert.equal(deniedJson.ack?.toast?.type, 'error');

    // Operator toggles duty on via card action
    const toggleRes = await fetch(`http://127.0.0.1:${port}/botmux/card-actions/v1`, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        schemaVersion: 1,
        eventId: 'evt-card-on',
        larkAppId: 'cli_test',
        operator: { open_id: 'ou_user1' },
        context: {},
        actionName: 'watchman:toggle_duty',
        action: { name: null, value: { action: 'watchman:toggle_duty', target: 'on' }, option: null, formValue: {} },
        privileges: { canOperate: true, canTalk: true },
      }),
    });
    const toggleJson = await toggleRes.json();
    assert.equal(toggleJson.ack?.toast?.type, 'success');
    assert.equal(toggleJson.ack?.card?.schema, '2.0');

    // /close afterClose hook removes watched topic silently
    const closeRes = await fetch(`http://127.0.0.1:${port}/botmux/commands/v1`, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        schemaVersion: 1,
        eventId: 'evt-close',
        larkAppId: 'cli_test',
        command: '/close',
        args: '',
        chat: { chatId: 'oc_chat1', chatType: 'group', anchor: 'om_root1' },
        sender: { openId: 'ou_user1', unionId: null },
        privileges: { canOperate: true, canTalk: true },
        locale: 'zh',
      }),
    });
    assert.equal(closeRes.status, 200);
    const stateRes = await fetch(`http://127.0.0.1:${port}/api/state?refresh=0`, { headers });
    const stateJson = await stateRes.json();
    assert.equal(Object.keys(stateJson.state.watched).length, 0);
    assert.equal(stateJson.state.duty.manualEnabled, true);
    assert.equal(stateJson.state.config.notifyBotAppId, 'cli_test');
    assert.equal(stateJson.state.config.notifyUserOpenId, 'ou_user1');
  } finally {
    child.kill('SIGTERM');
    rmSync(pluginHome, { recursive: true, force: true });
  }
});
