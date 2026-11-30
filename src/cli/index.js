export default {
  'watchman:hello': {
    description: 'Print a hello response from Watchman.',
    run(ctx) {
      return JSON.stringify({
        ok: true,
        pluginId: ctx.pluginId,
        args: ctx.args,
      });
    },
  },

  'watchman:set-config': {
    description: 'Write a demo value into the plugin config file.',
    run(ctx) {
      const value = ctx.args[0] ?? 'configured';
      ctx.api.config.set('demo.value', value);
      return `Watchman config demo.value=${value}`;
    },
  },

  'watchman:show-config': {
    description: 'Read values from the plugin config file.',
    run(ctx) {
      return JSON.stringify(ctx.api.config.get() ?? {});
    },
  },
};

