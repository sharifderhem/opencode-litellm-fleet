import type { Rpc } from "@opencode/plugin/rpc"

const id = { type: "object", properties: { id: { type: "string" } }, required: ["id"], additionalProperties: false } as const

export const Fleet = {
  id: "fleet-notify",
  methods: {
    // The desktop drops a null argument, so gui/init.js sends {}.
    list: { input: { type: ["null", "object"] }, output: { type: "array", items: { type: "object" } } },
    seen: { input: id, output: { type: "null" } },
    notice: { input: { type: "null" }, output: { type: ["string", "null"] } },
    acknowledge: { input: id, output: { type: "object", properties: { ok: { type: "boolean" } }, required: ["ok"] } },
  },
  events: {},
} as const satisfies Rpc.Definition
