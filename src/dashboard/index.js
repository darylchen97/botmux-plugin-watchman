const LEVELS = [
  { value: 'summary', label: '飞书汇总 (0 token)' },
  { value: 'app', label: '应用内加急' },
  { value: 'sms', label: '短信加急' },
  { value: 'phone', label: '电话加急' },
];

const LEVEL_LABEL_MAP = {
  summary: '飞书汇总',
  app: '应用内加急',
  sms: '短信加急',
  phone: '电话加急',
};

const REASON_LABEL_MAP = {
  all_done: '全部完成',
  batch_threshold_reached: '满阈值触发',
  needs_you_early: '待人工介入',
  deadline_reached: '截止收口',
  manual_test: '手动测试',
};

const WEEKDAYS = ['日', '一', '二', '三', '四', '五', '六'];

function statusBadge(item) {
  if (item.terminalState === 'completed') return { text: '已完成', bg: '#16a34a22', color: '#16a34a' };
  if (item.terminalState === 'needs_you') return { text: '待处理', bg: '#d9770622', color: '#d97706' };
  if (item.terminalState === 'interrupted') return { text: '异常中断', bg: '#dc262622', color: '#dc2626' };
  if (item.terminalState === 'closed') return { text: '已关闭', bg: '#64748b22', color: '#64748b' };
  if (item.isWorking || item.lastTurn === 'working' || item.lastTaskKind === 'working') {
    return item.isStaleWorking
      ? { text: '长挂疑似僵尸', bg: '#ea580c22', color: '#ea580c' }
      : { text: '运行中', bg: '#2563eb22', color: '#2563eb' };
  }
  if (item.everSeenWorking === false) {
    return { text: '空闲 · 待新轮次', bg: '#64748b22', color: '#64748b' };
  }
  return { text: '空闲', bg: '#64748b22', color: '#64748b' };
}

function fmtDuration(sec) {
  if (sec == null || !Number.isFinite(sec)) return '-';
  if (sec < 60) return `${sec}s`;
  if (sec < 3600) return `${Math.floor(sec / 60)}m`;
  const h = Math.floor(sec / 3600);
  const m = Math.floor((sec % 3600) / 60);
  return `${h}h${m}m`;
}

export default function WatchmanDashboard({ api }) {
  const React = api.react;
  const h = React.createElement;
  const { useState, useEffect, useCallback } = React;

  const [data, setData] = useState(null);
  const [configDraft, setConfigDraft] = useState(null);
  const [groupList, setGroupList] = useState([]);
  const [groupSearch, setGroupSearch] = useState('');
  const [manualChatId, setManualChatId] = useState('');
  const [onlyUnwatched, setOnlyUnwatched] = useState(false);
  const [tab, setTab] = useState('sessions');
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState('');
  const [error, setError] = useState('');

  const callApi = useCallback(async (path, init = {}) => {
    const res = await api.serviceFetch(path, init);
    const json = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(json.error || `HTTP ${res.status}`);
    return json;
  }, [api]);

  const loadGroups = useCallback(async () => {
    try {
      const res = await fetch('/api/groups?view=names', { credentials: 'same-origin' });
      if (!res.ok) return;
      const json = await res.json().catch(() => null);
      if (Array.isArray(json?.chats)) {
        setGroupList(json.chats.filter(c => typeof c?.chatId === 'string' && c.chatId.startsWith('oc_')));
      }
    } catch {
      // optional enrichment
    }
  }, []);

  const load = useCallback(async (silent = false) => {
    if (!silent) setLoading(true);
    setError('');
    try {
      const json = await callApi('/api/state');
      setData(json);
      setConfigDraft(prev => prev ?? structuredClone(json.state.config));
    } catch (err) {
      setError(`无法连接 Watchman 后台服务：${err.message}（请先在插件管理页启动 Watchman 服务）`);
    } finally {
      if (!silent) setLoading(false);
    }
  }, [callApi]);

  useEffect(() => {
    void load();
    void loadGroups();
    const timer = setInterval(() => void load(true), 15000);
    return () => clearInterval(timer);
  }, [load, loadGroups]);

  const runAction = async (fn, successMsg) => {
    setBusy(true);
    setError('');
    setMessage('');
    try {
      const json = await fn();
      if (json?.state) {
        setData(json);
        setConfigDraft(structuredClone(json.state.config));
      }
      if (successMsg) setMessage(typeof successMsg === 'function' ? successMsg(json) : successMsg);
    } catch (err) {
      setError(err.message || String(err));
    } finally {
      setBusy(false);
    }
  };

  const cardStyle = {
    border: '1px solid var(--border-color, rgba(128,128,128,0.25))',
    borderRadius: 10,
    padding: 16,
    marginBottom: 14,
    background: 'var(--card-bg, rgba(128,128,128,0.04))',
  };

  const btnStyle = (variant = 'default') => ({
    padding: '7px 14px',
    borderRadius: 7,
    border: variant === 'default' ? '1px solid var(--border-color, rgba(128,128,128,0.35))' : 'none',
    background: variant === 'primary' ? '#2563eb' : variant === 'danger' ? '#dc2626' : variant === 'success' ? '#16a34a' : 'transparent',
    color: variant === 'default' ? 'inherit' : '#fff',
    cursor: busy ? 'not-allowed' : 'pointer',
    fontSize: 13,
    fontWeight: 600,
    opacity: busy ? 0.6 : 1,
  });

  const inputStyle = {
    padding: '6px 10px',
    borderRadius: 6,
    border: '1px solid var(--border-color, rgba(128,128,128,0.35))',
    background: 'transparent',
    color: 'inherit',
    fontSize: 13,
  };

  if (loading && !data) {
    return h('div', { style: { padding: 20 } }, '正在加载 Watchman 值守面板…');
  }

  const state = data?.state;
  const dutyCtx = data?.dutyCtx;
  const watchedMap = state?.watched ?? {};
  const sessions = data?.observed?.sessions ?? [];
  const liveSessionMap = new Map(sessions.map(s => [s.topicKey, s]));
  const dutyActivatedAtMs = dutyCtx?.activatedAt ? Date.parse(dutyCtx.activatedAt) : NaN;
  const watchedList = Object.values(watchedMap)
    .map(item => {
      const live = liveSessionMap.get(item.topicKey);
      return {
        ...item,
        isWorking: live ? live.isWorking : (item.lastTurn === 'working' || item.lastTaskKind === 'working'),
        isStaleWorking: live ? Boolean(live.isStaleWorking) : Boolean(item.isStaleWorking),
        elapsedSeconds: live && Number.isFinite(live.elapsedSeconds) ? live.elapsedSeconds : item.elapsedSeconds,
        previewBotText: live?.previewBotText || item.previewBotText,
        previewUserText: live?.previewUserText || item.previewUserText,
      };
    })
    .sort((a, b) => {
      const rank = (x) => {
        if (x.terminalState === 'needs_you' || x.terminalState === 'interrupted') return 0;
        if (!x.terminalState && x.isWorking && !x.isStaleWorking) return 1;
        if (x.terminalState && !x.notifiedAt) return 2;
        if (!x.terminalState && x.everSeenWorking === false) return 3;
        if (!x.terminalState && x.isStaleWorking) return 4;
        return 5;
      };
      const ra = rank(a);
      const rb = rank(b);
      if (ra !== rb) return ra - rb;
      return String(b.addedAt || '').localeCompare(String(a.addedAt || ''));
    });
  const bots = data?.observed?.bots ?? [];
  const history = state?.history ?? [];
  const visibleSessions = onlyUnwatched ? sessions.filter(s => !watchedMap[s.topicKey]) : sessions;
  const quotaExhausted = Boolean(dutyCtx?.active && dutyCtx.maxAlerts > 0 && dutyCtx.alertsSent >= dutyCtx.maxAlerts);

  // Build chatId -> displayName map from Botmux /api/groups?view=names + active sessions
  const groupNameMap = new Map();
  for (const g of groupList) {
    if (g.chatId) groupNameMap.set(g.chatId, g.name || g.chatId);
  }
  const activeChatIds = new Set();
  for (const s of sessions) {
    if (s.chatId && s.chatId.startsWith('oc_')) {
      activeChatIds.add(s.chatId);
      if (!groupNameMap.has(s.chatId)) groupNameMap.set(s.chatId, s.chatId);
    }
  }
  for (const cid of configDraft?.autoWatchChatIds ?? []) {
    if (!groupNameMap.has(cid)) groupNameMap.set(cid, cid);
  }
  const sortedGroups = [...groupNameMap.entries()]
    .map(([chatId, name]) => ({
      chatId,
      name,
      hasActive: activeChatIds.has(chatId),
      selected: (configDraft?.autoWatchChatIds ?? []).includes(chatId),
    }))
    .filter(g => !groupSearch.trim()
      || g.name.toLowerCase().includes(groupSearch.trim().toLowerCase())
      || g.chatId.toLowerCase().includes(groupSearch.trim().toLowerCase()))
    .sort((a, b) => {
      if (a.selected !== b.selected) return a.selected ? -1 : 1;
      if (a.hasActive !== b.hasActive) return a.hasActive ? -1 : 1;
      return a.name.localeCompare(b.name);
    });

  const renderBadge = (badge) => h('span', {
    style: {
      display: 'inline-block',
      padding: '2px 8px',
      borderRadius: 999,
      fontSize: 12,
      fontWeight: 600,
      background: badge.bg,
      color: badge.color,
    },
  }, badge.text);

  return h('div', { style: { maxWidth: 1080, margin: '0 auto', padding: '16px 20px', fontFamily: 'system-ui, sans-serif' } },
    // Header & Hero Control
    h('div', { style: { ...cardStyle, display: 'flex', flexWrap: 'wrap', justifyContent: 'space-between', alignItems: 'center', gap: 12 } },
      h('div', null,
        h('div', { style: { fontSize: 19, fontWeight: 700, display: 'flex', alignItems: 'center', gap: 10, flexWrap: 'wrap' } },
          '🛡️ Watchman 值守哨兵',
          renderBadge(dutyCtx?.active
            ? { text: dutyCtx.label, bg: '#16a34a22', color: '#16a34a' }
            : { text: '待机中', bg: '#64748b22', color: '#64748b' }),
          quotaExhausted
            ? renderBadge({
              text: `⚠️ 本时段提醒上限已用尽 (${dutyCtx.alertsSent}/${dutyCtx.maxAlerts})，可在规则页改为 0 不限`,
              bg: '#ea580c22',
              color: '#ea580c',
            })
            : null,
        ),
        h('div', { style: { fontSize: 13, opacity: 0.78, marginTop: 6 } },
          `已打标 ${watchedList.length} 个话题 ｜ 在线 Bot ${bots.length} 个 ｜ 上次轮询：${data?.lastPollAt ? new Date(data.lastPollAt).toLocaleTimeString() : '尚未轮询'}`,
        ),
      ),
      h('div', { style: { display: 'flex', flexWrap: 'wrap', gap: 8 } },
        h('button', {
          disabled: busy,
          style: btnStyle(state?.duty?.manualEnabled ? 'danger' : 'success'),
          onClick: () => runAction(
            () => callApi('/api/duty', {
              method: 'POST',
              headers: { 'content-type': 'application/json' },
              body: JSON.stringify({ enabled: !state?.duty?.manualEnabled, autoSnapshot: true }),
            }),
            (res) => res?.state?.duty?.manualEnabled
              ? `已开启手动值守${res.snapshotAdded ? `（自动快照 ${res.snapshotAdded} 个在跑任务）` : ''}`
              : '已关闭手动值守',
          ),
        }, state?.duty?.manualEnabled ? '关闭手动值守' : '开启手动值守'),
        h('button', {
          disabled: busy,
          style: btnStyle('primary'),
          onClick: () => runAction(
            () => callApi('/api/snapshot', { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' }),
            (res) => `快照完成：新增 ${res.addedCount} 个任务（跳过僵尸 ${res.skippedStaleCount} 个${res.skippedScheduledCount ? `，跳过定时任务 ${res.skippedScheduledCount} 个` : ''}）`,
          ),
        }, '快照当前在跑任务'),
        h('button', {
          disabled: busy,
          style: btnStyle('default'),
          onClick: () => runAction(() => callApi('/api/state'), '已刷新'),
        }, '刷新'),
        h('button', {
          disabled: busy,
          style: btnStyle('default'),
          onClick: () => runAction(
            () => callApi('/api/test-notify', {
              method: 'POST',
              headers: { 'content-type': 'application/json' },
              body: JSON.stringify({ level: 'summary' }),
            }),
            (res) => res.ok ? '已发送测试汇总消息（请查收飞书）' : `测试发送失败：${res.result?.error || '未知错误'}`,
          ),
        }, '测发汇总'),
      ),
    ),

    error ? h('div', { style: { ...cardStyle, borderColor: '#dc2626', color: '#dc2626' } }, error) : null,
    message ? h('div', { style: { ...cardStyle, borderColor: '#16a34a', color: '#16a34a' } }, message) : null,

    // Tabs
    h('div', { style: { display: 'flex', gap: 8, marginBottom: 14 } },
      [
        ['sessions', `话题打标 (${watchedList.length}/${sessions.length})`],
        ['rules', '触发规则与定时窗口'],
        ['history', `提醒记录 (${history.length})`],
      ].map(([id, label]) => h('button', {
        key: id,
        style: btnStyle(tab === id ? 'primary' : 'default'),
        onClick: () => setTab(id),
      }, label)),
    ),

    // Tab 1: Sessions & Watchlist
    tab === 'sessions' ? h('div', null,
      h('div', { style: cardStyle },
        h('div', { style: { display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 10 } },
          h('strong', null, `已打标值守清单（${watchedList.length}）`),
          h('button', {
            disabled: busy,
            style: btnStyle('default'),
            onClick: () => runAction(
              () => callApi('/api/watch', {
                method: 'POST',
                headers: { 'content-type': 'application/json' },
                body: JSON.stringify({ action: 'clear_done' }),
              }),
              '已清理已结束的话题',
            ),
          }, '清理已结束'),
        ),
        watchedList.length === 0
          ? h('div', { style: { opacity: 0.7, fontSize: 13 } }, '暂无已打标话题。可在下方活跃会话列表一键勾选，或在飞书话题里直接发 /watch。')
          : h('div', { style: { display: 'grid', gap: 8 } },
            watchedList.map(item => {
              const termMs = item.terminalAt ? Date.parse(item.terminalAt) : NaN;
              const finishedBeforeWindow = Boolean(
                item.terminalState
                && !item.notifiedAt
                && Number.isFinite(dutyActivatedAtMs)
                && Number.isFinite(termMs)
                && termMs < dutyActivatedAtMs,
              );
              return h('div', {
                key: item.topicKey,
                style: {
                  display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 10,
                  padding: '10px 12px', borderRadius: 8, border: '1px solid var(--border-color, rgba(128,128,128,0.2))',
                },
              },
                h('div', { style: { minWidth: 0 } },
                  h('div', { style: { display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' } },
                    renderBadge(statusBadge(item)),
                    item.notifiedAt ? renderBadge({ text: '已通知', bg: '#64748b22', color: '#64748b' }) : null,
                    finishedBeforeWindow ? renderBadge({ text: '早于本时段·不重复触发', bg: '#64748b22', color: '#64748b' }) : null,
                    item.priority === 'high' ? renderBadge({ text: '🔥 高优', bg: '#ef444422', color: '#ef4444' }) : null,
                    item.source === 'auto-watch' ? renderBadge({ text: '自动打标', bg: '#8b5cf622', color: '#8b5cf6' }) : null,
                    h('span', { style: { fontSize: 12, opacity: 0.75 } },
                      `${item.botName || item.larkAppId || 'bot'}${item.chatId && groupNameMap.get(item.chatId) ? ` · ${groupNameMap.get(item.chatId)}` : ''}${item.isWorking && Number.isFinite(item.elapsedSeconds) ? ` · 耗时 ${fmtDuration(item.elapsedSeconds)}` : ''}`),
                    item.feishuThreadLink
                      ? h('a', { href: item.feishuThreadLink, target: '_blank', rel: 'noreferrer', style: { fontWeight: 600, color: 'inherit' } }, item.title)
                      : h('span', { style: { fontWeight: 600 } }, item.title),
                  ),
                  item.terminalDetail || item.previewBotText || item.previewUserText
                    ? h('div', { style: { fontSize: 12, opacity: 0.75, marginTop: 4 } },
                      item.previewBotText || item.terminalDetail || `最新提问：${item.previewUserText}`)
                    : null,
                ),
                h('div', { style: { display: 'flex', gap: 6, flexShrink: 0 } },
                  h('button', {
                    disabled: busy,
                    style: { ...btnStyle('default'), whiteSpace: 'nowrap' },
                    onClick: () => runAction(
                      () => callApi('/api/watch', {
                        method: 'POST',
                        headers: { 'content-type': 'application/json' },
                        body: JSON.stringify({
                          action: 'priority',
                          topicKey: item.topicKey,
                          priority: item.priority === 'high' ? 'normal' : 'high',
                        }),
                      }),
                      '已切换优先级',
                    ),
                  }, item.priority === 'high' ? '降为普通' : '设为高优'),
                  h('button', {
                    disabled: busy,
                    style: { ...btnStyle('default'), whiteSpace: 'nowrap' },
                    onClick: () => runAction(
                      () => callApi('/api/watch', {
                        method: 'POST',
                        headers: { 'content-type': 'application/json' },
                        body: JSON.stringify({ action: 'remove', topicKey: item.topicKey }),
                      }),
                      '已取消打标',
                    ),
                  }, '取消打标'),
                ),
              );
            }),
          ),
      ),

      h('div', { style: cardStyle },
        h('div', { style: { display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 10, marginBottom: 10, flexWrap: 'wrap' } },
          h('strong', null, `本机实时活跃会话（共 ${sessions.length} 个，其中 ${watchedList.length} 个已在上方打标清单）`),
          h('label', { style: { display: 'flex', alignItems: 'center', gap: 6, fontSize: 12, cursor: 'pointer', opacity: 0.85 } },
            h('input', {
              type: 'checkbox',
              checked: onlyUnwatched,
              onChange: e => setOnlyUnwatched(e.target.checked),
            }),
            '仅看未打标',
          ),
        ),
        visibleSessions.length === 0
          ? h('div', { style: { opacity: 0.7, fontSize: 13 } }, onlyUnwatched ? '所有活跃会话都已打标。' : '当前没有检测到活跃会话。')
          : h('div', { style: { display: 'grid', gap: 8 } },
            visibleSessions.map(s => {
              const watched = Boolean(watchedMap[s.topicKey]);
              return h('div', {
                key: s.topicKey,
                style: {
                  display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 10,
                  padding: '10px 12px', borderRadius: 8,
                  border: watched ? '1px solid rgba(37, 99, 235, 0.35)' : '1px solid var(--border-color, rgba(128,128,128,0.2))',
                  background: watched ? 'rgba(37, 99, 235, 0.04)' : 'transparent',
                },
              },
                h('div', { style: { minWidth: 0 } },
                  h('div', { style: { display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' } },
                    renderBadge(statusBadge(s)),
                    s.isScheduled ? renderBadge({ text: '定时任务', bg: '#0ea5e922', color: '#0284c7' }) : null,
                    watched ? renderBadge({ text: '已在上方清单', bg: '#2563eb22', color: '#2563eb' }) : null,
                    h('span', { style: { fontSize: 12, opacity: 0.75 } },
                      `${s.botName}${s.chatId && groupNameMap.get(s.chatId) ? ` · ${groupNameMap.get(s.chatId)}` : ''}${s.isWorking ? ` · 耗时 ${fmtDuration(s.elapsedSeconds)}` : ''}`),
                    s.feishuThreadLink
                      ? h('a', { href: s.feishuThreadLink, target: '_blank', rel: 'noreferrer', style: { fontWeight: 600, color: 'inherit' } }, s.title)
                      : h('span', { style: { fontWeight: 600 } }, s.title),
                  ),
                  s.previewBotText || s.previewUserText
                    ? h('div', { style: { fontSize: 12, opacity: 0.72, marginTop: 4 } },
                      s.previewBotText || `最新提问：${s.previewUserText}`)
                    : null,
                ),
                h('button', {
                  disabled: busy,
                  style: { ...btnStyle(watched ? 'default' : 'primary'), whiteSpace: 'nowrap', flexShrink: 0 },
                  onClick: () => runAction(
                    () => callApi('/api/watch', {
                      method: 'POST',
                      headers: { 'content-type': 'application/json' },
                      body: JSON.stringify(watched
                        ? { action: 'remove', topicKey: s.topicKey }
                        : { action: 'add', sessionId: s.sessionId, topicKey: s.topicKey }),
                    }),
                    watched ? '已取消打标' : '已加入值守清单',
                  ),
                }, watched ? '已打标 ✓' : '打标值守'),
              );
            }),
          ),
      ),
    ) : null,

    // Tab 2: Config & Scheduled Windows
    tab === 'rules' && configDraft ? h('div', null,
      h('div', { style: cardStyle },
        h('strong', { style: { display: 'block', marginBottom: 12 } }, '核心触发与防骚扰配置'),
        h('div', { style: { display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(240px, 1fr))', gap: 12 } },
          h('label', { style: { display: 'grid', gap: 4, fontSize: 13 } },
            '执行通知的 Bot App ID',
            h('input', {
              style: inputStyle,
              value: configDraft.notifyBotAppId || '',
              placeholder: 'cli_xxx（留空将在首次指令自动学习）',
              onChange: e => setConfigDraft({ ...configDraft, notifyBotAppId: e.target.value }),
            }),
          ),
          h('label', { style: { display: 'grid', gap: 4, fontSize: 13 } },
            '接收提醒的用户 open_id',
            h('input', {
              style: inputStyle,
              value: configDraft.notifyUserOpenId || '',
              placeholder: 'ou_xxx（留空将在首次指令自动学习）',
              onChange: e => setConfigDraft({ ...configDraft, notifyUserOpenId: e.target.value }),
            }),
          ),
          h('label', { style: { display: 'grid', gap: 4, fontSize: 13 } },
            '手动值守默认提醒级别',
            h('select', {
              style: inputStyle,
              value: configDraft.manualLevel,
              onChange: e => setConfigDraft({ ...configDraft, manualLevel: e.target.value }),
            }, LEVELS.map(l => h('option', { key: l.value, value: l.value }, l.label))),
          ),
          h('label', { style: { display: 'grid', gap: 4, fontSize: 13 } },
            '触发模式',
            h('select', {
              style: inputStyle,
              value: configDraft.triggerMode,
              onChange: e => setConfigDraft({ ...configDraft, triggerMode: e.target.value }),
            },
              h('option', { value: 'all_done' }, '打标任务全部完成时提醒'),
              h('option', { value: 'batch_n' }, '累计满 N 个完成时提醒'),
            ),
          ),
          h('label', { style: { display: 'grid', gap: 4, fontSize: 13 } },
            '批量阈值 N',
            h('input', {
              type: 'number', min: 1, max: 50, style: inputStyle,
              value: configDraft.batchThreshold,
              onChange: e => setConfigDraft({ ...configDraft, batchThreshold: Number(e.target.value) }),
            }),
          ),
          h('label', { style: { display: 'grid', gap: 4, fontSize: 13 } },
            '响铃短消息自动撤回秒数（防 ⚡ 残留，0=不撤回）',
            h('input', {
              type: 'number', min: 0, max: 300, style: inputStyle,
              value: configDraft.autoRecallBuzzSec,
              onChange: e => setConfigDraft({ ...configDraft, autoRecallBuzzSec: Number(e.target.value) }),
            }),
          ),
          h('label', { style: { display: 'grid', gap: 4, fontSize: 13 } },
            '手动值守兜底截止时间 (HH:MM，空=不限)',
            h('input', {
              style: inputStyle,
              value: configDraft.deadlineTime || '',
              placeholder: '08:00',
              onChange: e => setConfigDraft({ ...configDraft, deadlineTime: e.target.value }),
            }),
          ),
          h('label', { style: { display: 'grid', gap: 4, fontSize: 13 } },
            '僵尸会话过滤阈值（小时）',
            h('input', {
              type: 'number', min: 1, max: 72, style: inputStyle,
              value: configDraft.staleWorkingHours,
              onChange: e => setConfigDraft({ ...configDraft, staleWorkingHours: Number(e.target.value) }),
            }),
          ),
        ),
        h('div', { style: { display: 'flex', flexWrap: 'wrap', gap: 16, marginTop: 14, fontSize: 13 } },
          h('label', { style: { display: 'flex', alignItems: 'center', gap: 6 } },
            h('input', {
              type: 'checkbox',
              checked: Boolean(configDraft.alertOnNeedsYou),
              onChange: e => setConfigDraft({ ...configDraft, alertOnNeedsYou: e.target.checked }),
            }),
            '遇到 needs_you / 中断时提前提醒',
          ),
          h('label', { style: { display: 'flex', alignItems: 'center', gap: 6 } },
            h('input', {
              type: 'checkbox',
              checked: Boolean(configDraft.autoDisableAfterAlert),
              onChange: e => setConfigDraft({ ...configDraft, autoDisableAfterAlert: e.target.checked }),
            }),
            '手动值守触发 1 次后自动关闭',
          ),
          h('label', { style: { display: 'flex', alignItems: 'center', gap: 6 } },
            h('input', {
              type: 'checkbox',
              checked: Boolean(configDraft.autoSnapshotOnEmptyWatch),
              onChange: e => setConfigDraft({ ...configDraft, autoSnapshotOnEmptyWatch: e.target.checked }),
            }),
            '无打标时开启值守自动快照当前在跑任务',
          ),
          h('label', { style: { display: 'flex', alignItems: 'center', gap: 6 } },
            h('input', {
              type: 'checkbox',
              checked: Boolean(configDraft.autoCleanNotified),
              onChange: e => setConfigDraft({ ...configDraft, autoCleanNotified: e.target.checked }),
            }),
            '通知送达后自动移出已结束话题（保留历史记录）',
          ),
        ),
      ),

      h('div', { style: cardStyle },
        h('strong', { style: { display: 'block', marginBottom: 10 } }, '默认自动打标（持续纳新）'),
        h('div', { style: { display: 'flex', flexWrap: 'wrap', gap: 12, alignItems: 'center', marginBottom: 12 } },
          h('label', { style: { display: 'flex', alignItems: 'center', gap: 8, fontSize: 13 } },
            '默认打标模式',
            h('select', {
              style: inputStyle,
              value: configDraft.autoWatchMode || 'off',
              onChange: e => setConfigDraft({ ...configDraft, autoWatchMode: e.target.value }),
            },
              h('option', { value: 'off' }, '关闭（仅手动 /watch 或快照）'),
              h('option', { value: 'groups' }, '指定群内新话题默认打标（推荐）'),
              h('option', { value: 'all' }, '全部群新话题默认打标'),
            ),
          ),
          h('span', { style: { fontSize: 12, opacity: 0.72 } },
            '命中群内新启动的非僵尸普通任务会自动加入清单（定时任务默认跳过）；手动取消打标的话题不会重复复活。也可在群内发 /watchman group on 快捷加入。'),
        ),
        (configDraft.autoWatchMode || 'off') === 'groups' ? h('div', { style: { display: 'grid', gap: 10 } },
          h('div', { style: { display: 'flex', flexWrap: 'wrap', gap: 8, alignItems: 'center' } },
            h('input', {
              style: { ...inputStyle, minWidth: 220 },
              placeholder: '搜索群名或 oc_xxx…',
              value: groupSearch,
              onChange: e => setGroupSearch(e.target.value),
            }),
            h('input', {
              style: { ...inputStyle, minWidth: 220 },
              placeholder: '手动添加群 ID（oc_xxx）',
              value: manualChatId,
              onChange: e => setManualChatId(e.target.value),
            }),
            h('button', {
              type: 'button',
              style: btnStyle('default'),
              onClick: () => {
                const cid = manualChatId.trim();
                if (!/^oc_[A-Za-z0-9_-]+$/.test(cid)) {
                  setError('请输入有效的群 ID（以 oc_ 开头）');
                  return;
                }
                const set = new Set(configDraft.autoWatchChatIds ?? []);
                set.add(cid);
                setConfigDraft({ ...configDraft, autoWatchChatIds: [...set] });
                setManualChatId('');
                setError('');
              },
            }, '+ 添加群 ID'),
          ),
          h('div', {
            style: {
              maxHeight: 240, overflowY: 'auto', display: 'grid', gap: 6,
              padding: 8, borderRadius: 8, border: '1px solid var(--border-color, rgba(128,128,128,0.22))',
            },
          },
            sortedGroups.length === 0
              ? h('div', { style: { fontSize: 12, opacity: 0.7 } }, '暂无可选群聊，可直接输入 oc_xxx 或在目标群里发送 /watchman group on。')
              : sortedGroups.map(g => h('label', {
                key: g.chatId,
                style: {
                  display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8,
                  padding: '6px 8px', borderRadius: 6, cursor: 'pointer',
                  background: g.selected ? 'rgba(37, 99, 235, 0.1)' : 'transparent',
                  fontSize: 13,
                },
              },
                h('span', { style: { display: 'flex', alignItems: 'center', gap: 8 } },
                  h('input', {
                    type: 'checkbox',
                    checked: g.selected,
                    onChange: e => {
                      const set = new Set(configDraft.autoWatchChatIds ?? []);
                      if (e.target.checked) set.add(g.chatId); else set.delete(g.chatId);
                      setConfigDraft({ ...configDraft, autoWatchChatIds: [...set] });
                    },
                  }),
                  h('strong', null, g.name),
                  g.hasActive ? renderBadge({ text: '有活跃会话', bg: '#16a34a22', color: '#16a34a' }) : null,
                ),
                h('code', { style: { fontSize: 11, opacity: 0.65 } }, g.chatId),
              )),
          ),
        ) : null,
      ),

      h('div', { style: cardStyle },
        h('div', { style: { display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 12 } },
          h('strong', null, '固定时段值守排班'),
          h('button', {
            style: btnStyle('default'),
            onClick: () => setConfigDraft({
              ...configDraft,
              schedules: [
                ...(configDraft.schedules ?? []),
                {
                  id: `win-${Date.now().toString(36)}`,
                  name: '新值守时段',
                  enabled: true,
                  days: [1, 2, 3, 4, 5],
                  start: '18:30',
                  end: '22:00',
                  level: 'app',
                  autoSnapshot: false,
                  maxAlerts: 0,
                },
              ],
            }),
          }, '+ 添加时段'),
        ),
        (configDraft.schedules ?? []).map((sched, idx) => h('div', {
          key: sched.id,
          style: {
            padding: 12, borderRadius: 8, marginBottom: 10,
            border: '1px solid var(--border-color, rgba(128,128,128,0.22))',
            display: 'grid', gap: 10,
          },
        },
          h('div', { style: { display: 'flex', flexWrap: 'wrap', gap: 8, alignItems: 'center' } },
            h('input', {
              type: 'checkbox',
              checked: Boolean(sched.enabled),
              onChange: e => {
                const next = [...configDraft.schedules];
                next[idx] = { ...sched, enabled: e.target.checked };
                setConfigDraft({ ...configDraft, schedules: next });
              },
            }),
            h('input', {
              style: { ...inputStyle, width: 140 },
              value: sched.name,
              onChange: e => {
                const next = [...configDraft.schedules];
                next[idx] = { ...sched, name: e.target.value };
                setConfigDraft({ ...configDraft, schedules: next });
              },
            }),
            h('input', {
              style: { ...inputStyle, width: 82 },
              value: sched.start,
              onChange: e => {
                const next = [...configDraft.schedules];
                next[idx] = { ...sched, start: e.target.value };
                setConfigDraft({ ...configDraft, schedules: next });
              },
            }),
            h('span', null, '→'),
            h('input', {
              style: { ...inputStyle, width: 82 },
              value: sched.end,
              onChange: e => {
                const next = [...configDraft.schedules];
                next[idx] = { ...sched, end: e.target.value };
                setConfigDraft({ ...configDraft, schedules: next });
              },
            }),
            h('button', {
              type: 'button',
              style: btnStyle(sched.start === sched.end ? 'primary' : 'default'),
              onClick: () => {
                const next = [...configDraft.schedules];
                next[idx] = { ...sched, start: '00:00', end: '00:00' };
                setConfigDraft({ ...configDraft, schedules: next });
              },
            }, '全天 24h'),
            h('select', {
              style: inputStyle,
              value: sched.level,
              onChange: e => {
                const next = [...configDraft.schedules];
                next[idx] = { ...sched, level: e.target.value };
                setConfigDraft({ ...configDraft, schedules: next });
              },
            }, LEVELS.map(l => h('option', { key: l.value, value: l.value }, l.label))),
            h('label', { style: { fontSize: 12, display: 'flex', alignItems: 'center', gap: 4 } },
              '上限(0=不限)',
              h('input', {
                type: 'number', min: 0, max: 100,
                style: { ...inputStyle, width: 58 },
                value: sched.maxAlerts ?? 1,
                onChange: e => {
                  const next = [...configDraft.schedules];
                  next[idx] = { ...sched, maxAlerts: Number(e.target.value) };
                  setConfigDraft({ ...configDraft, schedules: next });
                },
              }),
            ),
            h('label', { style: { fontSize: 12, display: 'flex', alignItems: 'center', gap: 4 } },
              h('input', {
                type: 'checkbox',
                checked: Boolean(sched.autoSnapshot),
                onChange: e => {
                  const next = [...configDraft.schedules];
                  next[idx] = { ...sched, autoSnapshot: e.target.checked };
                  setConfigDraft({ ...configDraft, schedules: next });
                },
              }),
              '自动快照',
            ),
            h('button', {
              style: btnStyle('default'),
              onClick: () => setConfigDraft({
                ...configDraft,
                schedules: configDraft.schedules.filter((_, i) => i !== idx),
              }),
            }, '删除'),
          ),
          h('div', { style: { display: 'flex', gap: 6, flexWrap: 'wrap', fontSize: 12 } },
            WEEKDAYS.map((dayLabel, dayNum) => {
              const active = (sched.days ?? []).includes(dayNum);
              return h('button', {
                key: dayNum,
                type: 'button',
                style: {
                  padding: '3px 8px',
                  borderRadius: 5,
                  border: '1px solid var(--border-color, rgba(128,128,128,0.35))',
                  background: active ? '#2563eb' : 'transparent',
                  color: active ? '#fff' : 'inherit',
                  cursor: 'pointer',
                  fontSize: 12,
                },
                onClick: () => {
                  const set = new Set(sched.days ?? []);
                  if (set.has(dayNum)) set.delete(dayNum); else set.add(dayNum);
                  const next = [...configDraft.schedules];
                  next[idx] = { ...sched, days: [...set].sort((a, b) => a - b) };
                  setConfigDraft({ ...configDraft, schedules: next });
                },
              }, `周${dayLabel}`);
            }),
          ),
        )),
        h('button', {
          disabled: busy,
          style: btnStyle('primary'),
          onClick: () => runAction(
            () => callApi('/api/config', {
              method: 'PUT',
              headers: { 'content-type': 'application/json' },
              body: JSON.stringify(configDraft),
            }),
            '配置已保存并立即生效',
          ),
        }, '保存全部配置'),
      ),
    ) : null,

    // Tab 3: History
    tab === 'history' ? h('div', { style: cardStyle },
      h('strong', { style: { display: 'block', marginBottom: 10 } }, '最近触发与提醒记录'),
      history.length === 0
        ? h('div', { style: { opacity: 0.7, fontSize: 13 } }, '暂无触发记录。')
        : h('div', { style: { display: 'grid', gap: 10 } },
          history.map(entry => {
            const reasonText = REASON_LABEL_MAP[entry.reason] || entry.reason;
            const levelText = LEVEL_LABEL_MAP[entry.level] || entry.level;
            const entryItems = Array.isArray(entry.items) ? entry.items : [];
            return h('div', {
              key: entry.id,
              style: {
                padding: '12px 14px', borderRadius: 8,
                border: '1px solid var(--border-color, rgba(128,128,128,0.22))',
                fontSize: 13,
              },
            },
              h('div', { style: { display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap' } },
                renderBadge(entry.ok
                  ? { text: '已送达', bg: '#16a34a22', color: '#16a34a' }
                  : { text: '失败', bg: '#dc262622', color: '#dc2626' }),
                h('strong', null, `${reasonText} · ${levelText} · 本次 ${entry.itemCount ?? entryItems.length} 项`),
                h('span', { style: { opacity: 0.7, fontSize: 12 } },
                  `${new Date(entry.at).toLocaleString()} (${entry.method})${entry.windowKey ? ` · ${entry.windowKey}` : ''}`),
              ),
              entryItems.length > 0
                ? h('div', {
                  style: {
                    marginTop: 8,
                    paddingTop: 8,
                    borderTop: '1px dashed var(--border-color, rgba(128,128,128,0.2))',
                    display: 'grid',
                    gap: 6,
                  },
                },
                entryItems.map((it, idx) => {
                  const ref = liveSessionMap.get(it.topicKey) || watchedMap[it.topicKey] || null;
                  const link = it.feishuThreadLink || ref?.feishuThreadLink || null;
                  const chatId = it.chatId || ref?.chatId || (typeof it.topicKey === 'string' && it.topicKey.startsWith('oc_') ? it.topicKey.split(':')[0] : '');
                  const groupName = chatId ? groupNameMap.get(chatId) : '';
                  const isLegacyTitle = typeof it.title === 'string' && (
                    /\([0-9a-f]{8}\)$/.test(it.title)
                    || /<\/?[a-zA-Z][a-zA-Z0-9:_-]*(?:\s|$|>)/.test(it.title)
                    || it.title.startsWith('@')
                  );
                  const displayTitle = (!it.title || isLegacyTitle) && ref?.title ? ref.title : (it.title || it.topicKey);
                  const detail = it.terminalDetail || ref?.previewBotText || null;
                  return h('div', {
                    key: `${entry.id}-${it.topicKey || idx}`,
                    style: { display: 'grid', gap: 2, paddingLeft: 4 },
                  },
                    h('div', { style: { display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' } },
                      renderBadge(statusBadge({ terminalState: it.terminalState || 'completed' })),
                      h('span', { style: { fontSize: 12, opacity: 0.75 } },
                        `${it.botName || ref?.botName || 'bot'}${groupName ? ` · ${groupName}` : ''}`),
                      link
                        ? h('a', {
                          href: link,
                          target: '_blank',
                          rel: 'noreferrer',
                          style: { fontWeight: 600, color: '#2563eb', textDecoration: 'underline' },
                        }, `${displayTitle} ↗`)
                        : h('span', { style: { fontWeight: 600 } }, displayTitle),
                    ),
                    detail ? h('div', { style: { fontSize: 12, opacity: 0.72, paddingLeft: 2 } }, detail) : null,
                  );
                }))
                : null,
              entry.error ? h('div', { style: { color: '#dc2626', fontSize: 12, marginTop: 6 } }, entry.error) : null,
            );
          }),
        ),
    ) : null,
  );
}
