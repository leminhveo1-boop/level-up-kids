import { getCloudflareContext } from "@opennextjs/cloudflare";

/**
 * Lấy Cloudflare runtime bindings (`env.DB`, `env.FAMILY_REALTIME`, secrets...)
 * từ Next.js Route Handlers chạy trên Cloudflare Workers qua `@opennextjs/cloudflare`.
 */
export async function getCfEnv() {
  const { env } = await getCloudflareContext({ async: true });
  return env;
}

export async function getDb() {
  const env = await getCfEnv();
  if (!env?.DB) {
    throw new Error("D1 binding `DB` chưa được cấu hình trong wrangler.toml");
  }
  return env.DB;
}

/**
 * Đẩy thông báo cập nhật trạng thái game thời gian thực tới mọi thiết bị khác
 * trong cùng gia đình thông qua Durable Object `FamilyRealtimeDO`.
 * Luôn fail-safe (không bao giờ làm hỏng request chính nếu socket không có ai nghe).
 */
export async function broadcastChildState(childId, state, updatedAt) {
  try {
    const env = await getCfEnv();
    if (!env?.FAMILY_REALTIME || !childId) return;
    const id = env.FAMILY_REALTIME.idFromName(String(childId));
    const stub = env.FAMILY_REALTIME.get(id);
    await stub.fetch("https://internal/broadcast", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        type: "state_update",
        childId,
        state,
        updatedAt,
      }),
    });
  } catch {
    // Non-fatal: thiết bị khác vẫn sẽ đồng bộ ở lần load/action tiếp theo
  }
}
