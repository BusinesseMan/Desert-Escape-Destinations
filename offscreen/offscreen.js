let pingTimer = null;

chrome.runtime.onMessage.addListener((message) => {
  if (message.type === "START_OFFSCREEN_PING") {
    if (pingTimer) return;
    pingTimer = setInterval(() => {
      chrome.runtime.sendMessage({ type: "KEEP_ALIVE_PING", at: Date.now() }).catch(() => {
        clearInterval(pingTimer);
        pingTimer = null;
      });
    }, 20000);
  }

  if (message.type === "STOP_OFFSCREEN_PING" && pingTimer) {
    clearInterval(pingTimer);
    pingTimer = null;
  }
});
