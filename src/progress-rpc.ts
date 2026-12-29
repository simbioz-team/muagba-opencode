import { Rpc } from "@opencode/plugin/rpc"

export const Progress = Rpc.define({
  id: "muagba.progress",
  methods: {
    snapshot: {
      input: {
        type: "object",
        properties: {
          sessionID: { type: "string" }, feature: { type: "string" },
          links: { type: "array", items: { type: "string" } },
          monitor: { type: "boolean" },
        },
        required: ["sessionID"],
        additionalProperties: false,
      },
      output: {
        type: "object",
        properties: {
          monitor: {
            type: "array", items: {
              type: "object", additionalProperties: false,
              required: ["id", "section", "text"],
              properties: {
                id: { type: "string" }, parent: { type: "string" }, section: { type: "string" },
                text: { type: "string" }, wide: { type: "string" }, note: { type: "string" },
                tone: { type: "string" }, open: { type: "boolean" },
              },
            },
          },
          assignments: {
            type: "array",
            items: {
              type: "object", required: ["id", "stale"], additionalProperties: false,
              properties: {
                id: { type: "string" }, key: { type: "string" }, stale: { type: "boolean" },
                local: {
                  type: "object", required: ["attempts", "tokens"], additionalProperties: false,
                  properties: { attempts: { type: "integer" }, tokens: { type: ["number", "null"] } },
                },
                card: {
                  type: "object", additionalProperties: false,
                  required: ["id", "key", "title", "status", "done", "total", "steps", "at"],
                  properties: {
                    id: { type: "string" }, key: { type: "string" }, title: { type: "string" },
                    status: { type: "string" }, waiting: { type: "string" }, done: { type: "integer" }, total: { type: "integer" },
                    at: { type: "integer" },
                    steps: { type: "array", items: {
                      type: "object", required: ["position", "title", "state"], additionalProperties: false,
                      properties: { id: { type: "string" }, round: { type: "integer" }, position: { type: "integer" }, title: { type: "string" }, state: { type: "string" } },
                    } },
                  },
                },
              },
            },
          },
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
