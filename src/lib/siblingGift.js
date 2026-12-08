/**
 * D3: cross-sibling gift delivery — CLIENT-ONLY, side-effecting.
 * Cloud child: gửi trực tiếp lên server `POST /api/children/[id]/gift` (Cloudflare D1 + CAS + Realtime broadcast).
 * Local child: cập nhật thẳng localStorage.
 */

import { apiFetch } from "@/lib/api/client";
import { migrateState } from "@/lib/game/migrate";
import { applyGiftToRecipient } from "@/lib/game/gifting";

const stateKeyFor = (childId) => `luk_state_${childId}`;

export async function deliverGiftToSibling({ toChildId, giftId, fromName, cloudEnabled }) {
  if (!toChildId) return { success: false, error: "NO_RECIPIENT" };

  const canUseCloud = Boolean(cloudEnabled) && !String(toChildId).startsWith("local_");
  if (canUseCloud) {
    const { ok, data, error } = await apiFetch(`/api/children/${encodeURIComponent(toChildId)}/gift`, {
      method: "POST",
      body: { giftId, fromName },
    });
    if (error || !ok || !data?.success) {
      return { success: false, error: data?.error || error || "GIFT_DELIVERY_FAILED" };
    }
    return { success: true };
  }

  let localData = null;
  try {
    const raw = localStorage.getItem(stateKeyFor(toChildId));
    if (raw) localData = JSON.parse(raw);
  } catch {
    localData = null;
  }

  const currentState = migrateState(localData);
  const nextState = applyGiftToRecipient(currentState, giftId, fromName);
  const toSave = { ...nextState, savedAt: Date.now() };

  try {
    localStorage.setItem(stateKeyFor(toChildId), JSON.stringify(toSave));
  } catch {
    /* storage unavailable */
  }

  return { success: true };
}
