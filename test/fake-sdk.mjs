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
    async prompt(text = "") {
      const emit = (event) => {
        for (const fn of listeners) fn(event);
      };
      const message = (body) => ({
        type: "message_end",
        message: { role: "assistant", content: [{ type: "text", text: body }] },
      });
      if (String(text).includes("chatty")) {
        // Narration before a tool call, then the real answer after it.
        emit(message("Let me check that for you — running a quick probe now."));
        emit({ type: "tool_execution_start", toolName: "bash", toolCallId: "chatty-call" });
        emit(message("## Conclusion\nIt works."));
        return;
      }
      emit(message("## Conclusion\nIt works."));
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
