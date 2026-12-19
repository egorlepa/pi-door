import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

export type Handler = (...args: any[]) => any;

export interface MockPi {
  pi: any;
  handlers: Map<string, Handler[]>;
  tools: Map<string, any>;
  commands: Map<string, any>;
  eventBus: Map<string, Handler[]>;
  registeredMcp: Map<string, any>;
  mcpServers: any[];
  activeTools: string[];
  allTools: any[];
  settings: Record<string, any>;
  sessionName: string | undefined;
  skillCommands: any[];
  entries: Array<{ customType: string; data: any }>;
  sentMessages: Array<{ msg: any; opts: any }>;
  emit: (event: string, ...args: any[]) => Promise<any>;
  emitBus: (event: string, data: any) => void;
}

export function createMockPi(): MockPi {
  const handlers = new Map<string, Handler[]>();
  const tools = new Map<string, any>();
  const commands = new Map<string, any>();
  const eventBus = new Map<string, Handler[]>();
  const registeredMcp = new Map<string, any>();

  const state: MockPi = {
    pi: null,
    handlers,
    tools,
    commands,
    eventBus,
    registeredMcp,
    mcpServers: [],
    activeTools: [],
    allTools: [],
    settings: {},
    sessionName: undefined,
    skillCommands: [],
    entries: [],
    sentMessages: [],
    async emit(event: string, ...args: any[]) {
      let last: any;
      for (const fn of handlers.get(event) ?? []) {
        last = await fn(...args);
      }
      return last;
    },
    emitBus(event: string, data: any) {
      for (const fn of eventBus.get(event) ?? []) fn(data);
    },
  };

  state.pi = {
    on(event: string, fn: Handler) {
      const list = handlers.get(event) ?? [];
      list.push(fn);
      handlers.set(event, list);
    },
    events: {
      on(event: string, fn: Handler) {
        const list = eventBus.get(event) ?? [];
        list.push(fn);
        eventBus.set(event, list);
      },
      emit(event: string, data: any) {
        state.emitBus(event, data);
      },
    },
    registerTool(tool: any) {
      tools.set(tool.name, tool);
    },
    registerCommand(name: string, cmd: any) {
      commands.set(name, cmd);
    },
    registerMessageRenderer() {},
    getActiveTools: () => state.activeTools,
    setActiveTools(names: string[]) {
      state.activeTools = [...names];
    },
    getAllTools: () => state.allTools,
    getMcpServers: () => state.mcpServers,
    registerMcpServer(name: string, cfg: any) {
      registeredMcp.set(name, cfg);
    },
    unregisterMcpServer(name: string) {
      registeredMcp.delete(name);
    },
    getSettings: () => state.settings,
    getCommands: () => state.skillCommands,
    getSessionName: () => state.sessionName,
    setSessionName(name: string) {
      state.sessionName = name;
    },
    appendEntry(customType: string, data: any) {
      state.entries.push({ customType, data });
    },
    sendMessage(msg: any, opts?: any) {
      state.sentMessages.push({ msg, opts });
    },
  };

  return state;
}

export function withTempDir<T>(prefix: string, fn: (dir: string) => T): T {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  let isAsync = false;
  try {
    const result = fn(dir);
    if (result && typeof (result as unknown as PromiseLike<unknown>).then === "function") {
      isAsync = true;
      return Promise.resolve(result).finally(() => {
        fs.rmSync(dir, { recursive: true, force: true });
      }) as T;
    }
    return result;
  } finally {
    if (!isAsync) fs.rmSync(dir, { recursive: true, force: true });
  }
}

export async function withTempAgentDir<T>(prefix: string, fn: (agentDir: string) => Promise<T> | T): Promise<T> {
  return withTempDir(prefix, async (dir) => {
    const prev = process.env.PI_CODING_AGENT_DIR;
    process.env.PI_CODING_AGENT_DIR = dir;
    try {
      return await fn(dir);
    } finally {
      if (prev === undefined) delete process.env.PI_CODING_AGENT_DIR;
      else process.env.PI_CODING_AGENT_DIR = prev;
    }
  });
}
