import { describe, test, expect } from "vitest";
import {
  TIME_BLOCKS,
  ROUTINE_PRESETS,
  inferTimeBlockForDate,
  normalizeTaskRoutine,
  taskAppliesToDate,
  filterTasksForBlock,
  buildPresetTasks,
  buildTimetableRoutineTasks,
} from "@/lib/game/routine";

const MON = new Date("2026-12-07T07:15:00+07:00"); // T2 sáng
const TUE_AFT = new Date("2026-12-08T16:45:00+07:00"); // T3 chiều
const THU_EVE = new Date("2026-12-10T20:00:00+07:00"); // T5 tối
const SAT_MOR = new Date("2026-12-12T08:00:00+07:00"); // T7 sáng

describe("routine.js — Khung buổi & Lịch lặp theo thứ", () => {
  test("suy luận đúng buổi theo giờ VN (Asia/Ho_Chi_Minh)", () => {
    expect(TIME_BLOCKS.map((b) => b.key)).toEqual(["morning", "afternoon", "evening", "anytime"]);
    expect(inferTimeBlockForDate(MON)).toBe("morning");
    expect(inferTimeBlockForDate(TUE_AFT)).toBe("afternoon");
    expect(inferTimeBlockForDate(THU_EVE)).toBe("evening");
  });

  test("tương thích ngược task cũ thiếu timeBlock/schedule/enabled", () => {
    const norm = normalizeTaskRoutine({ id: "old1", title: "Gấp chăn" });
    expect(norm.timeBlock).toBe("anytime");
    expect(norm.schedule).toEqual({ type: "daily" });
    expect(norm.enabled).toBe(true);
    expect(taskAppliesToDate(norm, MON)).toBe(true);
    expect(taskAppliesToDate(norm, SAT_MOR)).toBe(true);
  });

  test("lọc đúng weekdays, weekend, custom days và once dueDate", () => {
    const wd = { id: "1", schedule: { type: "weekdays" }, enabled: true };
    const we = { id: "2", schedule: { type: "weekend" }, enabled: true };
    const cu = { id: "3", schedule: { type: "custom", days: ["tue", "thu"] }, enabled: true };
    const once = { id: "4", schedule: { type: "once", dueDate: "2026-12-10" }, enabled: true };
    const off = { id: "5", schedule: { type: "daily" }, enabled: false };

    expect(taskAppliesToDate(wd, MON)).toBe(true);
    expect(taskAppliesToDate(wd, SAT_MOR)).toBe(false);
    expect(taskAppliesToDate(we, SAT_MOR)).toBe(true);
    expect(taskAppliesToDate(we, MON)).toBe(false);
    expect(taskAppliesToDate(cu, TUE_AFT)).toBe(true);
    expect(taskAppliesToDate(cu, MON)).toBe(false);
    expect(taskAppliesToDate(once, THU_EVE)).toBe(true);
    expect(taskAppliesToDate(once, MON)).toBe(false);
    expect(taskAppliesToDate(off, MON)).toBe(false);
  });

  test("filterTasksForBlock giữ đúng việc của buổi hiện tại + anytime (bảo vệ user cũ)", () => {
    const list = [
      { id: "m", timeBlock: "morning", schedule: { type: "daily" }, enabled: true },
      { id: "e", timeBlock: "evening", schedule: { type: "daily" }, enabled: true },
      { id: "a", timeBlock: "anytime", schedule: { type: "daily" }, enabled: true },
    ];
    const morningNow = filterTasksForBlock(list, "morning", MON, { includeAnytime: true });
    expect(morningNow.map((x) => x.id)).toEqual(["m", "a"]);

    const eveningOnly = filterTasksForBlock(list, "evening", THU_EVE, { includeAnytime: false });
    expect(eveningOnly.map((x) => x.id)).toEqual(["e"]);
  });

  test("4 bộ mẫu hoàn cảnh VN trả về danh sách task hợp lệ có timeBlock & schedule", () => {
    expect(Object.keys(ROUTINE_PRESETS)).toEqual(["school", "summer", "exam", "weekend"]);
    for (const key of Object.keys(ROUTINE_PRESETS)) {
      const built = buildPresetTasks(key);
      expect(built.length).toBeGreaterThanOrEqual(3);
      for (const tk of built) {
        expect(tk.id).toBeTruthy();
        expect(["morning", "afternoon", "evening", "anytime"]).toContain(tk.timeBlock);
        expect(tk.schedule?.type).toBeTruthy();
        expect(tk.enabled).toBe(true);
      }
    }
  });

  test("buildTimetableRoutineTasks hỗ trợ chế độ tách từng môn và gộp theo buổi", () => {
    const sample = "T2: Toán, Tiếng Việt\nT3: Toán, Tiếng Anh";
    const split = buildTimetableRoutineTasks(sample, "split");
    expect(split.success).toBe(true);
    expect(split.tasks.map((t) => t.title)).toEqual(
      expect.arrayContaining([
        expect.stringContaining("Toán"),
        expect.stringContaining("Tiếng Việt"),
        expect.stringContaining("Tiếng Anh"),
      ])
    );
    const toan = split.tasks.find((t) => t.title.includes("Toán"));
    expect(toan.schedule).toEqual({ type: "custom", days: ["mon", "tue"] });

    const merged = buildTimetableRoutineTasks(sample, "merged");
    expect(merged.success).toBe(true);
    expect(merged.tasks).toHaveLength(2);
    expect(merged.tasks[0].timeBlock).toBe("evening");
  });
});
