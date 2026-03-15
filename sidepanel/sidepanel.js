let registry = null;
let currentPlan = null;
let liveByAgent = {};

const screenIds = ["setup", "chat", "plan", "live", "complete"];
const byId = (id) => document.getElementById(id);

async function boot() {
  registry = await fetch(chrome.runtime.getURL("providers.json")).then((r) => r.json());
  bindEvents();
  hydrateSetupForm();
  await restoreState();
}

function bindEvents() {
  byId("orchestratorProvider").addEventListener("change", hydrateModelList);
  byId("saveSetup").addEventListener("click", saveSetup);
  byId("sendChat").addEventListener("click", sendOrchestratorMessage);
  byId("requestChanges").addEventListener("click", () => showScreen("chat"));
  byId("approvePlan").addEventListener("click", approvePlan);
  byId("approveStep").addEventListener("click", approveStep);
  byId("stopBtn").addEventListener("click", stopWorkflow);
  byId("exportMd").addEventListener("click", exportMarkdown);
}

function hydrateSetupForm() {
  const providerSelect = byId("orchestratorProvider");
  providerSelect.innerHTML = Object.entries(registry.providers)
    .map(([id, p]) => `<option value="${id}">${p.icon} ${p.name}</option>`)
    .join("");
  hydrateModelList();
}

function hydrateModelList() {
  const providerId = byId("orchestratorProvider").value;
  const models = registry.providers[providerId]?.models ?? [];
  byId("orchestratorModel").innerHTML = models.map((m) => `<option value="${m.id}">${m.label} (${m.tier})</option>`).join("");
}

function showScreen(name) {
  screenIds.forEach((id) => byId(`screen-${id}`).classList.toggle("active", id === name));
}

async function saveSetup() {
  const provider = byId("orchestratorProvider").value;
  const modelId = byId("orchestratorModel").value;
  await chrome.runtime.sendMessage({ type: "SAVE_CAPABILITIES", capabilities: { [provider]: [modelId] } });

  const tab = await chrome.tabs.create({ url: registry.providers[provider].newChatUrl, active: true });
  await chrome.runtime.sendMessage({ type: "REGISTER_ORCHESTRATOR", config: { tabId: tab.id, provider, modelId } });
  showScreen("chat");
  setStatus("Setup complete. Orchestrator registered.");
}

async function sendOrchestratorMessage() {
  const text = byId("chatInput").value.trim();
  if (!text) return;

  appendChat("user", text);
  byId("chatInput").value = "";
  setStatus("Awaiting Orchestrator...");

  const fake = `Working on: ${text}\n\n\`\`\`plan\n${JSON.stringify(examplePlan(text), null, 2)}\n\`\`\``;
  appendChat("assistant", fake);

  const parsed = extractPlan(fake);
  if (parsed) {
    currentPlan = parsed;
    renderPlan(parsed);
    showScreen("plan");
    setStatus("Plan ready for approval.");
  }
}

function examplePlan(task) {
  return {
    taskSummary: task,
    workflow: "sequential",
    agents: [
      { agentId: "agent-001", provider: "claude", modelId: "claude-sonnet", role: "Architect", task: "Create technical approach", complexity: "complex", reasoning: "Strong architecture reasoning.", promptPreamble: "You are the Architect agent. Produce a robust technical approach." }
    ],
    humanCheckpoints: ["agent-001"],
    estimatedMinutes: 8
  };
}

function extractPlan(text) {
  const m = text.match(/```plan\s*([\s\S]*?)```/i);
  if (!m) return null;
  try {
    return JSON.parse(m[1]);
  } catch {
    return null;
  }
}

function appendChat(role, content) {
  const feed = byId("chatFeed");
  const div = document.createElement("div");
  div.className = "card";
  div.innerText = `${role.toUpperCase()}:\n${content}`;
  feed.appendChild(div);
  feed.scrollTop = feed.scrollHeight;
}

function renderPlan(plan) {
  byId("planSummary").innerText = `${plan.taskSummary} · ${plan.agents.length} agent(s)`;
  byId("planAgents").innerHTML = plan.agents.map((a) => {
    const model = registry.providers[a.provider]?.models?.find((m) => m.id === a.modelId);
    return `<div class="card"><strong>${a.agentId}</strong> ${a.role}<br>${registry.providers[a.provider]?.icon || ""} ${registry.providers[a.provider]?.name || a.provider} · ${model?.label || a.modelId}<br><span class="badge">${a.complexity}</span><div>${a.task}</div><small>${a.reasoning}</small></div>`;
  }).join("");
}

async function approvePlan() {
  if (!currentPlan) return;
  await chrome.runtime.sendMessage({ type: "APPROVE_PLAN", plan: currentPlan });
  renderFleet(currentPlan.agents);
  showScreen("live");
  setStatus("Provisioning agent fleet...");
}

function renderFleet(agents) {
  byId("fleet").innerHTML = agents.map((a) => `<div id="fleet-${a.agentId}" class="card"><strong>${a.agentId}</strong> ${a.role} <span class="badge">idle</span></div>`).join("");
}

async function approveStep() {
  const agentId = Object.keys(liveByAgent).at(-1);
  if (!agentId) return;
  await chrome.runtime.sendMessage({ type: "APPROVE_STEP", agentId, editedResponse: byId("approvalText").value });
  setStatus("Step approved.");
}

async function stopWorkflow() {
  await chrome.runtime.sendMessage({ type: "STOP_WORKFLOW" });
}

function setStatus(text) {
  byId("statusbar").innerText = text;
}

function updateFleetBadge(agentId, status) {
  const el = byId(`fleet-${agentId}`);
  if (!el) return;
  el.querySelector(".badge").textContent = status;
}

function exportMarkdown() {
  const md = byId("synthesis").innerText || "";
  const blob = new Blob([md], { type: "text/markdown" });
  const a = document.createElement("a");
  a.href = URL.createObjectURL(blob);
  a.download = `ai-workflow-${Date.now()}.md`;
  a.click();
  URL.revokeObjectURL(a.href);
}

async function restoreState() {
  const state = await chrome.runtime.sendMessage({ type: "GET_STATE" });
  if (!state.userCapabilities) {
    showScreen("setup");
    return;
  }

  if (state.workflowState?.phase === "complete") {
    showScreen("complete");
    byId("synthesis").innerText = state.workflowSynthesis || "";
    return;
  }

  if (state.workflowState) {
    showScreen("live");
    return;
  }

  showScreen("chat");
}

chrome.runtime.onMessage.addListener((message) => {
  if (message.type === "PROVISIONING_START") {
    setStatus(`Opening agent fleet (${message.totalAgents})...`);
  }
  if (message.type === "PROVISIONING_AGENT") {
    setStatus(`Opening ${message.providerName} (${message.index}/${message.total})`);
  }
  if (message.type === "AGENT_STATUS_UPDATE") {
    updateFleetBadge(message.agentId, message.status);
  }
  if (message.type === "STREAM_UPDATE") {
    liveByAgent[message.agentId] = message.chunk;
    byId("liveAgent").innerText = message.agentId;
    byId("liveText").innerText = message.chunk + "▋";
  }
  if (message.type === "AGENT_RESPONSE") {
    byId("liveText").innerText = message.response;
    byId("approvalText").value = message.response;
    setStatus("Awaiting approval.");
  }
  if (message.type === "WORKFLOW_COMPLETE") {
    showScreen("complete");
    byId("synthesis").innerText = message.synthesis;
  }
  if (message.type === "WORKFLOW_TERMINATED") {
    showScreen("chat");
    setStatus(message.reason || "Stopped");
  }
  if (message.type === "AUTH_REQUIRED") {
    updateFleetBadge(message.agentId, "auth_required");
    setStatus(`Login needed on ${message.provider}.`);
  }
  if (message.type === "CHALLENGE_REQUIRED") {
    updateFleetBadge(message.agentId, "challenge");
    setStatus(`Complete challenge on ${message.provider}.`);
  }
  if (message.type === "STORAGE_WARNING") {
    setStatus("Storage usage above threshold.");
  }
  if (message.type === "STORAGE_ERROR") {
    setStatus(`Storage error: ${message.error}`);
  }
});

boot();
