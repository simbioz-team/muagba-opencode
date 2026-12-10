import { Plugin } from "@opencode/plugin/tui"

export default Plugin.define({
  id: "muagba.base.tui",
  setup(context) {
    context.keymap.layer(() => ({
      mode: "global",
      commands: [
        {
          id: "muagba.progress",
          title: "MUAGBA progress",
          group: "MUAGBA",
          slash: { name: "progress" },
          run: async () => {
            context.ui.toast.show({
              message: "MUAGBA: панель задач ещё не портирована (WP10)",
            })
          },
        },
      ],
    }))
  },
})
