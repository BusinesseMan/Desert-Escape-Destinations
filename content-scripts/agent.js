let myTabId = null;
let port = null;
let providerId = null;
let providerConfig = null;
let currentResponse = "";
let activeObservers = [];
let proactiveReconnectTimer = null;

async function init() {
  const tabInfo = await chrome.runtime.sendMessage({ type: "GET_TAB_ID" });
  myTabId = tabInfo?.tabId;
  connectPort();
}

function connectPort() {
  if (!myTabId) return;
  port = chrome.runtime.connect({ name: `agent-${myTabId}` });

  port.onMessage.addListener(async (message) => {
    if (message.type === "PROVIDER_CONFIG") {
      providerId = message.providerId;
      providerConfig = message.config;
      postInterceptorConfig();
      await validatePageState();
    }

    if (message.type === "SELECT_MODEL") {
      const selected = await selectModel(message.modelSelectorLabel || message.selectorLabel);
      sendPortMessage({ type: "AGENT_READY", provider: providerId, modelSelected: selected, modelLabel: message.selectorLabel });
    }

    if (message.type === "INJECT_PROMPT") {
      await injectPrompt(message.prompt);
    }
  });

  port.onDisconnect.addListener(() => {
    port = null;
    setTimeout(connectPort, 1000);
  });

  scheduleProactiveReconnect();
}

function scheduleProactiveReconnect() {
  if (proactiveReconnectTimer) clearInterval(proactiveReconnectTimer);
  proactiveReconnectTimer = setInterval(() => {
    if (port) port.disconnect();
  }, 240000);
}

function sendPortMessage(payload) {
  if (port) {
    port.postMessage(payload);
    return;
  }
  chrome.runtime.sendMessage(payload);
}

function postInterceptorConfig() {
  window.postMessage({
    type: "MULTIAGENT_INTERCEPTOR_CONFIG",
    streamEndpointPattern: providerConfig.streamEndpointPattern,
    streamTextPath: providerConfig.streamTextPath,
    streamDoneSignal: providerConfig.streamDoneSignal,
    wsEndpointPattern: providerConfig.wsEndpointPattern,
    wsStreamTextPath: providerConfig.wsStreamTextPath,
    wsFinishReasonPath: providerConfig.wsFinishReasonPath
  }, window.location.origin);
}

window.addEventListener("message", (event) => {
  if (event.origin !== window.location.origin) return;
  if (!event.data?.type?.startsWith("MULTIAGENT_")) return;
  if (event.data.type === "MULTIAGENT_STREAM_CHUNK") {
    currentResponse += event.data.text || "";
    sendPortMessage({ type: "STREAM_CHUNK", agentId: getAgentId(), text: currentResponse, partial: true });
  }
  if (event.data.type === "MULTIAGENT_STREAM_COMPLETE") {
    sendPortMessage({ type: "STREAM_COMPLETE", agentId: getAgentId(), finalText: currentResponse });
  }
});

function getAgentId() {
  return `agent-${String(myTabId).padStart(3, "0")}`;
}

async function validatePageState() {
  if (!providerConfig) return;

  const challengeDetected = detectChallenge();
  if (challengeDetected) {
    sendPortMessage({ type: "CHALLENGE_REQUIRED", provider: providerId, agentId: getAgentId() });
    watchChallengeClear();
    return;
  }

  if (matchesPattern(window.location.href, providerConfig.loginUrlPattern)) {
    sendPortMessage({ type: "AUTH_REQUIRED", provider: providerId, agentId: getAgentId() });
    return;
  }

  if (matchesPattern(window.location.href, providerConfig.chatUrlPattern)) {
    await findElementBySelectorList(providerConfig.selectors.modelSelector, 8000);
    sendPortMessage({ type: "AGENT_READY", provider: providerId });
  }
}

function detectChallenge() {
  const titleMatch = document.title.toLowerCase().includes("just a moment");
  const selectorMatch = (providerConfig.challengeSelectors || []).some((sel) => document.querySelector(sel));
  return titleMatch || selectorMatch;
}

function watchChallengeClear() {
  const observer = new MutationObserver(() => {
    if (!detectChallenge()) {
      observer.disconnect();
      sendPortMessage({ type: "CHALLENGE_CLEARED", agentId: getAgentId() });
      validatePageState();
    }
  });
  observer.observe(document.documentElement, { childList: true, subtree: true });
  activeObservers.push(observer);
}

async function selectModel(targetLabel = "") {
  const trigger = await findElementBySelectorList(providerConfig.selectors.modelSelector, 8000);
  if (!trigger) return false;
  trigger.click();
  await sleep(600);
  const options = [...document.querySelectorAll('[role="option"], [role="menuitem"], li')];
  const found = options.find((n) => n.textContent.toLowerCase().includes(targetLabel.toLowerCase()));
  if (found) {
    found.click();
    await sleep(400);
    return true;
  }
  document.body.click();
  return false;
}

async function injectPrompt(prompt) {
  cleanupObservers();
  currentResponse = "";
  await validatePageState();

  const input = await findElementBySelectorList(providerConfig.selectors.input, 6000) || findInputHeuristically();
  if (!input) {
    sendPortMessage({ type: "AGENT_ERROR", agentId: getAgentId(), error: "Input not found" });
    return;
  }

  if (providerConfig.selectors.inputType === "contenteditable") {
    fillContentEditable(input, prompt);
  } else {
    fillTextarea(input, prompt);
  }

  await sleep(500);
  const sendBtn = await findElementBySelectorList(providerConfig.selectors.sendBtn, 1500);
  if (sendBtn) {
    sendBtn.click();
  } else {
    input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
  }

  if (providerConfig.responseStrategy === "dom-observe") {
    startDomObserveFallback();
  }
}

function fillContentEditable(element, text) {
  element.focus();
  document.execCommand("selectAll", false, null);
  document.execCommand("insertText", false, text);
  element.addEventListener("keydown", (event) => event.stopImmediatePropagation(), { once: true, capture: true });
}

function fillTextarea(element, text) {
  const setter = Object.getOwnPropertyDescriptor(window.HTMLTextAreaElement.prototype, "value")?.set;
  setter?.call(element, text);
  [
    new Event("input", { bubbles: true }),
    new Event("change", { bubbles: true }),
    new KeyboardEvent("keydown", { key: " ", bubbles: true, cancelable: true })
  ].forEach((event, idx) => setTimeout(() => element.dispatchEvent(event), idx * 50));
}

function startDomObserveFallback() {
  const stage1 = new MutationObserver(() => {
    const indicator = findFirst(providerConfig.selectors.streamingIndicator);
    if (!indicator) return;
    stage1.disconnect();
    observeResponseContainer();
  });

  stage1.observe(document.body, { childList: true, subtree: true });
  activeObservers.push(stage1);

  setTimeout(() => {
    cleanupObservers();
    sendPortMessage({ type: "STREAM_COMPLETE", agentId: getAgentId(), finalText: currentResponse });
  }, 300000);
}

function observeResponseContainer() {
  const container = findLast(providerConfig.selectors.responseContainer);
  if (!container) return;
  const observer = new MutationObserver(async () => {
    currentResponse = (findLast(providerConfig.selectors.responseContainer)?.innerText || currentResponse).trim();
    sendPortMessage({ type: "STREAM_CHUNK", agentId: getAgentId(), text: currentResponse, partial: true });
    if (!findFirst(providerConfig.selectors.streamingIndicator)) {
      await sleep(providerConfig.domObserveBuffer || 800);
      if (!findFirst(providerConfig.selectors.streamingIndicator)) {
        observer.disconnect();
        sendPortMessage({ type: "STREAM_COMPLETE", agentId: getAgentId(), finalText: currentResponse });
      }
    }
  });
  observer.observe(container, {
    childList: true,
    subtree: true,
    characterData: true,
    attributes: true,
    attributeFilter: ["class", "data-state"]
  });
  activeObservers.push(observer);
}

function cleanupObservers() {
  activeObservers.forEach((obs) => obs.disconnect());
  activeObservers = [];
}

function findInputHeuristically() {
  const options = [...document.querySelectorAll('[contenteditable="true"], textarea')];
  return options.find((el) => {
    const box = el.getBoundingClientRect();
    return box.bottom > window.innerHeight * 0.5 && box.width > 200;
  }) || null;
}

function findFirst(selectorList = []) {
  for (const sel of selectorList) {
    const el = document.querySelector(sel);
    if (el) return el;
  }
  return null;
}

function findLast(selectorList = []) {
  for (const sel of selectorList) {
    const all = document.querySelectorAll(sel);
    if (all.length) return all[all.length - 1];
  }
  return null;
}

function matchesPattern(url, patternString = "") {
  return patternString.split("|").filter(Boolean).some((chunk) => url.includes(chunk));
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function findElementBySelectorList(selectorArray = [], timeoutMs = 5000) {
  const immediate = findFirst(selectorArray);
  if (immediate) return Promise.resolve(immediate);

  return new Promise((resolve) => {
    const observer = new MutationObserver(() => {
      const found = findFirst(selectorArray);
      if (found) {
        observer.disconnect();
        resolve(found);
      }
    });

    observer.observe(document.body, { childList: true, subtree: true });
    setTimeout(() => {
      observer.disconnect();
      resolve(null);
    }, timeoutMs);
  });
}

init();
