import type { FrontendState } from "./contract.js";
export const unconfiguredState: FrontendState = {
  settings: {
    cwd: "",
    theme: "system",
    reaEnabled: false,
    codexSupervisionEnabled: false,
    hasApiKey: false,
    credentialStorage: "memory",
  },
  projects: [],
  sessions: [],
  activeSessionId: null,
  engine: { status: "unconfigured", version: "3.17.2", message: "请配置模型服务" },
};
