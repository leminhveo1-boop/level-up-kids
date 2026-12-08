"use client";

/**
 * Client-side API & Realtime WebSocket helper (100% Cloudflare Workers + D1 + Durable Objects).
 * Không phụ thuộc bất kỳ SDK Supabase nào.
 */

export function isCloudEnabled() {
  // Mặc định bật cloud trên Cloudflare Workers; đặt NEXT_PUBLIC_CLOUD_MODE="0" nếu muốn chạy local-only
  return process.env.NEXT_PUBLIC_CLOUD_MODE !== "0";
}

export async function apiFetch(path, { method = "GET", body, headers = {} } = {}) {
  const init = {
    method,
    credentials: "include",
    headers: {
      ...(body !== undefined ? { "Content-Type": "application/json" } : {}),
      ...headers,
    },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  };

  try {
    const res = await fetch(path, init);
    const data = await res.json().catch(() => ({}));
    return { ok: res.ok, status: res.status, data, error: null };
  } catch (err) {
    return { ok: false, status: 0, data: null, error: err?.message || "NETWORK_ERROR" };
  }
}

/**
 * Kết nối WebSocket tới Durable Object `FamilyRealtimeDO` cho `childId`.
 * Tự động reconnect với backoff nhẹ (2s → 15s) và giữ heartbeat ping 45s.
 * @returns {() => void} cleanup function
 */
export function subscribeChildRealtime(childId, onStateUpdate) {
  if (typeof window === "undefined" || !childId || typeof WebSocket === "undefined") {
    return () => {};
  }

  let closed = false;
  let ws = null;
  let retryTimer = null;
  let pingTimer = null;
  let retryDelay = 2000;

  const connect = () => {
    if (closed) return;
    const proto = window.location.protocol === "https:" ? "wss:" : "ws:";
    const wsUrl = `${proto}//${window.location.host}/api/realtime/${encodeURIComponent(childId)}`;

    try {
      ws = new WebSocket(wsUrl);
    } catch {
      scheduleRetry();
      return;
    }

    ws.onopen = () => {
      retryDelay = 2000;
      clearInterval(pingTimer);
      pingTimer = setInterval(() => {
        if (ws && ws.readyState === WebSocket.OPEN) {
          try {
            ws.send("ping");
          } catch {
            /* ignore */
          }
        }
      }, 45_000);
    };

    ws.onmessage = (event) => {
      if (!event?.data || event.data === "pong") return;
      try {
        const msg = JSON.parse(event.data);
        if (msg?.type === "state_update" && msg.childId === childId && msg.state) {
          onStateUpdate(msg.state, msg.updatedAt);
        }
      } catch {
        /* ignore malformed frame */
      }
    };

    ws.onclose = () => {
      clearInterval(pingTimer);
      if (!closed) scheduleRetry();
    };

    ws.onerror = () => {
      try {
        ws?.close();
      } catch {
        /* ignore */
      }
    };
  };

  const scheduleRetry = () => {
    clearTimeout(retryTimer);
    retryTimer = setTimeout(() => {
      retryDelay = Math.min(15_000, Math.round(retryDelay * 1.6));
      connect();
    }, retryDelay);
  };

  connect();

  return () => {
    closed = true;
    clearTimeout(retryTimer);
    clearInterval(pingTimer);
    if (ws) {
      try {
        ws.close(1000, "unmount");
      } catch {
        /* ignore */
      }
    }
  };
}
