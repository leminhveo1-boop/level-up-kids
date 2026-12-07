import { describe, test, expect } from "vitest";
import { migrateState } from "@/lib/game/migrate";
import { STATE_VERSION, createInitialState, DEFAULT_PARENT_CONFIG, DEFAULT_REWARDS, reconcilePetRewardCurrency } from "@/lib/game/constants";

describe("migrateState — rescale tỷ giá 1 xu = 1000đ (version-gated)", () => {
  test("state v1 (chưa có stateVersion): ví chia 7 + đóng dấu stateVersion", () => {
    const out = migrateState({ charName: "A", heroCoins: 700 });
    expect(out.heroCoins).toBe(100); // 700 / 7 ≈ 100 (bảo toàn giá trị tiền thật)
    expect(out.stateVersion).toBe(STATE_VERSION);
    expect(out.coinRescaleNotice).toBe(true);
  });

  test("idempotent: load lại state v2 KHÔNG chia ví lần nữa", () => {
    const v1 = migrateState({ charName: "A", heroCoins: 700 });
    const v2 = migrateState(v1);
    expect(v2.heroCoins).toBe(v1.heroCoins); // 100 → 100, không bị chia tiếp
    expect(v2.stateVersion).toBe(STATE_VERSION);
  });

  test("quà heroCoins custom/đã sửa → cost chia 7", () => {
    const out = migrateState({
      charName: "A",
      stateVersion: undefined, // v1
      rewards: [
        { id: "custom_1", title: "Quà tự đặt", cost: 350, currency: "heroCoins", type: "perk" },
      ],
    });
    const custom = out.rewards.find((r) => r.id === "custom_1");
    expect(custom.cost).toBe(50); // 350 / 7 = 50
  });

  test("seed mặc định CHƯA sửa → thay bằng giá mới (không rescale mù)", () => {
    const out = migrateState({
      charName: "A",
      rewards: [
        { id: "r5", title: "Một ly kem tươi siêu to khổng lồ 🍨", cost: 100, currency: "heroCoins", type: "perk", value: "ice_cream" },
      ],
    });
    const r5 = out.rewards.find((r) => r.id === "r5");
    expect(r5.cost).toBe(20); // giá catalog mới, không phải 100/7
  });

  test("quà points (screen-time/skip-card) KHÔNG bị đụng", () => {
    const out = migrateState({
      charName: "A",
      rewards: [
        { id: "custom_pt", title: "Thẻ điểm tự đặt", cost: 80, currency: "points", type: "game_time" },
      ],
    });
    const pt = out.rewards.find((r) => r.id === "custom_pt");
    expect(pt.cost).toBe(80); // giữ nguyên
  });
});

describe("migrateState — parentConfig merge defaults", () => {
  test("save cũ thiếu key mới → được điền default (smartAutoApprove)", () => {
    const old = migrateState({ parentConfig: { screenMaxMinutesPerDay: 45 } });
    expect(old.parentConfig.screenMaxMinutesPerDay).toBe(45); // giữ giá trị đã lưu
    expect(old.parentConfig.smartAutoApprove).toBe(true); // key mới có default
    expect(old.parentConfig.maxCoinBalance).toBe(2000);
  });

  test("save đã tắt smartAutoApprove → không bị default ghi đè", () => {
    const s = migrateState({ parentConfig: { smartAutoApprove: false } });
    expect(s.parentConfig.smartAutoApprove).toBe(false);
  });

  test("không có parentConfig → nguyên bộ default", () => {
    const s = migrateState({ charName: "A" });
    expect(s.parentConfig.smartAutoApprove).toBe(true);
    expect(s.parentConfig.requireAllMandatory).toBe(true);
  });
});

// Pha E — B1: data model Lương xu minh bạch có trần (allowance)
describe("Pha E B1 — allowance data model + migration", () => {
  test("DEFAULT_PARENT_CONFIG có allowanceBudgetVnd=0 (lương xu TẮT mặc định) + allowancePeriod=week", () => {
    expect(DEFAULT_PARENT_CONFIG.allowanceBudgetVnd).toBe(0);
    expect(DEFAULT_PARENT_CONFIG.allowancePeriod).toBe("week");
  });

  test("createInitialState có allowance rỗng + config quỹ mặc định", () => {
    const s = createInitialState({ name: "A" });
    expect(s.allowance).toEqual({ periodKey: "", earnedCoins: 0 });
    expect(s.parentConfig.allowanceBudgetVnd).toBe(0);
    expect(s.parentConfig.allowancePeriod).toBe("week");
  });

  test("state cũ KHÔNG có allowance → điền default {periodKey:'', earnedCoins:0}", () => {
    const s = migrateState({ charName: "A", heroCoins: 50 });
    expect(s.allowance).toEqual({ periodKey: "", earnedCoins: 0 });
  });

  test("state cũ thiếu config quỹ → parentConfig được vá field mới", () => {
    const s = migrateState({ parentConfig: { screenMaxMinutesPerDay: 45 } });
    expect(s.parentConfig.allowanceBudgetVnd).toBe(0);
    expect(s.parentConfig.allowancePeriod).toBe("week");
  });

  test("allowance đã lưu → giữ nguyên, không reset (Q4 giữ tài sản trẻ)", () => {
    const s = migrateState({
      stateVersion: STATE_VERSION,
      allowance: { periodKey: "2026-W30", earnedCoins: 120 },
    });
    expect(s.allowance).toEqual({ periodKey: "2026-W30", earnedCoins: 120 });
  });

  test("bố mẹ đã đặt quỹ → giữ giá trị, không bị default 0 ghi đè", () => {
    const s = migrateState({ parentConfig: { allowanceBudgetVnd: 200000, allowancePeriod: "month" } });
    expect(s.parentConfig.allowanceBudgetVnd).toBe(200000);
    expect(s.parentConfig.allowancePeriod).toBe("month");
  });
});

// Pha E — B4: pet/thẻ đổi tiền tệ Xu → Điểm ⭐ (rp2 giữ Xu rẻ)
describe("Pha E B4 — pet/thẻ đổi tiền tệ Xu → Điểm ⭐", () => {
  test("DEFAULT_REWARDS: trứng thường/rồng/thuốc/combo + thẻ băng = points; rp2 sói = heroCoins rẻ", () => {
    const by = Object.fromEntries(DEFAULT_REWARDS.map((r) => [r.id, r]));
    expect(by.rp1.currency).toBe("points");
    expect(by.rp3.currency).toBe("points");
    expect(by.rp4.currency).toBe("points");
    expect(by.rp5.currency).toBe("points");
    expect(by.rf1.currency).toBe("points");
    expect(by.rp2.currency).toBe("heroCoins"); // DUY NHẤT giữ Xu
    expect(by.rp2.cost).toBe(15); // giá rẻ tiêu vặt
  });

  test("reconcile seed CHƯA sửa (currency cũ heroCoins) → đổi sang points + giá mới", () => {
    const old = [
      { id: "rp1", title: "Mua 🥚 Trứng Thường (Ấp cáo, mèo, gấu trúc)", cost: 15, currency: "heroCoins", type: "pet_egg", value: "base" },
    ];
    const { rewards, changed } = reconcilePetRewardCurrency(old);
    expect(changed).toBe(true);
    expect(rewards[0].currency).toBe("points");
    expect(rewards[0].cost).toBe(60);
  });

  test("reconcile rp2 title CŨ → title mới + heroCoins cost 15 (giữ Xu rẻ)", () => {
    const old = [
      { id: "rp2", title: "Mua 🐺 Trứng Sói Chiến (Ấp sói nguyên tố hiếm)", cost: 40, currency: "heroCoins", type: "pet_egg", value: "wolf" },
    ];
    const { rewards } = reconcilePetRewardCurrency(old);
    expect(rewards[0].currency).toBe("heroCoins");
    expect(rewards[0].cost).toBe(15);
    expect(rewards[0].title).toContain("tiêu vặt");
  });

  test("parent ĐÃ đổi tên pet reward → KHÔNG đụng (tôn trọng tuỳ biến)", () => {
    const custom = [
      { id: "rp1", title: "Trứng đặc biệt của nhà mình", cost: 99, currency: "heroCoins", type: "pet_egg", value: "base" },
    ];
    const { rewards, changed } = reconcilePetRewardCurrency(custom);
    expect(changed).toBe(false);
    expect(rewards[0].currency).toBe("heroCoins");
    expect(rewards[0].cost).toBe(99);
  });

  test("idempotent: seed đã chuẩn Pha E → changed=false", () => {
    const { changed } = reconcilePetRewardCurrency(DEFAULT_REWARDS);
    expect(changed).toBe(false);
  });

  test("migrate state v2 cũ (pet còn Xu) → được reconcile sang Điểm", () => {
    const s = migrateState({
      stateVersion: STATE_VERSION,
      rewards: [
        { id: "rp1", title: "Mua 🥚 Trứng Thường (Ấp cáo, mèo, gấu trúc)", cost: 15, currency: "heroCoins", type: "pet_egg", value: "base" },
        { id: "rp3", title: "Mua 🐉 Trứng Rồng Thần (Ấp rồng bay huyền thoại)", cost: 70, currency: "heroCoins", type: "pet_egg", value: "dragon" },
      ],
    });
    const by = Object.fromEntries(s.rewards.map((r) => [r.id, r]));
    expect(by.rp1.currency).toBe("points");
    expect(by.rp3.currency).toBe("points");
    expect(by.rp3.cost).toBe(300);
  });
});

describe("migrateState — §13 birthYear (JSONB document, không migration prod)", () => {
  test("state cũ không có birthYear → null (an toàn, fallback ui_mode)", () => {
    expect(migrateState({ charName: "A" }).birthYear).toBe(null);
  });
  test("giữ nguyên birthYear hợp lệ đã lưu", () => {
    expect(migrateState({ charName: "A", birthYear: 2017 }).birthYear).toBe(2017);
  });
  test("birthYear rác (chuỗi/thập phân) → null, không phá state", () => {
    expect(migrateState({ birthYear: "2017" }).birthYear).toBe(null);
    expect(migrateState({ birthYear: 2017.5 }).birthYear).toBe(null);
  });
  test("createInitialState nhận opts.birthYear", () => {
    expect(createInitialState({ birthYear: 2015 }).birthYear).toBe(2015);
    expect(createInitialState({}).birthYear).toBe(null);
  });
});

describe("migrateState — P0 bảo toàn dữ liệu kế hoạch & TKB qua reload", () => {
  test("giữ nguyên tomorrowPlan, timetable, todayReview, remindersToday sau migrate", () => {
    const samplePlan = {
      targetDate: "2026-12-08",
      focusTaskId: "t1",
      items: [{ taskId: "t1", title: "Đọc sách", isMandatory: false }],
      anchor: "Sau ăn tối",
      firstStep: "Mở sách",
      createdAt: 1700000000000,
    };
    const sampleTimetable = {
      version: 1,
      enabled: true,
      subjects: { toan: { id: "toan", name: "Toán", hasHomework: true, needsPrep: true } },
      week: { mon: ["toan"], tue: [], wed: [], thu: [], fri: [], sat: [], sun: [] },
    };
    const sampleReview = { mood: "good", at: 1700000000000 };

    const out = migrateState({
      stateVersion: STATE_VERSION,
      charName: "Bo",
      tomorrowPlan: samplePlan,
      timetable: sampleTimetable,
      todayReview: sampleReview,
      remindersToday: 2,
    });

    expect(out.tomorrowPlan).toEqual(samplePlan);
    expect(out.timetable).toEqual(sampleTimetable);
    expect(out.todayReview).toEqual(sampleReview);
    expect(out.remindersToday).toBe(2);
  });

  test("state cũ thiếu 4 field trên → điền default an toàn (null/0)", () => {
    const out = migrateState({ stateVersion: STATE_VERSION, charName: "Bo" });
    expect(out.tomorrowPlan).toBeNull();
    expect(out.timetable).toBeNull();
    expect(out.todayReview).toBeNull();
    expect(out.remindersToday).toBe(0);
  });
});

describe("P1 PA3 / B05 — migrateState bảo toàn weekly10, coPlan và idempotent", () => {
  test("chạy migrateState 2 lần liên tiếp cho kết quả đồng nhất (idempotent) và giữ shares=0 hợp lệ", () => {
    const raw = {
      stateVersion: STATE_VERSION,
      charName: "Bống",
      points: 45,
      tasks: [{ id: "t_old", title: "Gấp chăn", exp: 15, category: "discipline" }],
      weekly10: {
        weekKey: "2026-W50",
        shares: 0,
        rewardMode: "money",
        moneyMaxVnd: 50000,
        independentDays: 7,
      },
      coPlan: { weekGoal: "Học đúng giờ", studyWindow: "19:30-20:30", playWindow: "17:00-18:00", updatedAt: 1700000000000 },
    };
    const once = migrateState(raw);
    const twice = migrateState(once);
    expect(once.weekly10.shares).toBe(0);
    expect(once.weekly10.independentDays).toBe(7);
    expect(once.tasks[0].timeBlock).toBe("anytime");
    expect(once.tasks[0].schedule).toEqual({ type: "daily" });
    expect(once.coPlan.weekGoal).toBe("Học đúng giờ");
    expect(twice).toEqual(once);
  });

  test("state cũ chưa từng có weekly10 → khởi tạo mặc định 10/10 và giữ nguyên dữ liệu cũ", () => {
    const out = migrateState({ stateVersion: STATE_VERSION, charName: "Bo", points: 120, heroCoins: 30 });
    expect(out.points).toBe(120);
    expect(out.heroCoins).toBe(30);
    expect(out.weekly10.shares).toBe(10);
    expect(out.weekly10.rules.length).toBeGreaterThanOrEqual(3);
  });
});
