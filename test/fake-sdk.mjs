// A stand-in for @earendil-works/pi-coding-agent's SDK surface that
// extensions/contract/try.ts loads via CONTRACT_SDK_MODULE. Records what it
// was given on globalThis and answers with one canned assistant message.
export class DefaultResourceLoader {
  constructor(options) {
    globalThis.__contractLoaderOptions = options;
  }
}
export const SessionManager = {
  create() {
    return {};
  },
  inMemory() {
    return {};
  },
};
export const ModelRuntime = {
  async create() {
    return { getModel: () => ({}) };
  },
};
export function getAgentDir() {
  return "/tmp/contract-test-agent";
}
export async function createAgentSession(options) {
  globalThis.__contractSessionOptions = options;
  const listeners = new Set();
  const session = {
    async prompt() {
      const event = {
        type: "message_end",
        message: {
          role: "assistant",
          content: [{ type: "text", text: "## Conclusion\nIt works." }],
        },
      };
      for (const fn of listeners) fn(event);
    },
    subscribe(fn) {
      listeners.add(fn);
      return () => listeners.delete(fn);
    },
    async steer() {},
    async abort() {},
    dispose() {},
  };
  return { session };
}
