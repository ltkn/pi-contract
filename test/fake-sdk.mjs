// A stand-in for @earendil-works/pi-coding-agent's SDK surface, injected
// into runTry/runExplore by tests via their `sdk` option. Records what it
// was given on globalThis and answers with one canned assistant message.
// Questions containing "hang" never settle their prompt (deadline tests);
// "slow" prompts delay 250ms while tracking peak concurrency (semaphore tests).
//
// The loader mimics the real SDK's contract: extension factories and the
// system prompt materialise only on reload(), and createAgentSession does
// NOT reload a caller-supplied loader. A Contract regression that stops
// reloading therefore fails here the way it would in production.
export class DefaultResourceLoader {
  constructor(options) {
    this.options = options;
    this.reloaded = false;
    globalThis.__contractLoaderOptions = options;
    globalThis.__contractLoaderReloaded = false;
  }
  async reload() {
    this.reloaded = true;
    globalThis.__contractLoaderReloaded = true;
    const pi = { on() {} };
    for (const entry of this.options.extensionFactories ?? []) entry.factory(pi);
  }
  getExtensions() {
    if (!this.reloaded) return { extensions: [], errors: [] };
    return {
      extensions: (this.options.extensionFactories ?? []).map((f) => ({ path: `<inline:${f.name}>` })),
      errors: [],
    };
  }
  getSystemPrompt() {
    return this.reloaded ? this.options.systemPrompt : undefined;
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
export const SettingsManager = {
  create(cwd, agentDir, options) {
    const manager = { cwd, agentDir, options };
    globalThis.__contractSettingsManager = manager;
    return manager;
  },
};
export const ModelRuntime = {
  async create() {
    const configs = new Map();
    const natives = new Map();
    return {
      registerProvider(id, config) {
        configs.set(id, config);
        globalThis.__contractRegisteredProviders = [...(globalThis.__contractRegisteredProviders ?? []), id];
      },
      registerNativeProvider(provider) {
        natives.set(provider?.id ?? provider?.name, provider);
        globalThis.__contractRegisteredProviders = [...(globalThis.__contractRegisteredProviders ?? []), provider?.id ?? provider?.name];
      },
      getModel(providerId, modelId) {
        const config = configs.get(providerId);
        if (config) {
          const models = config.models ?? [];
          return models.some((m) => (typeof m === "string" ? m === modelId : m?.id === modelId)) ? { provider: providerId, id: modelId } : undefined;
        }
        if (natives.has(providerId)) return { provider: providerId, id: modelId };
        // A bare runtime with no registrations anywhere resolves nothing,
        // like the real SDK: tests that need a model register it.
        return globalThis.__contractFakeModels?.[`${providerId}/${modelId}`];
      },
      async dispose() {
        globalThis.__contractRuntimeDisposed = (globalThis.__contractRuntimeDisposed ?? 0) + 1;
      },
    };
  },
};
export function getAgentDir() {
  return "/tmp/contract-test-agent";
}
export async function createAgentSession(options) {
  globalThis.__contractSessionOptions = options;
  globalThis.__contractFakePrompts = [];
  const listeners = new Set();
  let promptCount = 0;
  let scenario = "normal";
  const emit = (event) => {
    for (const fn of listeners) fn(event);
  };
  const message = (body) => ({
    type: "message_end",
    message: { role: "assistant", content: [{ type: "text", text: body }], stopReason: "stop" },
  });
  const session = {
    async prompt(text = "") {
      promptCount++;
      globalThis.__contractFakePrompts = [...(globalThis.__contractFakePrompts ?? []), String(text)];
      if (promptCount === 1) {
        const first = String(text);
        if (first.includes("cutoff-answer")) scenario = "cutoff-answer";
        else if (first.includes("cutoff-reasoning")) scenario = "cutoff-reasoning";
        else if (first.includes("cutoff-forever")) scenario = "cutoff-forever";
        else if (first.includes("autoretried")) scenario = "autoretried";
        else if (first.includes("textcall")) scenario = "textcall";
        else if (first.includes("codeblock")) scenario = "codeblock";
        else if (first.includes("hang")) scenario = "hang";
        else if (first.includes("slow")) scenario = "slow";
        else if (first.includes("chatty")) scenario = "chatty";
      }
      if (scenario === "hang") {
        emit({ type: "message_end", message: { role: "assistant", content: [{ type: "text", text: "partial finding before the hang" }] } });
        await new Promise(() => {});
      }
      if (scenario === "slow") {
        globalThis.__contractFakeActive = (globalThis.__contractFakeActive ?? 0) + 1;
        globalThis.__contractFakeMax = Math.max(globalThis.__contractFakeMax ?? 0, globalThis.__contractFakeActive);
        await new Promise((r) => setTimeout(r, 250));
        globalThis.__contractFakeActive--;
      }
      if (scenario === "autoretried") {
        // Pi's own recoverable-length compaction retries inside one prompt:
        // the cut message is followed by an accepted answer before prompt() resolves.
        emit({
          type: "message_end",
          message: { role: "assistant", content: [{ type: "text", text: "PARTIAL CUT ANSWER" }], stopReason: "length", usage: { output: 1000 } },
        });
        emit(message("## Conclusion\nRecovered answer."));
        return;
      }
      if (scenario === "cutoff-forever") {
        emit({
          type: "message_end",
          message: { role: "assistant", content: [{ type: "text", text: "PARTIAL CUT ANSWER" }], stopReason: "length" },
        });
        return;
      }
      if (scenario === "cutoff-answer" && promptCount === 1) {
        emit({
          type: "message_end",
          message: {
            role: "assistant",
            content: [{ type: "text", text: "PARTIAL CUT ANSWER" }],
            stopReason: "length",
            usage: { output: 32000 },
          },
        });
        return;
      }
      if (scenario === "cutoff-reasoning" && promptCount === 1) {
        emit({
          type: "message_end",
          message: {
            role: "assistant",
            content: [{ type: "thinking", thinking: "still thinking..." }],
            stopReason: "length",
            usage: { output: 16000 },
          },
        });
        return;
      }
      if (scenario === "textcall" && promptCount === 1) {
        emit({
          type: "message_end",
          message: {
            role: "assistant",
            content: [{ type: "text", text: '<tool_call>\n{"name": "bash", "arguments": {"command": "ls"}}\n</tool_call>' }],
            stopReason: "stop",
          },
        });
        return;
      }
      if (scenario === "codeblock") {
        emit(message('Example:\n```json\n{"name": "bash", "arguments": {}}\n```\nDone.'));
        return;
      }
      if (scenario === "chatty") {
        // Narration before a tool call, then the real answer after it.
        emit(message("Let me check that for you — running a quick probe now."));
        emit({ type: "tool_execution_start", toolName: "bash", toolCallId: "chatty-call" });
        emit(message("## Conclusion\nIt works."));
        return;
      }
      if (scenario === "cutoff-answer" || scenario === "cutoff-reasoning" || scenario === "textcall") {
        emit(message("## Conclusion\nShort answer."));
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
