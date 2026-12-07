/**
 * Sửa 1 nhiệm vụ đã có — phụ huynh chỉnh gợi ý của app (#2 UX: gợi ý phải sửa được).
 *
 * Pure, immutable: trả về task MỚI, không đụng task gốc. Chỉ nhận các field cho
 * phép sửa; field lạ bị bỏ qua. Ép kiểu số an toàn (không cho âm/không NaN).
 */

import { normalizeSchedule } from "./routine";

const VALID_TIME_BLOCKS = new Set(["morning", "afternoon", "evening", "anytime"]);

/** category → statKey (khớp addCustomTask trong GameState). */
export const TASK_STAT_KEY_MAP = {
  strength: "strength",
  intellect: "intellect",
  creative: "creative",
  help: "help",
  connection: "help",
};

export const toInt = (v, min, fallback) => {
  const n = parseInt(v, 10);
  return Math.max(min, Number.isFinite(n) ? n : fallback);
};

/**
 * @param {object} task            nhiệm vụ hiện tại
 * @param {object} patch           các field muốn đổi: title, category, exp, energy, verifyType, durationMin, isMandatory, importance, dueDate
 * @param {object} [statKeyMap]    map category→statKey (mặc định TASK_STAT_KEY_MAP)
 * @returns {object} task mới đã áp thay đổi
 */
export function applyTaskEdit(task, patch, statKeyMap = TASK_STAT_KEY_MAP) {
  if (!task) return task;
  const p = patch || {};
  const next = { ...task };

  if (p.title != null) {
    const t = String(p.title).trim();
    if (t) next.title = t; // giữ tên cũ nếu sửa thành rỗng
  }

  if (p.category != null) {
    next.category = p.category;
    next.statKey = statKeyMap[p.category] || "discipline";
  }

  // EXP/Điểm là 1 con số trong form → đồng bộ cả exp lẫn points (khớp addCustomTask).
  if (p.exp != null) {
    const v = toInt(p.exp, 0, 0);
    next.exp = v;
    next.points = v;
  }

  if (p.energy != null) next.energy = toInt(p.energy, 0, 0);

  // Pha E — Xu tiêu vặt/task (bố mẹ đặt trực tiếp hoặc auto-chia quỹ). ≥0, không bịa.
  if (p.coinReward != null) next.coinReward = toInt(p.coinReward, 0, 0);

  // verifyType đổi kèm quy tắc durationMin: chỉ "focus" mới có timer (khớp UI + constants).
  if (p.verifyType != null) {
    next.verifyType = p.verifyType;
    if (p.verifyType === "focus") {
      next.durationMin = toInt(p.durationMin ?? next.durationMin, 1, 10);
    } else {
      next.durationMin = undefined;
    }
  } else if (p.durationMin != null && next.verifyType === "focus") {
    next.durationMin = toInt(p.durationMin, 1, 10);
  }

  if (p.isMandatory != null) next.isMandatory = !!p.isMandatory;

  // GĐ0 North Star: cờ "quan trọng" + hạn (phụ huynh gắn để đo việc con tự khởi động).
  if (p.importance != null) next.importance = !!p.importance;
  if (p.dueDate !== undefined) next.dueDate = p.dueDate === null ? null : String(p.dueDate);

  // P1 Routine Planner: buổi trong ngày, lịch lặp theo thứ & bật/tắt nhanh
  if (p.timeBlock != null && VALID_TIME_BLOCKS.has(p.timeBlock)) next.timeBlock = p.timeBlock;
  if (p.schedule !== undefined) next.schedule = normalizeSchedule(p.schedule);
  if (p.enabled !== undefined) next.enabled = Boolean(p.enabled);

  return next;
}
