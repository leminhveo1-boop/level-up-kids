/**
 * Custom Cloudflare Worker entrypoint bọc `@opennextjs/cloudflare` build output.
 * Cung cấp trọn gói trên 1 Worker duy nhất:
 *   1. Next.js 15 App Router (SSR, API routes, static assets)
 *   2. WebSocket Realtime qua Durable Object `FamilyRealtimeDO` (xác thực cookie + ownership)
 *   3. 4 Cloudflare Cron Triggers (lifecycle emails, evening push, expire premium, weekly report)
 */

import openNextHandler from "../.open-next/worker.js";
import { getSessionContext } from "./lib/server/auth.js";
import { runLifecycleEmails, runEveningPush, runExpirePremium, runWeeklyEmails } from "./lib/server/cronJobs.js";

export { FamilyRealtimeDO } from "./lib/server/realtimeDo.js";

const REALTIME_RE = /^\/api\/realtime\/([^/]+)$/;

const worker = {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    const match = url.pathname.match(REALTIME_RE);

    if (match && request.headers.get("Upgrade")?.toLowerCase() === "websocket") {
      const childId = decodeURIComponent(match[1]);
      if (!env?.DB || !env?.FAMILY_REALTIME) {
        return new Response("Realtime unavailable", { status: 503 });
      }
      const session = await getSessionContext(env.DB, request);
      if (!session) {
        return new Response("Unauthorized", { status: 401 });
      }
      const owned = await env.DB.prepare("SELECT id FROM children WHERE id = ? AND parent_id = ?")
        .bind(childId, session.user.id)
        .first();
      if (!owned) {
        return new Response("Forbidden", { status: 403 });
      }
      const stub = env.FAMILY_REALTIME.get(env.FAMILY_REALTIME.idFromName(childId));
      return stub.fetch(request);
    }

    return openNextHandler.fetch(request, env, ctx);
  },

  async scheduled(event, env, ctx) {
    const run = async () => {
      const now = event?.scheduledTime ? new Date(event.scheduledTime) : new Date();
      const utcHour = now.getUTCHours();
      const utcDay = now.getUTCDay(); // 0 = Sunday
      const ran = {};

      if (utcHour === 3) {
        ran.lifecycle = await runLifecycleEmails(env.DB, env, now);
      }
      if (utcHour === 12 && utcDay === 0) {
        ran.weekly = await runWeeklyEmails(env.DB, env, now);
      }
      if (utcHour === 13) {
        ran.eveningPush = await runEveningPush(env.DB, env, now);
      }
      if (utcHour === 17) {
        ran.expirePremium = await runExpirePremium(env.DB, now);
      }

      if (Object.keys(ran).length > 0) {
        console.log(JSON.stringify({ type: "cron_completed", utcHour, utcDay, ran, at: now.toISOString() }));
      }
    };
    ctx.waitUntil(run());
  },
};

export default worker;
