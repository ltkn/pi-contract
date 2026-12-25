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
  const listeners = new Set();
  const session = {
    async prompt(text = "") {
      if (String(text).includes("hang")) {
        const emitHang = (event) => {
          for (const fn of listeners) fn(event);
        };
        emitHang({ type: "message_end", message: { role: "assistant", content: [{ type: "text", text: "partial finding before the hang" }] } });
        await new Promise(() => {});
      }
      if (String(text).includes("slow")) {
        globalThis.__contractFakeActive = (globalThis.__contractFakeActive ?? 0) + 1;
        globalThis.__contractFakeMax = Math.max(globalThis.__contractFakeMax ?? 0, globalThis.__contractFakeActive);
        await new Promise((r) => setTimeout(r, 250));
        globalThis.__contractFakeActive--;
      }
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
