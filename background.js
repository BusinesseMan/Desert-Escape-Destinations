const DEFAULT_PHASES_TO_RESTORE = new Set(["running", "awaiting_approval", "compressing", "challenge", "provisioning"]);
const TERMINAL_PHASES = new Set(["complete", "error"]);

let providersRegistry = null;
let keepAliveInterval = null;
let ports = new Map();
let monitoredTabs = new Map();

const CONTENT_MATCHES = [
  "https://claude.ai/*",
  "https://chatgpt.com/*",
  "https://chat.openai.com/*",
  "https://gemini.google.com/*",
  "https://www.perplexity.ai/*",
  "https://chat.deepseek.com/*",
  "https://grok.com/*",
  "https://x.com/*"
];

async function initialize() {
  await chrome.sidePanel.setPanelBehavior({ openPanelOnActionClick: true });
  await loadProviders();
  await registerMainInterceptorIfMissing();
  await ensureOffscreenDocument();
  await restoreWorkflowIfInterrupted();
}

async function loadProviders() {
  const base = await fetch(chrome.runtime.getURL("providers.json")).then((r) => r.json());
  const { customProviders = {} } = await chrome.storage.local.get("customProviders");
  providersRegistry = {
    ...base,
    providers: {
      ...base.providers,
      ...customProviders
    }
  };
}

async function registerMainInterceptorIfMissing() {
  const scripts = await chrome.scripting.getRegisteredContentScripts();
  if (scripts.some((s) => s.id === "multiagent-main-interceptor")) return;
  await chrome.scripting.registerContentScripts([
    {
      id: "multiagent-main-interceptor",
      js: ["content-scripts/interceptor.js"],
      matches: CONTENT_MATCHES,
      runAt: "document_start",
      world: "MAIN",
      persistAcrossSessions: true
    }
  ]);
}

async function ensureOffscreenDocument() {
  const hasDoc = await chrome.offscreen.hasDocument?.();
  if (hasDoc) return;
  await chrome.offscreen.createDocument({
    url: "offscreen/offscreen.html",
    reasons: ["WORKERS"],
    justification: "Send keep alive pings for long running workflows"
  });
}

async function saveStateCore(partialState) {
  try {
    const { workflowState = {} } = await chrome.storage.session.get("workflowState");
    const merged = deepMerge(workflowState, partialState);
    await chrome.storage.session.set({ workflowState: merged });
    return merged;
  } catch (error) {
    await notifyStorageError("saveStateCore", String(error));
    throw error;
  }
}

async function appendHistoryEntry(entry) {
  try {
    const threshold = providersRegistry?._globalConfig?.storageWarningThresholdBytes ?? 8388608;
    const bytesUsed = await chrome.storage.local.getBytesInUse(null);
    if (bytesUsed >= threshold) {
      await chrome.runtime.sendMessage({ type: "STORAGE_WARNING", bytesUsed, threshold });
    }
    const { workflowHistory = [] } = await chrome.storage.local.get("workflowHistory");
    workflowHistory.push(entry);
    await chrome.storage.local.set({ workflowHistory });
  } catch (error) {
    await notifyStorageError("appendHistoryEntry", String(error));
    throw error;
  }
}

async function notifyStorageError(operation, error) {
  stopKeepAlive();
  await chrome.runtime.sendMessage({ type: "STORAGE_ERROR", operation, error });
}

function startKeepAlive() {
  chrome.runtime.sendMessage({ type: "START_OFFSCREEN_PING" });
  if (!keepAliveInterval) {
    keepAliveInterval = setInterval(() => {
      chrome.storage.local.set({ _heartbeat: Date.now() });
    }, 20000);
  }
}

function stopKeepAlive() {
  chrome.runtime.sendMessage({ type: "STOP_OFFSCREEN_PING" });
  if (keepAliveInterval) {
    clearInterval(keepAliveInterval);
    keepAliveInterval = null;
  }
}

async function restoreWorkflowIfInterrupted() {
  const [{ workflowState }, { workflowHistory = [] }] = await Promise.all([
    chrome.storage.session.get("workflowState"),
    chrome.storage.local.get("workflowHistory")
  ]);

  if (!workflowState || TERMINAL_PHASES.has(workflowState.phase)) return;
  if (DEFAULT_PHASES_TO_RESTORE.has(workflowState.phase)) startKeepAlive();
  await chrome.runtime.sendMessage({ type: "WORKFLOW_RESTORED", state: workflowState, history: workflowHistory });
}

function deepMerge(base, partial) {
  const output = { ...base };
  for (const [key, value] of Object.entries(partial)) {
    if (value && typeof value === "object" && !Array.isArray(value)) {
      output[key] = deepMerge(base?.[key] ?? {}, value);
    } else {
      output[key] = value;
    }
  }
  return output;
}

function findProviderForTabUrl(url) {
  for (const [providerId, provider] of Object.entries(providersRegistry.providers)) {
    if (url?.includes(new URL(provider.baseUrl).hostname)) return providerId;
  }
  return null;
}

chrome.runtime.onInstalled.addListener(() => initialize());
chrome.runtime.onStartup.addListener(() => initialize());
initialize();

chrome.runtime.onConnect.addListener((port) => {
  ports.set(port.name, port);
  const tabId = Number((port.name || "").split("agent-")[1]);

  chrome.tabs.get(tabId).then(async (tab) => {
    const providerId = findProviderForTabUrl(tab.url);
    const providerConfig = providersRegistry.providers[providerId];
    if (providerConfig) {
      port.postMessage({ type: "PROVIDER_CONFIG", providerId, config: providerConfig });
    }
  }).catch(() => {});

  port.onMessage.addListener(async (msg) => {
    if (msg.type === "STREAM_CHUNK") {
      chrome.runtime.sendMessage({ type: "STREAM_UPDATE", agentId: msg.agentId, chunk: msg.text });
    }
    if (msg.type === "STREAM_COMPLETE") {
      await appendHistoryEntry({
        agentId: msg.agentId,
        role: msg.role || "Agent",
        content: msg.finalText,
        approved: false,
        timestamp: Date.now(),
        wasCompressed: Boolean(msg.wasCompressed)
      });
      await chrome.runtime.sendMessage({ type: "AGENT_RESPONSE", agentId: msg.agentId, response: msg.finalText });
    }
    if (["AUTH_REQUIRED", "CHALLENGE_REQUIRED", "CHALLENGE_CLEARED", "AGENT_ERROR", "AGENT_READY"].includes(msg.type)) {
      await chrome.runtime.sendMessage(msg);
    }
  });

  port.onDisconnect.addListener(() => ports.delete(port.name));
});

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (message.type === "KEEP_ALIVE_PING") return;

  (async () => {
    switch (message.type) {
      case "GET_TAB_ID": {
        sendResponse({ tabId: sender.tab?.id ?? null });
        return;
      }
      case "GET_STATE": {
        const [session, local] = await Promise.all([
          chrome.storage.session.get("workflowState"),
          chrome.storage.local.get(["workflowHistory", "userCapabilities", "orchestratorConfig", "workflowSynthesis"])
        ]);
        sendResponse({
          workflowState: session.workflowState ?? null,
          workflowHistory: local.workflowHistory ?? [],
          userCapabilities: local.userCapabilities ?? null,
          orchestratorConfig: local.orchestratorConfig ?? null,
          workflowSynthesis: local.workflowSynthesis ?? ""
        });
        return;
      }
      case "SAVE_CAPABILITIES": {
        await chrome.storage.local.set({ userCapabilities: message.capabilities });
        sendResponse({ ok: true });
        return;
      }
      case "REGISTER_ORCHESTRATOR": {
        await chrome.storage.local.set({ orchestratorConfig: message.config });
        sendResponse({ ok: true });
        return;
      }
      case "APPROVE_PLAN": {
        await chrome.storage.local.set({ workflowHistory: [], compressionCache: {} });
        await saveStateCore({
          phase: "provisioning",
          plan: message.plan,
          agentFleet: {},
          currentStep: 0,
          activeChallenge: null,
          compressionPending: false
        });
        startKeepAlive();
        await chrome.runtime.sendMessage({ type: "PROVISIONING_START", totalAgents: message.plan.agents.length });
        await provisionFleet(message.plan.agents);
        sendResponse({ ok: true });
        return;
      }
      case "APPROVE_STEP": {
        const { workflowHistory = [] } = await chrome.storage.local.get("workflowHistory");
        const index = workflowHistory.findLastIndex((entry) => entry.agentId === message.agentId);
        if (index >= 0) workflowHistory[index].content = message.editedResponse;
        if (index >= 0) workflowHistory[index].approved = true;
        await chrome.storage.local.set({ workflowHistory });

        const { workflowState } = await chrome.storage.session.get("workflowState");
        const nextStep = (workflowState?.currentStep ?? 0) + 1;
        await saveStateCore({ currentStep: nextStep });
        sendResponse({ ok: true, nextStep });
        return;
      }
      case "STOP_WORKFLOW": {
        stopKeepAlive();
        await chrome.storage.session.remove("workflowState");
        await chrome.storage.local.remove(["workflowHistory", "orchestratorTranscript", "workflowSynthesis", "compressionCache"]);
        await chrome.runtime.sendMessage({ type: "WORKFLOW_TERMINATED", reason: "User stopped workflow" });
        sendResponse({ ok: true });
        return;
      }
      case "START_OFFSCREEN_PING":
      case "STOP_OFFSCREEN_PING":
        return;
      default:
        sendResponse({ ok: false, error: "Unknown message type" });
    }
  })();

  return true;
});

async function provisionFleet(agents) {
  for (let i = 0; i < agents.length; i += 1) {
    const agent = agents[i];
    await saveStateCore({ agentFleet: { [agent.agentId]: { status: "pending", tabId: null, portName: null } } });
    const provider = providersRegistry.providers[agent.provider];
    const tab = await chrome.tabs.create({ url: provider.newChatUrl, active: false });
    await saveStateCore({ agentFleet: { [agent.agentId]: { tabId: tab.id, portName: `agent-${tab.id}` } } });
    monitoredTabs.set(tab.id, { agentId: agent.agentId, provider: agent.provider });
    await chrome.runtime.sendMessage({
      type: "PROVISIONING_AGENT",
      agentId: agent.agentId,
      providerName: provider.name,
      index: i + 1,
      total: agents.length
    });
  }
  const { workflowState } = await chrome.storage.session.get("workflowState");
  await chrome.runtime.sendMessage({ type: "FLEET_READY", agentFleet: workflowState?.agentFleet ?? {} });
}

chrome.tabs.onUpdated.addListener(async (tabId, changeInfo, tab) => {
  if (changeInfo.status !== "complete" || !tab.url) return;
  const record = monitoredTabs.get(tabId);
  if (!record) return;
  const provider = providersRegistry.providers[record.provider];
  if (!provider) return;

  if (matchesPattern(tab.url, provider.loginUrlPattern)) {
    await chrome.runtime.sendMessage({ type: "AUTH_REQUIRED", agentId: record.agentId, provider: provider.name, tabId });
    return;
  }

  if (tab.title?.includes("Just a moment")) {
    await saveStateCore({ activeChallenge: { agentId: record.agentId, provider: record.provider, tabId }, phase: "challenge" });
    await chrome.runtime.sendMessage({ type: "CHALLENGE_REQUIRED", agentId: record.agentId, provider: provider.name, tabId });
    return;
  }

  if (matchesPattern(tab.url, provider.chatUrlPattern)) {
    await chrome.runtime.sendMessage({ type: "AGENT_STATUS_UPDATE", agentId: record.agentId, status: "ready" });
    await saveStateCore({ agentFleet: { [record.agentId]: { status: "ready" } } });
  }
});

function matchesPattern(url, patternString = "") {
  return patternString
    .split("|")
    .filter(Boolean)
    .some((chunk) => url.includes(chunk));
}
