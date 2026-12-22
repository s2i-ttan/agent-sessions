const CHANNEL_NAME = "agent-sessions-live-events";
const LOCK_NAME = "agent-sessions-sse-leader";

/**
 * Share a single EventSource("/api/events") across all tabs on this origin.
 * One tab acquires the Web Lock and relays SSE status & updates over BroadcastChannel.
 * If the leader tab closes or navigates away, another open tab takes over automatically.
 */
export function connectSharedEvents({ onStatus, onUpdate } = {}) {
  const notifyStatus = (connected) => {
    try {
      onStatus?.(Boolean(connected));
    } catch {
      // ignore callback errors
    }
  };

  const notifyUpdate = (ts) => {
    try {
      onUpdate?.(ts);
    } catch {
      // ignore callback errors
    }
  };

  const canShare =
    typeof BroadcastChannel !== "undefined" &&
    typeof navigator !== "undefined" &&
    navigator.locks &&
    typeof navigator.locks.request === "function";

  if (!canShare) {
    let es = null;
    const openDirect = () => {
      if (es || document.visibilityState === "hidden") return;
      es = new EventSource("/api/events");
      es.onopen = () => notifyStatus(true);
      es.onmessage = (ev) => {
        try {
          const msg = JSON.parse(ev.data);
          if (msg.type === "connected") notifyStatus(true);
          else if (msg.type === "updated") notifyUpdate(msg.ts);
        } catch {
          // ignore
        }
      };
      es.onerror = () => notifyStatus(false);
    };
    const closeDirect = () => {
      if (!es) return;
      es.close();
      es = null;
    };
    const onVis = () => {
      if (document.visibilityState === "hidden") closeDirect();
      else openDirect();
    };
    openDirect();
    document.addEventListener("visibilitychange", onVis);
    window.addEventListener("pagehide", closeDirect);
    return {
      close() {
        document.removeEventListener("visibilitychange", onVis);
        window.removeEventListener("pagehide", closeDirect);
        closeDirect();
      },
    };
  }

  let closed = false;
  let channel = null;
  let leaderEs = null;
  let isLeader = false;
  let leaderConnected = false;
  let releaseLock = null;
  let lockAbort = null;

  const stopLeader = () => {
    isLeader = false;
    leaderConnected = false;
    if (leaderEs) {
      leaderEs.close();
      leaderEs = null;
    }
    if (releaseLock) {
      const done = releaseLock;
      releaseLock = null;
      done();
    }
  };

  const teardown = () => {
    if (lockAbort) {
      lockAbort.abort();
      lockAbort = null;
    }
    stopLeader();
    if (channel) {
      channel.close();
      channel = null;
    }
  };

  const start = () => {
    if (closed || channel) return;
    channel = new BroadcastChannel(CHANNEL_NAME);

    channel.onmessage = (ev) => {
      const msg = ev.data;
      if (!msg || typeof msg !== "object") return;
      if (msg.type === "hello") {
        if (isLeader) {
          channel?.postMessage({ type: "status", connected: leaderConnected });
        }
      } else if (msg.type === "status") {
        if (!isLeader) notifyStatus(msg.connected);
      } else if (msg.type === "updated") {
        if (!isLeader) notifyUpdate(msg.ts);
      }
    };

    channel.postMessage({ type: "hello" });

    lockAbort = new AbortController();
    const { signal } = lockAbort;

    navigator.locks
      .request(LOCK_NAME, { signal }, () => {
        if (closed || !channel || signal.aborted) return;
        return new Promise((resolve) => {
          releaseLock = resolve;
          isLeader = true;
          leaderConnected = false;

          const es = new EventSource("/api/events");
          leaderEs = es;

          const publishStatus = (connected) => {
            if (!isLeader || leaderEs !== es) return;
            leaderConnected = connected;
            notifyStatus(connected);
            channel?.postMessage({ type: "status", connected });
          };

          es.onopen = () => publishStatus(true);
          es.onmessage = (ev) => {
            if (!isLeader || leaderEs !== es) return;
            try {
              const msg = JSON.parse(ev.data);
              if (msg.type === "connected") {
                publishStatus(true);
              } else if (msg.type === "updated") {
                notifyUpdate(msg.ts);
                channel?.postMessage({ type: "updated", ts: msg.ts });
              }
            } catch {
              // ignore malformed SSE payloads
            }
          };
          es.onerror = () => publishStatus(false);
        });
      })
      .catch(() => {
        // Ignore AbortError or lock errors during page teardown.
      });
  };

  const onPageHide = () => teardown();
  const onPageShow = (ev) => {
    if (ev.persisted && !closed) start();
  };

  window.addEventListener("pagehide", onPageHide);
  window.addEventListener("pageshow", onPageShow);
  start();

  return {
    close() {
      closed = true;
      window.removeEventListener("pagehide", onPageHide);
      window.removeEventListener("pageshow", onPageShow);
      teardown();
    },
  };
}
