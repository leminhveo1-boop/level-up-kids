import { describe, test, expect } from "vitest";
import fs from "node:fs";
import path from "node:path";
import {
  createDefaultWeekly10,
  recordWeekly10Violation,
  settleWeekly10,
  updateWeekly10Config,
} from "@/lib/game/weekly10";
import { commitParentWeekly10Mutation } from "@/lib/game/weekly10Persistence";

const MON = new Date("2026-12-07T09:00:00+07:00");
const SUN = new Date("2026-12-13T20:00:00+07:00");
const CHILD_ID = "11111111-1111-4111-8111-111111111111";
const VALID_PIN = "2468";

/**
 * Authoritative PostgreSQL-semantics simulator khớp 1-1 với
 * `supabase/migrations/20261208000001_weekly10_atomic_guard.sql`:
 * - Serialized row lock (`FOR UPDATE`)
 * - Server-side `verify_parent_pin`
 * - Optimistic CAS (`p_expected_revision`) + `processedEventIds`
 * - Stamp card commitment lock (`STAMP_CARD_LOCKED_IN_PROGRESS`)
 * - `protect_weekly10_parent_fields` BEFORE UPDATE trigger on direct `.upsert()`
 */
function createAuthoritativeSupabaseStub(initialState, validPin = VALID_PIN) {
  let dbState = JSON.parse(JSON.stringify(initialState));
  let lockChain = Promise.resolve();

  const serialize = (fn) => {
    const run = lockChain.then(fn, fn);
    lockChain = run.catch(() => {});
    return run;
  };

  return {
    getDbState: () => JSON.parse(JSON.stringify(dbState)),

    rpc: (name, args) =>
      serialize(async () => {
        if (name !== "apply_weekly10_mutation") {
          return { data: null, error: { message: `Unknown RPC ${name}` } };
        }
        // Artificial micro-delay to verify serialized FOR UPDATE under Promise.all
        await new Promise((r) => setTimeout(r, 5));

        const { p_child_id, p_parent_pin, p_expected_revision, p_event_id, p_next_weekly10 } = args;
        if (p_child_id !== CHILD_ID) return { data: { ok: false, error: "FORBIDDEN_CHILD" }, error: null };
        if (!p_parent_pin || p_parent_pin !== validPin) {
          return { data: { ok: false, error: "UNAUTHORIZED_PARENT_PIN" }, error: null };
        }

        const cur = dbState.weekly10;
        if (p_event_id && (cur.processedEventIds || []).includes(p_event_id)) {
          return { data: { ok: false, error: "DUPLICATE_EVENT", current_weekly10: cur }, error: null };
        }
        if (cur.revision !== p_expected_revision) {
          return {
            data: {
              ok: false,
              error: "CONFLICT_STALE_REVISION",
              current_revision: cur.revision,
              current_weekly10: cur,
            },
            error: null,
          };
        }
        if (p_next_weekly10.revision !== cur.revision + 1) {
          return { data: { ok: false, error: "INVALID_NEXT_REVISION" }, error: null };
        }

        // P1-01 DB guard
        const oldCard = cur.stampCard;
        const newCard = p_next_weekly10.stampCard;
        const validClaim = oldCard.readyToClaim && newCard.filled === 0 && !newCard.readyToClaim;
        if (oldCard.filled > 0 && !validClaim) {
          if (oldCard.target !== newCard.target || oldCard.title !== newCard.title || oldCard.icon !== newCard.icon) {
            return { data: { ok: false, error: "STAMP_CARD_LOCKED_IN_PROGRESS", current_weekly10: cur }, error: null };
          }
        }

        dbState = { ...dbState, weekly10: JSON.parse(JSON.stringify(p_next_weekly10)) };
        return { data: { ok: true, weekly10: dbState.weekly10 }, error: null };
      }),

    /** Simulates direct PostgREST client upsert bypassing UI (enforces BEFORE UPDATE trigger). */
    directUpsertAsClient: (incomingState) =>
      serialize(async () => {
        const oldW = dbState.weekly10;
        const newW = incomingState.weekly10 || {};
        const safeW = JSON.parse(JSON.stringify(oldW));

        if (
          newW.independentDays === oldW.independentDays + 1 &&
          newW.lastIndependentDate &&
          newW.lastIndependentDate !== oldW.lastIndependentDate
        ) {
          safeW.independentDays = newW.independentDays;
          safeW.lastIndependentDate = newW.lastIndependentDate;
        }

        if (!oldW.settled && !oldW.pendingRepair && newW.pendingRepair) {
          safeW.pendingRepair = JSON.parse(JSON.stringify(newW.pendingRepair));
        }

        dbState = { ...incomingState, weekly10: safeW };
        return { data: dbState, error: null };
      }),
  };
}

describe("P0-01 — Dual-device Concurrent Atomic CAS (Zero Lost Update / Zero Double Settle)", () => {
  test("Hai thiết bị cùng đọc revision=10 và đồng thời chốt tuần → đúng 1 lần thành công, thiết bị 2 nhận CONFLICT & sync bản mới", async () => {
    const baseW = { ...createDefaultWeekly10(MON), revision: 10, shares: 8 };
    baseW.stampCard = { icon: "📚", title: "Truyện mới", filled: 4, target: 20, readyToClaim: false };
    const initial = { weekly10: baseW };
    const stub = createAuthoritativeSupabaseStub(initial);

    // Device A (Bố) & Device B (Mẹ) đều đọc cùng snapshot revision=10
    const snapA = stub.getDbState();
    const snapB = stub.getDbState();

    const [resA, resB] = await Promise.all([
      commitParentWeekly10Mutation({
        supabase: stub,
        isCloudChild: true,
        childId: CHILD_ID,
        parentPin: VALID_PIN,
        prevState: snapA,
        eventId: "settle_device_A",
        mutateFn: (st, now) => settleWeekly10(st, { actor: "parent", eventId: "settle_device_A" }, now),
        now: SUN,
      }),
      commitParentWeekly10Mutation({
        supabase: stub,
        isCloudChild: true,
        childId: CHILD_ID,
        parentPin: VALID_PIN,
        prevState: snapB,
        eventId: "settle_device_B",
        mutateFn: (st, now) => settleWeekly10(st, { actor: "parent", eventId: "settle_device_B" }, now),
        now: SUN,
      }),
    ]);

    const outcomes = [resA, resB];
    const winners = outcomes.filter((o) => o.result.success);
    const losers = outcomes.filter((o) => !o.result.success);

    expect(winners).toHaveLength(1);
    expect(losers).toHaveLength(1);
    expect(losers[0].result.error).toBe("CONFLICT_STALE_REVISION");
    expect(losers[0].syncedFromServer).toBe(true);
    expect(losers[0].state.weekly10.settled).toBe(true);

    // Thẻ chỉ được cộng ĐÚNG 1 lần: 4 + 8 = 12 (KHÔNG phải 20!)
    const finalDb = stub.getDbState().weekly10;
    expect(finalDb.revision).toBe(11);
    expect(finalDb.settled).toBe(true);
    expect(finalDb.stampCard.filled).toBe(12);
  });

  test("Hai thiết bị đồng thời ghi nhận vi phạm trên cùng revision=5 → 0 Lost Update", async () => {
    const baseW = { ...createDefaultWeekly10(MON), revision: 5, shares: 10 };
    const ruleId = baseW.rules.find((r) => r.familiarized).id;
    const stub = createAuthoritativeSupabaseStub({ weekly10: baseW });

    const snapA = stub.getDbState();
    const snapB = stub.getDbState();

    const [resA, resB] = await Promise.all([
      commitParentWeekly10Mutation({
        supabase: stub,
        isCloudChild: true,
        childId: CHILD_ID,
        parentPin: VALID_PIN,
        prevState: snapA,
        eventId: "viol_A",
        mutateFn: (st, now) => recordWeekly10Violation(st, { ruleId, actor: "parent", eventId: "viol_A" }, now),
        now: MON,
      }),
      commitParentWeekly10Mutation({
        supabase: stub,
        isCloudChild: true,
        childId: CHILD_ID,
        parentPin: VALID_PIN,
        prevState: snapB,
        eventId: "viol_B",
        mutateFn: (st, now) => recordWeekly10Violation(st, { ruleId, actor: "parent", eventId: "viol_B" }, now),
        now: MON,
      }),
    ]);

    expect([resA.result.success, resB.result.success].filter(Boolean)).toHaveLength(1);
    const loser = resA.result.success ? resB : resA;
    expect(loser.result.error).toBe("CONFLICT_STALE_REVISION");
    expect(loser.state.weekly10.shares).toBe(9);
    expect(stub.getDbState().weekly10.shares).toBe(9);
    expect(stub.getDbState().weekly10.revision).toBe(6);
  });
});

describe("P0-02 — Backend Fail-Closed Authorization (Bypass UI blocked at persistence boundary)", () => {
  test("Phiên Con gọi RPC trực tiếp không có PIN hoặc PIN sai → bị từ chối UNAUTHORIZED_PARENT_PIN, DB nguyên vẹn", async () => {
    const initial = { weekly10: { ...createDefaultWeekly10(MON), shares: 6 } };
    const stub = createAuthoritativeSupabaseStub(initial);

    const noPin = await commitParentWeekly10Mutation({
      supabase: stub,
      isCloudChild: true,
      childId: CHILD_ID,
      parentPin: "",
      prevState: initial,
      eventId: "kid_bypass_1",
      mutateFn: (st, now) => settleWeekly10(st, { actor: "parent", eventId: "kid_bypass_1" }, now),
      now: SUN,
    });
    expect(noPin.result.success).toBe(false);
    expect(noPin.result.error).toBe("UNAUTHORIZED_PARENT_PIN");

    const wrongPin = await commitParentWeekly10Mutation({
      supabase: stub,
      isCloudChild: true,
      childId: CHILD_ID,
      parentPin: "0000",
      prevState: initial,
      eventId: "kid_bypass_2",
      mutateFn: (st, now) => updateWeekly10Config(st, { actor: "parent", patch: { moneyMaxVnd: 999000 } }, now),
      now: MON,
    });
    expect(wrongPin.result.success).toBe(false);
    expect(wrongPin.result.error).toBe("UNAUTHORIZED_PARENT_PIN");
    expect(stub.getDbState().weekly10.shares).toBe(6);
    expect(stub.getDbState().weekly10.settled).toBe(false);
  });

  test("Phiên Con bỏ qua UI gọi thẳng PostgREST upsert sửa shares=10 / filled=20 → trigger khóa cứng về old.weekly10", async () => {
    const initial = {
      tasks: [],
      weekly10: { ...createDefaultWeekly10(MON), shares: 5, independentDays: 4, lastIndependentDate: "2026-12-07" },
    };
    const stub = createAuthoritativeSupabaseStub(initial);

    // Con thử tự sửa shares=10, stampCard.filled=20, settled=true và nhảy independentDays lên 99
    await stub.directUpsertAsClient({
      ...initial,
      weekly10: {
        ...initial.weekly10,
        shares: 10,
        settled: true,
        stampCard: { ...initial.weekly10.stampCard, filled: 20, readyToClaim: true },
        independentDays: 99,
        lastIndependentDate: "2026-12-08",
      },
    });

    const afterHack = stub.getDbState().weekly10;
    expect(afterHack.shares).toBe(5);
    expect(afterHack.settled).toBe(false);
    expect(afterHack.stampCard.filled).toBe(0);
    expect(afterHack.independentDays).toBe(4); // hack nhảy +95 bị chặn

    // Phiên Con cập nhật hợp lệ: independentDays +1 cho ngày mới & gửi pendingRepair
    await stub.directUpsertAsClient({
      ...initial,
      weekly10: {
        ...initial.weekly10,
        independentDays: 5,
        lastIndependentDate: "2026-12-08",
        pendingRepair: { slipId: "sl_1", ruleId: "w10_r1", ruleTitle: "Tắt màn hình", dateKey: "2026-12-08" },
      },
    });

    const afterValidKid = stub.getDbState().weekly10;
    expect(afterValidKid.shares).toBe(5);
    expect(afterValidKid.independentDays).toBe(5);
    expect(afterValidKid.pendingRepair?.slipId).toBe("sl_1");
  });
});

describe("SQL Migration Contract Audit — 20261208000001_weekly10_atomic_guard.sql", () => {
  test("chứa đầy đủ FOR UPDATE, verify_parent_pin, CAS revision, Stamp Card Lock và Trigger bảo vệ", () => {
    const sqlPath = path.resolve("supabase/migrations/20261208000001_weekly10_atomic_guard.sql");
    const sql = fs.readFileSync(sqlPath, "utf8");
    expect(sql).toContain("apply_weekly10_mutation");
    expect(sql).toContain("for update");
    expect(sql).toContain("public.verify_parent_pin");
    expect(sql).toContain("CONFLICT_STALE_REVISION");
    expect(sql).toContain("UNAUTHORIZED_PARENT_PIN");
    expect(sql).toContain("STAMP_CARD_LOCKED_IN_PROGRESS");
    expect(sql).toContain("protect_weekly10_parent_fields");
    expect(sql).toContain("revoke all on function public.apply_weekly10_mutation");
  });
});
