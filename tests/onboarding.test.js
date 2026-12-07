import { describe, test, expect } from "vitest";
import { applyOnboardingSetup, ageBandForAge } from "@/lib/game/onboarding";
import { createInitialState } from "@/lib/game/constants";

describe("ageBandForAge", () => {
  test("maps child ages cleanly into setup age bands", () => {
    expect(ageBandForAge(5)).toBe("4-6");
    expect(ageBandForAge(6)).toBe("4-6");
    expect(ageBandForAge(7)).toBe("7-9");
    expect(ageBandForAge(9)).toBe("7-9");
    expect(ageBandForAge(10)).toBe("10-12");
    expect(ageBandForAge(11)).toBe("10-12");
    expect(ageBandForAge(12)).toBe("13-15");
    expect(ageBandForAge(15)).toBe("13-15");
    expect(ageBandForAge(null)).toBeNull();
  });
});

describe("applyOnboardingSetup — P0 bỏ dội 11 task rác + đồng bộ kinh tế + starter pet kit", () => {
  test("thay thế 11 DEFAULT_TASKS bằng lộ trình + việc đúng tuổi (không còn tìm hiểu AI hay 4 task bắt buộc rác)", () => {
    const initial = createInitialState({ name: "Bé Na", uiMode: "kid" });
    expect(initial.tasks.length).toBe(11);

    const { state, result } = applyOnboardingSetup(initial, {
      ageBand: "4-6",
      painpoints: ["ngang_buong"],
      selfStart: "none",
      selfPlan: "no",
      selectedJourneyId: "brush_teeth_46",
      extraTasks: [],
      fallbackAgeTasks: [
        { title: "🧸 Tự cất đồ chơi sau khi chơi", category: "help", exp: 10, points: 10, energy: 8 },
        { title: "👕 Tự mặc quần áo", category: "discipline", exp: 10, points: 10, energy: 8 },
        { title: "🥦 Ăn hết rau trong bữa cơm", category: "strength", exp: 15, points: 15, energy: 10 },
      ],
      rewards: [
        { title: "🍨 Một que kem yêu thích", vnd: 20000, enabled: true },
        { title: "🎈 Đi công viên", vnd: 80000, enabled: true },
      ],
      allowanceBudgetVnd: 0,
      now: 1700000000000,
    });

    expect(result.success).toBe(true);
    // Không còn 11 DEFAULT_TASKS rác
    expect(state.tasks.some((t) => t.id === "t4")).toBe(false); // không còn "Học tiếng Anh hoặc tìm hiểu AI"
    expect(state.tasks.some((t) => t.isMandatory)).toBe(false); // không bị 4 mandatory mặc định chặn đổi quà
    // Có việc của lộ trình + 2 việc nền đúng tuổi (tổng 3 việc gọn gàng, đủ mốc streak)
    expect(state.journey?.id).toBe("brush_teeth_46");
    expect(state.tasks.length).toBe(3);
    expect(state.tasks.some((t) => t.journeyId === "brush_teeth_46")).toBe(true);
  });

  test("không bật quỹ tiêu vặt (budget=0) → quà Bước 2 đổi bằng Điểm ⭐, bỏ 4 quà Xu mặc định chưa sửa", () => {
    const initial = createInitialState({ name: "Bé Na", uiMode: "kid" });
    const { state } = applyOnboardingSetup(initial, {
      ageBand: "7-9",
      painpoints: [],
      selfStart: "some",
      selfPlan: "sometimes",
      selectedJourneyId: "reading_79",
      extraTasks: [
        { title: "🛏️ Gấp chăn màn sau khi dậy", category: "discipline", exp: 15, points: 15, energy: 10 },
      ],
      rewards: [
        { title: "🍨 Ly kem", vnd: 25000, enabled: true },
        { title: "🎬 Xem phim", vnd: 100000, enabled: true },
      ],
      allowanceBudgetVnd: 0,
      now: 1700000000000,
    });

    const added = state.rewards.filter((r) => r.custom);
    expect(added).toHaveLength(2);
    expect(added.every((r) => r.currency === "points")).toBe(true);
    expect(added[0].cost).toBeGreaterThan(0);
    // Quà xu mặc định r5..r8 bị gỡ để không đứng 0/20 mãi mãi
    expect(state.rewards.some((r) => ["r5", "r6", "r7", "r8"].includes(r.id))).toBe(false);
    expect(state.parentConfig.allowanceBudgetVnd).toBe(0);
  });

  test("có bật quỹ tiêu vặt (budget > 0) → lưu quỹ, auto-chia coinReward cho task, quà Bước 2 dùng heroCoins", () => {
    const initial = createInitialState({ name: "An", uiMode: "kid" });
    const { state } = applyOnboardingSetup(initial, {
      ageBand: "7-9",
      painpoints: [],
      selfStart: "some",
      selfPlan: "sometimes",
      selectedJourneyId: null,
      extraTasks: [
        { title: "📚 Đọc sách 15 phút", category: "intellect", exp: 20, points: 20, energy: 15 },
        { title: "🧹 Quét nhà", category: "help", exp: 15, points: 15, energy: 12 },
        { title: "✍️ Làm bài tập", category: "intellect", exp: 25, points: 25, energy: 18 },
      ],
      rewards: [
        { title: "🍨 Ly kem", vnd: 25000, enabled: true },
      ],
      allowanceBudgetVnd: 70000,
      allowancePeriod: "week",
      now: 1700000000000,
    });

    expect(state.parentConfig.allowanceBudgetVnd).toBe(70000);
    expect(state.parentConfig.allowancePeriod).toBe("week");
    expect(state.tasks.some((t) => (t.coinReward || 0) > 0)).toBe(true);
    const added = state.rewards.find((r) => r.title === "🍨 Ly kem");
    expect(added.currency).toBe("heroCoins");
    expect(added.cost).toBe(25);
  });

  test("tặng Starter Pet Kit (1 trứng thường + 1 thuốc lửa + 2 thức ăn) khi trẻ chưa có pet/trứng", () => {
    const initial = createInitialState({ name: "Bo", uiMode: "kid" });
    const { state } = applyOnboardingSetup(initial, {
      ageBand: "7-9",
      selectedJourneyId: "reading_79",
      extraTasks: [],
      rewards: [],
      allowanceBudgetVnd: 0,
      now: 1700000000000,
    });

    expect(state.inventory.eggs.base).toBe(1);
    expect(state.inventory.potions.fire).toBe(1);
    expect(state.inventory.foods.meat).toBe(1);
    expect(state.inventory.foods.leaf).toBe(1);
  });

  test("không tặng trùng Starter Pet Kit nếu trẻ đã có pet", () => {
    const initial = {
      ...createInitialState({ name: "Bo", uiMode: "kid" }),
      pets: [{ id: "p1", name: "Cáo" }],
    };
    const { state } = applyOnboardingSetup(initial, {
      ageBand: "7-9",
      selectedJourneyId: "reading_79",
      extraTasks: [],
      rewards: [],
      allowanceBudgetVnd: 0,
      now: 1700000000000,
    });

    expect(state.inventory.eggs.base).toBe(0);
    expect(state.inventory.potions.fire).toBe(0);
  });

  test("bảo toàn parentConfig hiện có và lưu intake + scaffoldLevel đúng quy tắc", () => {
    const initial = {
      ...createInitialState({ name: "Minh", uiMode: "teen" }),
      parentConfig: { ...createInitialState().parentConfig, screenMaxMinutesPerDay: 45 },
    };
    const { state } = applyOnboardingSetup(initial, {
      ageBand: "13-15",
      painpoints: ["dien_thoai"],
      selfStart: "many",
      selfPlan: "yes",
      selectedJourneyId: "screen_1315",
      extraTasks: [],
      rewards: [],
      allowanceBudgetVnd: 0,
      now: 1700000000000,
    });

    expect(state.parentConfig.screenMaxMinutesPerDay).toBe(45);
    expect(state.parentConfig.scaffoldLevel).toBe(2);
    expect(state.parentConfig.intake.ageBand).toBe("13-15");
    expect(state.parentConfig.intake.painpoints).toEqual(["dien_thoai"]);
  });
});
