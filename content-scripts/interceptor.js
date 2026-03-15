(() => {
  const originalFetch = window.fetch;
  const OriginalXHR = window.XMLHttpRequest;
  const OriginalWebSocket = window.WebSocket;

  let cfg = null;

  const post = (type, payload) => {
    window.postMessage({ type, ...payload }, window.location.origin);
  };

  const resolvePath = (obj, path) => {
    if (!path) return null;
    return path.split(".").reduce((acc, key) => {
      if (acc == null) return undefined;
      return /^\d+$/.test(key) ? acc[Number(key)] : acc[key];
    }, obj);
  };

  const processSSEText = (text) => {
    for (const line of text.split("\n")) {
      if (!line.startsWith("data: ")) continue;
      const chunk = line.slice(6).trim();
      if (!chunk) continue;
      if (cfg?.streamDoneSignal && chunk === cfg.streamDoneSignal) {
        post("MULTIAGENT_STREAM_COMPLETE", {});
        continue;
      }
      try {
        const json = JSON.parse(chunk);
        const token = resolvePath(json, cfg?.streamTextPath);
        if (typeof token === "string" && token) {
          post("MULTIAGENT_STREAM_CHUNK", { text: token });
        }
      } catch (_) {}
    }
  };

  window.fetch = async (...args) => {
    const response = await originalFetch(...args);
    const url = String(args[0]?.url ?? args[0] ?? "");

    if (!cfg?.streamEndpointPattern || !url.includes(cfg.streamEndpointPattern)) {
      return response;
    }

    const clone = response.clone();
    (async () => {
      const reader = clone.body?.getReader();
      if (!reader) return;
      const decoder = new TextDecoder();
      let buffer = "";

      while (true) {
        const { done, value } = await reader.read();
        if (done) {
          post("MULTIAGENT_STREAM_COMPLETE", {});
          break;
        }

        buffer += decoder.decode(value, { stream: true });
        const events = buffer.split("\n\n");
        buffer = events.pop() ?? "";
        for (const event of events) processSSEText(event);
      }
    })();

    return response;
  };

  window.XMLHttpRequest = function WrappedXHR() {
    const xhr = new OriginalXHR();
    let url = "";
    let seen = 0;

    const open = xhr.open;
    xhr.open = function openWrapped(method, target, ...rest) {
      url = String(target || "");
      return open.call(xhr, method, target, ...rest);
    };

    xhr.addEventListener("progress", () => {
      if (!cfg?.streamEndpointPattern || !url.includes(cfg.streamEndpointPattern)) return;
      const chunk = xhr.responseText.slice(seen);
      seen = xhr.responseText.length;
      processSSEText(chunk);
    });

    xhr.addEventListener("loadend", () => {
      if (cfg?.streamEndpointPattern && url.includes(cfg.streamEndpointPattern)) {
        post("MULTIAGENT_STREAM_COMPLETE", {});
      }
    });

    return xhr;
  };

  window.WebSocket = function WrappedWebSocket(...args) {
    const ws = new OriginalWebSocket(...args);
    const url = String(args[0] ?? "");
    if (!cfg?.wsEndpointPattern || !url.includes(cfg.wsEndpointPattern)) return ws;

    const wrapHandler = (handler) => (event) => {
      if (typeof handler === "function") handler.call(ws, event);
      try {
        const json = JSON.parse(event.data);
        const token = resolvePath(json, cfg.wsStreamTextPath);
        if (token) post("MULTIAGENT_STREAM_CHUNK", { text: token });
        const finishReason = resolvePath(json, cfg.wsFinishReasonPath);
        if (finishReason === "stop") post("MULTIAGENT_STREAM_COMPLETE", {});
      } catch (_) {}
    };

    let onMessageHandler = null;
    Object.defineProperty(ws, "onmessage", {
      configurable: true,
      get() {
        return onMessageHandler;
      },
      set(fn) {
        onMessageHandler = fn;
        ws.addEventListener("message", wrapHandler(fn));
      }
    });

    const originalAddEventListener = ws.addEventListener.bind(ws);
    ws.addEventListener = (type, listener, options) => {
      if (type !== "message") {
        return originalAddEventListener(type, listener, options);
      }
      return originalAddEventListener(type, wrapHandler(listener), options);
    };

    return ws;
  };

  const reapply = () => {
    window.fetch = window.fetch;
    window.XMLHttpRequest = window.XMLHttpRequest;
    window.WebSocket = window.WebSocket;
  };

  const originalPushState = history.pushState;
  const originalReplaceState = history.replaceState;

  history.pushState = function (...args) {
    const result = originalPushState.apply(history, args);
    reapply();
    return result;
  };

  history.replaceState = function (...args) {
    const result = originalReplaceState.apply(history, args);
    reapply();
    return result;
  };

  window.addEventListener("popstate", reapply);

  window.addEventListener("message", (event) => {
    if (event.origin !== window.location.origin) return;
    if (!event.data?.type?.startsWith("MULTIAGENT_")) return;
    if (event.data.type === "MULTIAGENT_INTERCEPTOR_CONFIG") {
      cfg = { ...event.data };
    }
  });
})();
