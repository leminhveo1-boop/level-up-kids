/**
 * Cloudflare Durable Object — FamilyRealtimeDO (WebSocket Hibernation API).
 * Mỗi `childId` tương ứng 1 phòng DO độc lập (`env.FAMILY_REALTIME.idFromName(childId)`).
 * Khi bố mẹ duyệt điểm trên điện thoại A → API route gọi `POST /broadcast` → DO phát tới
 * mọi thiết bị đang mở trong phòng của bé B mà KHÔNG tốn CPU khi idle (hibernated).
 */

import { DurableObject } from "cloudflare:workers";

export class FamilyRealtimeDO extends DurableObject {
  async fetch(request) {
    const url = new URL(request.url);

    // 1. Broadcast nội bộ từ Worker API Route sau khi commit D1
    if (request.method === "POST" && url.pathname === "/broadcast") {
      const payload = await request.text();
      const sockets = this.ctx.getWebSockets();
      let delivered = 0;
      for (const ws of sockets) {
        try {
          ws.send(payload);
          delivered++;
        } catch {
          try {
            ws.close(1011, "send_failed");
          } catch {
            /* ignore */
          }
        }
      }
      return Response.json({ ok: true, delivered });
    }

    // 2. WebSocket Upgrade từ client đã được xác thực cookie + ownership ở `src/worker.js`
    if (request.headers.get("Upgrade")?.toLowerCase() === "websocket") {
      const pair = new WebSocketPair();
      const [client, server] = Object.values(pair);
      // BẮT BUỘC dùng acceptWebSocket để bật Hibernation API (0 chi phí khi idle)
      this.ctx.acceptWebSocket(server);
      return new Response(null, { status: 101, webSocket: client });
    }

    return new Response("Not found", { status: 404 });
  }

  async webSocketMessage(ws, message) {
    if (message === "ping") {
      try {
        ws.send("pong");
      } catch {
        /* ignore */
      }
    }
  }

  async webSocketClose(ws, code) {
    try {
      ws.close(code || 1000, "closed");
    } catch {
      /* ignore */
    }
  }

  async webSocketError(ws) {
    try {
      ws.close(1011, "error");
    } catch {
      /* ignore */
    }
  }
}
