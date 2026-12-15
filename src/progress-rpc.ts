import { Rpc } from "@opencode/plugin/rpc"

export const Progress = Rpc.define({
  id: "muagba.progress",
  methods: {
    snapshot: {
      input: {
        type: "object",
        properties: { sessionID: { type: "string" }, feature: { type: "string" } },
        required: ["sessionID"],
        additionalProperties: false,
      },
      output: {
        type: "object",
        properties: {
          progress: {
            anyOf: [
              { type: "null" },
              {
                type: "object",
                properties: {
                  feature: { type: "string" },
                  tasks: {
                    type: "array",
                    items: {
                      type: "object",
                      properties: {
                        id: { type: "string" },
                        title: { type: "string" },
                        status: { enum: ["done", "running", "checking", "blocked", "accepted", "pending"] },
                        roles: { type: "array", items: { type: "string" } },
                        tokens: { type: ["number", "null"] },
                      },
                      required: ["id", "title", "status", "roles", "tokens"],
                      additionalProperties: false,
                    },
                  },
                },
                required: ["feature", "tasks"],
                additionalProperties: false,
              },
            ],
          },
        },
        required: ["progress"],
        additionalProperties: false,
      },
    },
  },
  events: {},
})
