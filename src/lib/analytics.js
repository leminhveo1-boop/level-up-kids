"use client";

import { isCloudEnabled } from "@/lib/api/client";

const SESSION_KEY = "luk_session_id";

function getSessionId() {
  try {
    let sid = localStorage.getItem(SESSION_KEY);
    if (!sid) {
      sid = "s_" + Date.now().toString(36) + "_" + Math.random().toString(36).slice(2, 10);
      localStorage.setItem(SESSION_KEY, sid);
    }
    return sid;
  } catch {
    return null;
  }
}

/**
 * Fire-and-forget funnel event gửi về /api/analytics (Cloudflare D1).
 */
export function track(name, props) {
  if (!isCloudEnabled() || typeof fetch === "undefined") return;

  const payload = {
    name,
    session_id: getSessionId(),
    props: props || null,
  };

  fetch("/api/analytics", {
    method: "POST",
    credentials: "include",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(payload),
    keepalive: true,
  }).catch(() => {});
}
