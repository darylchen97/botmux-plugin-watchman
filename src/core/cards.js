import { resolveActiveDuty } from './evaluator.js';

const LEVEL_NAMES = {
  summary: '飞书汇总',
  app: '应用内加急',
  sms: '短信加急',
  phone: '电话加急',
};

const MODE_NAMES = {
  all_done: '全部完成',
  batch_n: '批量满N个',
};

function itemStatusTag(item) {
  if (item.terminalState === 'completed') return '✅ 已完成';
  if (item.terminalState === 'needs_you') return '⚠️ 待处理';
  if (item.terminalState === 'interrupted') return '❌ 中断';
  if (item.terminalState === 'closed') return '☑️ 已关闭';
  if (item.lastTurn === 'working' || item.lastTaskKind === 'working') {
    return item.isStaleWorking ? '🟠 长挂疑似僵尸' : '🔄 运行中';
  }
  if (!item.everSeenWorking) return '💤 待新轮次';
  return '⏳ 追踪中';
}

function callbackButton(label, action, extraValue = {}, type = 'default') {
  return {
    tag: 'button',
    text: { tag: 'plain_text', content: label },
    type,
    behaviors: [
      {
        type: 'callback',
        value: {
          action,
          ...extraValue,
        },
      },
    ],
  };
}

function buttonRow(buttons) {
  return {
    tag: 'column_set',
    flex_mode: 'none',
    horizontal_spacing: '8px',
    columns: buttons.map(button => ({
      tag: 'column',
      width: 'auto',
      elements: [button],
    })),
  };
}

export function buildControlCard(state, options = {}) {
  const dutyCtx = resolveActiveDuty(state);
  const watchedList = Object.values(state.watched);
  const workingCount = watchedList.filter(i => !i.terminalState).length;
  const doneCount = watchedList.length - workingCount;
  const { config } = state;

  const headerTemplate = dutyCtx.active ? 'green' : 'blue';
  const headerTitle = dutyCtx.active
    ? `🛡️ Watchman 值守哨兵 · ${dutyCtx.label}`
    : '🛡️ Watchman 值守哨兵 · 待机中';

  const modeLabel = config.triggerMode === 'batch_n'
    ? `每满 ${config.batchThreshold} 个完成`
    : '全部完成';

  const autoWatchLabel = config.autoWatchMode === 'all'
    ? '全部群自动打标'
    : config.autoWatchMode === 'groups'
      ? `指定 ${(config.autoWatchChatIds ?? []).length} 个群自动打标`
      : '仅手动打标';

  const summaryLines = [
    `**提醒级别**：${LEVEL_NAMES[dutyCtx.level] || dutyCtx.level}　｜　**触发条件**：${modeLabel}`,
    `**默认打标**：${autoWatchLabel}　｜　**卡住提前叫**：${config.alertOnNeedsYou ? '开启' : '关闭'}`,
    `**已打标话题**：共 ${watchedList.length} 个（进行中 ${workingCount} / 已结束 ${doneCount}）`,
  ];

  if (options.notice) {
    summaryLines.push(`\n> ${options.notice}`);
  }

  const elements = [
    {
      tag: 'markdown',
      content: summaryLines.join('\n'),
    },
  ];

  if (watchedList.length > 0) {
    const topicLines = watchedList.slice(0, 12).map((item) => {
      const bot = item.botName || item.larkAppId || 'bot';
      const prio = item.priority === 'high' ? ' 🔥' : '';
      const notified = item.notifiedAt ? '（已通知）' : '';
      const titleText = item.feishuThreadLink
        ? `[${item.title}](${item.feishuThreadLink})`
        : item.title;
      return `- ${itemStatusTag(item)}${prio} \`${bot}\` ${titleText}${notified}`;
    });
    if (watchedList.length > 12) {
      topicLines.push(`- … 还有 ${watchedList.length - 12} 个话题（可在 Dashboard 完整查看）`);
    }
    elements.push({ tag: 'hr' });
    elements.push({
      tag: 'markdown',
      content: topicLines.join('\n'),
    });
  } else {
    elements.push({ tag: 'hr' });
    elements.push({
      tag: 'markdown',
      content: '当前还没有打标的话题。在重要话题里发 `/watch`，或点下方按钮一键快照当前正在跑的任务。',
    });
  }

  const enabledSchedules = (config.schedules ?? []).filter(s => s.enabled);
  if (enabledSchedules.length > 0) {
    const schedText = enabledSchedules
      .map(s => `${s.name} ${s.start === s.end ? '全天 24h' : `${s.start}-${s.end}`} (${LEVEL_NAMES[s.level] || s.level})`)
      .join('；');
    elements.push({
      tag: 'markdown',
      content: `**已启用定时窗口**：${schedText}`,
    });
  }

  elements.push({ tag: 'hr' });
  elements.push(buttonRow([
    callbackButton(
      state.duty.manualEnabled ? '关闭值守' : '开启值守',
      'watchman:toggle_duty',
      { target: state.duty.manualEnabled ? 'off' : 'on' },
      state.duty.manualEnabled ? 'danger' : 'primary',
    ),
    callbackButton('快照在跑任务', 'watchman:snapshot_working', {}, 'default'),
    callbackButton('刷新状态', 'watchman:refresh', {}, 'default'),
  ]));

  const nextLevelMap = { phone: 'app', app: 'sms', sms: 'summary', summary: 'phone' };
  const nextLevel = nextLevelMap[config.manualLevel] || 'phone';
  const nextMode = config.triggerMode === 'all_done' ? 'batch_n' : 'all_done';

  const row2 = [
    callbackButton(`切级别→${LEVEL_NAMES[nextLevel]}`, 'watchman:set_level', { level: nextLevel }, 'default'),
    callbackButton(`切模式→${MODE_NAMES[nextMode]}`, 'watchman:set_mode', { mode: nextMode }, 'default'),
  ];
  if (doneCount > 0) {
    row2.push(callbackButton('清理已完成', 'watchman:clear_done', {}, 'default'));
  }
  elements.push(buttonRow(row2));

  return {
    schema: '2.0',
    config: {
      wide_screen_mode: true,
    },
    header: {
      template: headerTemplate,
      title: {
        tag: 'plain_text',
        content: headerTitle,
      },
    },
    body: {
      elements,
    },
  };
}

export function buildWatchMarkedCard(state, item) {
  const dutyCtx = resolveActiveDuty(state);
  const bot = item.botName || item.larkAppId || '当前 Bot';
  const prio = item.priority === 'high' ? '高优（🔥）' : '普通';
  const dutyLine = dutyCtx.active
    ? `当前值守状态：**${dutyCtx.label}**（提醒级别：${LEVEL_NAMES[dutyCtx.level] || dutyCtx.level}）`
    : '当前值守开关 **未开启**，点击下方按钮可立即开始值守。';

  return {
    schema: '2.0',
    config: { wide_screen_mode: true },
    header: {
      template: 'turquoise',
      title: {
        tag: 'plain_text',
        content: '📌 已加入 Watchman 值守清单',
      },
    },
    body: {
      elements: [
        {
          tag: 'markdown',
          content: [
            `**话题**：${item.title}`,
            `**所属 Bot**：\`${bot}\`　｜　**优先级**：${prio}　｜　**状态**：${itemStatusTag(item)}`,
            dutyLine,
          ].join('\n'),
        },
        { tag: 'hr' },
        buttonRow([
          callbackButton(
            state.duty.manualEnabled ? '关闭值守' : '立即开启值守',
            'watchman:toggle_duty',
            { target: state.duty.manualEnabled ? 'off' : 'on' },
            state.duty.manualEnabled ? 'default' : 'primary',
          ),
          callbackButton('取消此话题打标', 'watchman:unwatch_topic', { topicKey: item.topicKey }, 'default'),
          callbackButton('打开完整面板', 'watchman:refresh', {}, 'default'),
        ]),
      ],
    },
  };
}
