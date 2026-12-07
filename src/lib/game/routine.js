/**
 * Routine & Schedule Engine — PURE (không React).
 * Khung 4 buổi trong ngày, lịch lặp theo thứ (T2–CN) / 1-lần có hạn,
 * 4 bộ mẫu hoàn cảnh VN, và sinh việc TKB theo chế độ tách từng môn / gộp.
 * Múi giờ cố định: Asia/Ho_Chi_Minh (B02/B05).
 */

import { WEEKDAY_KEYS, parseTimetableText } from "./timetable";

export const VN_TIMEZONE = "Asia/Ho_Chi_Minh";

export const TIME_BLOCKS = [
  { key: "morning", label: "Buổi sáng", time: "06:30 – 08:00", greet: "Chào buổi sáng", hint: "Xong gọn việc sáng để bắt đầu ngày mới nhé!" },
  { key: "afternoon", label: "Chiều đi học về", time: "16:00 – 18:30", greet: "Đi học về rồi nè", hint: "Nghỉ 15 phút rồi hoàn thành việc buổi chiều nhé!" },
  { key: "evening", label: "Buổi tối", time: "19:30 – 21:30", greet: "Buổi tối tập trung", hint: "Hoàn thành việc tối để giữ trọn quà tuần nhé!" },
  { key: "anytime", label: "Việc cả ngày", time: "Linh hoạt", greet: "Hôm nay của con", hint: "Con tự chọn thứ tự làm việc nhé." },
];

const VALID_BLOCKS = new Set(TIME_BLOCKS.map((b) => b.key));
const VALID_DAYS = new Set(WEEKDAY_KEYS);
const VALID_SCHEDULE_TYPES = new Set(["daily", "weekdays", "weekend", "custom", "once"]);
const WEEKDAYS_SET = new Set(["mon", "tue", "wed", "thu", "fri"]);
const WEEKEND_SET = new Set(["sat", "sun"]);
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

const VN_PARTS_FMT = new Intl.DateTimeFormat("en-US", {
  timeZone: VN_TIMEZONE,
  year: "numeric",
  month: "2-digit",
  day: "2-digit",
  hour: "2-digit",
  hour12: false,
  weekday: "short",
});

const SHORT_WEEKDAY_MAP = {
  Sun: "sun",
  Mon: "mon",
  Tue: "tue",
  Wed: "wed",
  Thu: "thu",
  Fri: "fri",
  Sat: "sat",
};

/** Trích xuất ngày/thứ/giờ theo múi giờ Việt Nam (Asia/Ho_Chi_Minh). */
export function vnDateParts(now = new Date()) {
  const d = now instanceof Date ? now : new Date(now);
  const parts = {};
  for (const p of VN_PARTS_FMT.formatToParts(d)) {
    if (p.type !== "literal") parts[p.type] = p.value;
  }
  const hour = Number(parts.hour) % 24;
  return {
    year: Number(parts.year),
    month: Number(parts.month),
    day: Number(parts.day),
    hour,
    dateKey: `${parts.year}-${parts.month}-${parts.day}`,
    weekday: SHORT_WEEKDAY_MAP[parts.weekday] || "mon",
  };
}

/** Suy luận khung buổi hiện tại theo giờ VN. */
export function inferTimeBlockForDate(now = new Date()) {
  const { hour } = vnDateParts(now);
  if (hour < 12) return "morning";
  if (hour < 18) return "afternoon";
  return "evening";
}

/** Chuẩn hóa schedule an toàn (B05 — fail-closed về daily nếu dữ liệu thiếu/lỗi). */
export function normalizeSchedule(raw) {
  if (!raw || typeof raw !== "object" || !VALID_SCHEDULE_TYPES.has(raw.type)) {
    return { type: "daily" };
  }
  if (raw.type === "custom") {
    const days = Array.isArray(raw.days)
      ? [...new Set(raw.days.filter((d) => VALID_DAYS.has(d)))]
      : [];
    return { type: "custom", days };
  }
  if (raw.type === "once") {
    const dueDate = typeof raw.dueDate === "string" && DATE_RE.test(raw.dueDate) ? raw.dueDate : "";
    return { type: "once", dueDate };
  }
  return { type: raw.type };
}

/** Chuẩn hóa trường lịch trên một task mà không làm mất field cũ. */
export function normalizeTaskRoutine(task) {
  const timeBlock = VALID_BLOCKS.has(task?.timeBlock) ? task.timeBlock : "anytime";
  const schedule = normalizeSchedule(task?.schedule);
  const enabled = task?.enabled !== false;
  return { ...task, timeBlock, schedule, enabled };
}

/** Kiểm tra task có áp dụng cho ngày `now` (hoặc một dayKey cố định) không. */
export function taskAppliesToDate(task, now = new Date()) {
  if (!task || task.enabled === false) return false;
  const sch = normalizeSchedule(task.schedule);
  const { dateKey, weekday } = vnDateParts(now);
  if (sch.type === "daily") return true;
  if (sch.type === "weekdays") return WEEKDAYS_SET.has(weekday);
  if (sch.type === "weekend") return WEEKEND_SET.has(weekday);
  if (sch.type === "custom") return sch.days.includes(weekday);
  if (sch.type === "once") return Boolean(sch.dueDate) && sch.dueDate === dateKey;
  return true;
}

/** Kiểm tra task có áp dụng cho một ô thứ cố định (`mon..sun`) trong màn Lập kế hoạch. */
export function taskAppliesToWeekday(task, dayKey, referenceDate = new Date()) {
  if (!task) return false;
  const sch = normalizeSchedule(task.schedule);
  if (sch.type === "daily") return true;
  if (sch.type === "weekdays") return WEEKDAYS_SET.has(dayKey);
  if (sch.type === "weekend") return WEEKEND_SET.has(dayKey);
  if (sch.type === "custom") return sch.days.includes(dayKey);
  if (sch.type === "once" && sch.dueDate) {
    const d = new Date(`${sch.dueDate}T12:00:00+07:00`);
    return !Number.isNaN(d.getTime()) && vnDateParts(d).weekday === dayKey;
  }
  return vnDateParts(referenceDate).weekday === dayKey;
}

/** Lọc task của một ngày theo khung buổi (mặc định gộp `anytime` để tương thích user cũ). */
export function filterTasksForBlock(tasks, blockKey, now = new Date(), options = {}) {
  const { includeAnytime = true } = options;
  const list = Array.isArray(tasks) ? tasks : [];
  return list.filter((t) => {
    if (!taskAppliesToDate(t, now)) return false;
    const tb = VALID_BLOCKS.has(t.timeBlock) ? t.timeBlock : "anytime";
    if (blockKey === "all") return true;
    if (tb === blockKey) return true;
    return includeAnytime && tb === "anytime";
  });
}

export const ROUTINE_PRESETS = {
  school: {
    id: "school",
    name: "Tiểu học bán trú",
    meta: "Nhẹ buổi sáng · học buổi tối",
    items: [
      { title: "🛌 Gấp chăn và đánh răng đúng giờ", timeBlock: "morning", schedule: { type: "daily" }, category: "discipline", exp: 15, energy: 10, durationMin: 0, isMandatory: true },
      { title: "🎒 Chuẩn bị bình nước & cặp sách", timeBlock: "morning", schedule: { type: "weekdays" }, category: "discipline", exp: 15, energy: 10, durationMin: 0, isMandatory: true },
      { title: "👟 Cất giày dép, thay đồ & rửa tay", timeBlock: "afternoon", schedule: { type: "weekdays" }, category: "help", exp: 15, energy: 10, durationMin: 0, isMandatory: false },
      { title: "🏊 Vận động / thể thao 30 phút", timeBlock: "afternoon", schedule: { type: "custom", days: ["tue", "thu", "sat"] }, category: "strength", exp: 20, energy: 20, durationMin: 30, isMandatory: false },
      { title: "📚 Hoàn thành bài tập về nhà", timeBlock: "evening", schedule: { type: "weekdays" }, category: "intellect", exp: 25, energy: 20, durationMin: 30, isMandatory: true },
      { title: "📖 Đọc sách trước khi ngủ 15 phút", timeBlock: "evening", schedule: { type: "daily" }, category: "intellect", exp: 20, energy: 15, durationMin: 15, isMandatory: false },
      { title: "🧹 Dọn góc học tập cuối tuần", timeBlock: "anytime", schedule: { type: "weekend" }, category: "help", exp: 20, energy: 15, durationMin: 15, isMandatory: false },
    ],
  },
  summer: {
    id: "summer",
    name: "Lịch nghỉ hè",
    meta: "Đều sáng–chiều · cân bằng chơi",
    items: [
      { title: "🛌 Gấp chăn, vệ sinh cá nhân", timeBlock: "morning", schedule: { type: "daily" }, category: "discipline", exp: 15, energy: 10, durationMin: 0, isMandatory: true },
      { title: "✍️ Làm 2 trang phiếu ôn hè", timeBlock: "morning", schedule: { type: "weekdays" }, category: "intellect", exp: 25, energy: 20, durationMin: 25, isMandatory: true },
      { title: "🚲 Chạy xe / vận động ngoài trời 30p", timeBlock: "afternoon", schedule: { type: "daily" }, category: "strength", exp: 20, energy: 20, durationMin: 30, isMandatory: false },
      { title: "🍽️ Phụ bố mẹ dọn mâm cơm", timeBlock: "afternoon", schedule: { type: "daily" }, category: "help", exp: 15, energy: 15, durationMin: 0, isMandatory: false },
      { title: "📖 Đọc truyện 20 phút buổi tối", timeBlock: "evening", schedule: { type: "daily" }, category: "intellect", exp: 20, energy: 15, durationMin: 20, isMandatory: false },
    ],
  },
  exam: {
    id: "exam",
    name: "Tuần ôn thi",
    meta: "Chia nhỏ phiên 20p · ngủ sớm",
    items: [
      { title: "🛌 Dậy đúng giờ & ăn sáng đủ bữa", timeBlock: "morning", schedule: { type: "daily" }, category: "discipline", exp: 15, energy: 10, durationMin: 0, isMandatory: true },
      { title: "🧮 Ôn 1 đề ngắn Toán (20 phút)", timeBlock: "afternoon", schedule: { type: "weekdays" }, category: "intellect", exp: 25, energy: 20, durationMin: 20, isMandatory: true },
      { title: "🗣️ Đọc lại ghi chú Tiếng Việt / Anh", timeBlock: "evening", schedule: { type: "weekdays" }, category: "intellect", exp: 25, energy: 20, durationMin: 20, isMandatory: true },
      { title: "💤 Cất sách vở, đi ngủ trước 21h30", timeBlock: "evening", schedule: { type: "daily" }, category: "discipline", exp: 20, energy: 15, durationMin: 0, isMandatory: true },
    ],
  },
  weekend: {
    id: "weekend",
    name: "Cuối tuần nhẹ nhàng",
    meta: "Gọn phòng · chuẩn bị cho Thứ 2",
    items: [
      { title: "🌿 Tưới cây & xếp gọn phòng ngủ", timeBlock: "morning", schedule: { type: "weekend" }, category: "help", exp: 15, energy: 15, durationMin: 15, isMandatory: false },
      { title: "🍳 Cùng bố mẹ nấu 1 món cuối tuần", timeBlock: "afternoon", schedule: { type: "weekend" }, category: "connection", exp: 25, energy: 15, durationMin: 0, isMandatory: false },
      { title: "🎒 Soạn cặp sách chuẩn bị cho Thứ 2", timeBlock: "evening", schedule: { type: "custom", days: ["sun"] }, category: "discipline", exp: 15, energy: 10, durationMin: 0, isMandatory: true },
    ],
  },
};

const STAT_BY_CATEGORY = {
  strength: "strength",
  intellect: "intellect",
  creative: "creative",
  help: "help",
  connection: "help",
  discipline: "strength",
};

/** Tạo danh sách task sạch từ 1 trong 4 bộ mẫu hoàn cảnh VN. */
export function buildPresetTasks(presetId, prefix = "rp") {
  const preset = ROUTINE_PRESETS[presetId];
  if (!preset) return [];
  return preset.items.map((item, idx) => ({
    id: `${prefix}_${presetId}_${idx + 1}`,
    title: item.title,
    exp: item.exp,
    points: item.exp,
    energy: item.energy,
    category: item.category,
    completed: false,
    statKey: STAT_BY_CATEGORY[item.category] || "strength",
    statVal: 2,
    custom: true,
    isMandatory: Boolean(item.isMandatory),
    verifyType: item.durationMin > 0 ? "focus" : "trust",
    durationMin: item.durationMin || 0,
    timeBlock: item.timeBlock,
    schedule: normalizeSchedule(item.schedule),
    enabled: true,
    source: "preset",
  }));
}

/**
 * Sinh việc học theo buổi từ TKB dán nhanh (`parseTimetableText`),
 * hỗ trợ 2 chế độ: `"split"` (tách từng môn theo đúng thứ) hoặc `"merged"` (gộp 1 việc/buổi tối).
 */
export function buildTimetableRoutineTasks(text, mode = "split") {
  const parsed = parseTimetableText(text);
  if (!parsed.success) return { success: false, error: parsed.error, tasks: [] };

  const { timetable } = parsed;
  const tasks = [];

  if (mode === "merged") {
    for (const dayKey of WEEKDAY_KEYS) {
      const subIds = timetable.week[dayKey] || [];
      if (subIds.length === 0) continue;
      const names = subIds.map((id) => timetable.subjects[id]?.name).filter(Boolean);
      if (names.length === 0) continue;
      tasks.push({
        id: `tt_merged_${dayKey}`,
        title: `📚 Làm bài tập: ${names.join(", ")}`,
        exp: 20,
        points: 20,
        energy: 15,
        category: "intellect",
        completed: false,
        statKey: "intellect",
        statVal: 2,
        custom: true,
        isMandatory: true,
        verifyType: "trust",
        durationMin: 30,
        timeBlock: "evening",
        schedule: { type: "custom", days: [dayKey] },
        enabled: true,
        source: "timetable_routine",
      });
    }
    return { success: true, timetable, tasks };
  }

  // mode === "split": gom các thứ của từng môn để mỗi môn thành 1 task lặp đúng thứ
  const daysBySubject = new Map();
  for (const dayKey of WEEKDAY_KEYS) {
    for (const subId of timetable.week[dayKey] || []) {
      const sub = timetable.subjects[subId];
      if (!sub) continue;
      if (!daysBySubject.has(sub.id)) daysBySubject.set(sub.id, { name: sub.name, days: [] });
      const entry = daysBySubject.get(sub.id);
      if (!entry.days.includes(dayKey)) entry.days.push(dayKey);
    }
  }

  let idx = 0;
  for (const [subId, info] of daysBySubject.entries()) {
    tasks.push({
      id: `tt_split_${subId}`,
      title: `📘 Ôn & làm bài môn ${info.name}`,
      exp: 15,
      points: 15,
      energy: 15,
      category: "intellect",
      completed: false,
      statKey: "intellect",
      statVal: 2,
      custom: true,
      isMandatory: false,
      verifyType: "trust",
      durationMin: 15,
      timeBlock: idx % 2 === 0 ? "afternoon" : "evening",
      schedule: { type: "custom", days: info.days },
      enabled: true,
      source: "timetable_routine",
    });
    idx += 1;
  }

  return { success: true, timetable, tasks };
}
