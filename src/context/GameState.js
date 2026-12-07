"use client";

import React, {
  createContext,
  useContext,
  useState,
  useEffect,
  useRef,
  useCallback,
  useMemo,
} from "react";
import confetti from "canvas-confetti";
import { useAuth } from "@/context/AuthContext";
import { getSupabase } from "@/lib/supabase/client";
import { createInitialState, reconcileRewardsForAge, BOSS_MAX_HP } from "@/lib/game/constants";
import { createTomorrowPlan, dateKey } from "@/lib/game/planning";
import { getScaffoldLevel, confirmScaffoldPromotion } from "@/lib/game/scaffolding";
import { updateRewardById } from "@/lib/game/rewards";
import { createDemoState, DEMO_CHILD_ID } from "@/lib/game/demo";
import { migrateState } from "@/lib/game/migrate";
import { ageGroupFor } from "@/lib/game/age";
import * as consequences from "@/lib/game/consequences";
import * as economy from "@/lib/game/economy";
import * as petSystem from "@/lib/game/pets";
import * as cosmeticsSystem from "@/lib/game/cosmetics";
import * as bossSystem from "@/lib/game/boss";
import { deductGiftCost, markGiftsRead as markGiftsReadPure } from "@/lib/game/gifting";
import { buildTinyTask } from "@/lib/game/habits";
import { applyDefer, requestHelp, applyDrop, clearRescue } from "@/lib/game/rescue";
import { applyTaskEdit, toInt } from "@/lib/game/taskEdit";
import * as journeySystem from "@/lib/game/journeys";
import { applyOnboardingSetup as applyOnboardingSetupPure } from "@/lib/game/onboarding";
import { generateTimetableTasks } from "@/lib/game/timetable";
import * as weekly10System from "@/lib/game/weekly10";
import {
  dispatchWeekly10Action,
  dispatchParentTasksSync,
  runDailyResetWithBoundedRetry,
  mergeCommittedWeekly10State,
  mergeCommittedTasksPatch,
  mergeRealtimeRemoteState,
} from "@/lib/game/weekly10Persistence";
import { buildPresetTasks, buildTimetableRoutineTasks, normalizeSchedule } from "@/lib/game/routine";
import { deliverGiftToSibling } from "@/lib/siblingGift";
import { playSound } from "@/lib/sound";

const GameContext = createContext(null);

const CLOUD_SYNC_DEBOUNCE_MS = 2500;

const stateKeyFor = (childId) => `luk_state_${childId}`;

const CUSTOM_TASK_STAT_KEY_MAP = { strength: "strength", intellect: "intellect", creative: "creative", help: "help", connection: "help" };

export function GameProvider({ children }) {
  const { authLoaded, cloudEnabled, user, activeChild, activeChildId, childProfiles, isCloudChild, verifyParentPin } = useAuth();
  const supabase = getSupabase();

  const [state, setState] = useState(null);
  const [isLoaded, setIsLoaded] = useState(false);
  const syncTimerRef = useRef(null);
  const loadedChildRef = useRef(null);
  const cloudRowExistsRef = useRef(false); // P0-01: separate initial INSERT from runtime UPDATE
  const activeChildIdRef = useRef(activeChildId); // P0-01: guard against cross-child RPC overwrite
  const sessionGenRef = useRef(0); // P0-01: incremented on every child profile switch
  const lastSavedAtRef = useRef(0); // realtime echo guard
  const stateRef = useRef(null);
  const parentSessionPinRef = useRef(""); // P0-02: memory-only PIN for authenticated parent RPCs (never persisted)

  activeChildIdRef.current = activeChildId;

  useEffect(() => {
    stateRef.current = state;
  }, [state]);

  const setParentSessionPin = useCallback((pin) => {
    parentSessionPinRef.current = typeof pin === "string" ? pin : "";
  }, []);

  // ---------------- LOAD (per active child; cloud-newest-wins) ----------------
  useEffect(() => {
    if (!authLoaded) return;

    if (!activeChildId) {
      sessionGenRef.current += 1;
      setState(null);
      loadedChildRef.current = null;
      setIsLoaded(true);
      return;
    }
    if (loadedChildRef.current === activeChildId) return;

    sessionGenRef.current += 1;
    const loadGen = sessionGenRef.current;

    // Demo mode: pre-built showcase state, never read from storage
    if (activeChildId === DEMO_CHILD_ID) {
      loadedChildRef.current = activeChildId;
      setState(createDemoState());
      setIsLoaded(true);
      return;
    }

    let cancelled = false;
    const load = async () => {
      setIsLoaded(false);

      let localData = null;
      try {
        const raw = localStorage.getItem(stateKeyFor(activeChildId));
        if (raw) localData = JSON.parse(raw);
      } catch {
        localData = null;
      }

      let cloudData = null;
      cloudRowExistsRef.current = false;
      if (cloudEnabled && supabase && user) {
        const { data } = await supabase
          .from("game_states")
          .select("state, updated_at")
          .eq("child_id", activeChildId)
          .maybeSingle();
        if (data?.state) {
          cloudRowExistsRef.current = true;
          cloudData = { ...data.state, savedAt: new Date(data.updated_at).getTime() };
        }
      }
      if (cancelled) return;

      let chosen;
      if (localData && cloudData) {
        chosen = (cloudData.savedAt || 0) > (localData.savedAt || 0) ? cloudData : localData;
      } else {
        chosen = cloudData || localData;
      }

      let pendingBirthYear = null;
      try {
        const rawBy = localStorage.getItem(`luk_pending_birthyear_${activeChildId}`);
        if (rawBy) {
          const parsed = parseInt(rawBy, 10);
          if (Number.isInteger(parsed) && parsed >= 1990 && parsed <= 2035) pendingBirthYear = parsed;
          localStorage.removeItem(`luk_pending_birthyear_${activeChildId}`);
        }
      } catch {
        /* storage unavailable */
      }

      let nextState = chosen
        ? migrateState(chosen)
        : createInitialState({
            name: activeChild?.name,
            charClass: activeChild?.char_class,
            uiMode: activeChild?.ui_mode,
            birthYear: pendingBirthYear,
          });

      if (pendingBirthYear !== null && !Number.isInteger(nextState.birthYear)) {
        nextState = { ...nextState, birthYear: pendingBirthYear };
      }

      if (!nextState.charName && activeChild?.name) {
        nextState = { ...nextState, charName: activeChild.name };
      }

      // One-time Value-Gap self-heal: teens seeded before age-aware rewards
      // still carry the kid perks (kem/đồ chơi) — swap to teen perks on load.
      const reconciled = reconcileRewardsForAge(nextState.rewards, activeChild?.ui_mode);
      if (reconciled.changed) nextState = { ...nextState, rewards: reconciled.rewards };

      // B02 + P0-02: với cloud child, server sở hữu revision và rollover tuần qua weekly10_dispatch('ensure_week');
      // chỉ local child mới roll cục bộ để không bao giờ lệch revision với DB.
      const childIsCloud = cloudEnabled && supabase && user && !String(activeChildId).startsWith("local_");
      if (childIsCloud) {
        const ensured = await dispatchWeekly10Action({
          supabase,
          isCloudChild: true,
          childId: activeChildId,
          action: "ensure_week",
          prevState: nextState,
          eventId: `ensure_${Date.now()}`,
        });
        if (cancelled || activeChildIdRef.current !== activeChildId || sessionGenRef.current !== loadGen) return;
        if (ensured.result?.success || ensured.syncedFromServer) {
          nextState = { ...nextState, weekly10: ensured.state.weekly10 };
        }
      } else {
        nextState = weekly10System.ensureWeekly10Week(nextState);
      }

      if (cancelled || activeChildIdRef.current !== activeChildId || sessionGenRef.current !== loadGen) return;
      loadedChildRef.current = activeChildId;
      setState(nextState);
      setIsLoaded(true);
    };

    load();
    return () => {
      cancelled = true;
    };
  }, [authLoaded, activeChildId, activeChild, cloudEnabled, supabase, user]);

  // ---------------- SAVE (localStorage immediate + cloud debounced) ----------------
  useEffect(() => {
    if (!isLoaded || !state || !activeChildId) return;
    if (loadedChildRef.current !== activeChildId) return; // P0-01: never persist previous child's state into new childId
    if (activeChildId === DEMO_CHILD_ID) return; // demo is never persisted

    const reqChildId = activeChildId;
    const reqGen = sessionGenRef.current;

    const toSave = { ...state, savedAt: Date.now() };
    lastSavedAtRef.current = toSave.savedAt;
    try {
      localStorage.setItem(stateKeyFor(reqChildId), JSON.stringify(toSave));
    } catch {
      /* storage full/unavailable — cloud sync still covers persistence */
    }

    if (cloudEnabled && supabase && user && !String(reqChildId).startsWith("local_")) {
      clearTimeout(syncTimerRef.current);
      // P0-02 (C8): Không đẩy snapshot của ngày cũ lên cloud khi đang chờ Daily Reset
      const todayKey = weekly10System.vnDateKey(new Date());
      if (toSave.lastResetDate && toSave.lastResetDate < todayKey) {
        return;
      }
      syncTimerRef.current = setTimeout(() => {
        if (activeChildIdRef.current !== reqChildId || sessionGenRef.current !== reqGen) return;
        const liveCur = stateRef.current;
        const liveToday = weekly10System.vnDateKey(new Date());
        if (toSave.lastResetDate && toSave.lastResetDate < liveToday) return;
        if (liveCur && (liveCur.tasksRevision || 0) > (toSave.tasksRevision || 0)) return;
        const nowIso = new Date().toISOString();
        // P0-01: Tách đường UPDATE runtime khỏi INSERT khởi tạo (và SQL trigger cũng đã hỗ trợ an toàn cả .upsert())
        const writePromise = cloudRowExistsRef.current
          ? supabase.from("game_states").update({ state: toSave, updated_at: nowIso }).eq("child_id", reqChildId)
          : supabase.from("game_states").upsert({ child_id: reqChildId, state: toSave, updated_at: nowIso });
        writePromise.then(async ({ error }) => {
          if (error) return;
          cloudRowExistsRef.current = true;
          if (activeChildIdRef.current !== reqChildId || sessionGenRef.current !== reqGen) return;
          // P0-02 + P1-02 + P1-03: sau khi tasks đã đồng bộ lên DB, để server tự xác minh ngày VN & ghi nhận independentDays
          const cur = stateRef.current;
          if (!cur) return;
          const today = weekly10System.vnDateKey(new Date());
          if (cur.weekly10?.lastIndependentDate === today) return;
          const checked = weekly10System.recordIndependentDay(cur, cur.tasks);
          if (checked === cur) return; // chưa hoàn thành đủ việc hôm nay -> không gọi RPC thừa
          const res = await dispatchWeekly10Action({
            supabase,
            isCloudChild: true,
            childId: reqChildId,
            action: "record_independent_day",
            prevState: cur,
            eventId: `ind_${today}`,
          });
          if (activeChildIdRef.current !== reqChildId || sessionGenRef.current !== reqGen) return;
          if ((res.result?.success && !res.result?.noop) || res.syncedFromServer) {
            setState((latest) =>
              mergeCommittedWeekly10State(latest, res.state.weekly10, {
                expectedChildId: reqChildId,
                currentChildId: activeChildIdRef.current,
                expectedGen: reqGen,
                currentGen: sessionGenRef.current,
              })
            );
          }
        });
      }, CLOUD_SYNC_DEBOUNCE_MS);
    }
    return () => clearTimeout(syncTimerRef.current);
  }, [state, isLoaded, activeChildId, cloudEnabled, supabase, user]);

  // ---------------- V1.2: Realtime remote updates (remote approve 📲) ----------------
  // P0-02 (C4): Kiểm tra activeChildIdRef + sessionGenRef ngay trong callback & functional updater;
  // từ chối TOÀN BỘ stale payload nếu remote weekly10.revision hoặc tasksRevision cũ hơn.
  useEffect(() => {
    if (!isLoaded || !cloudEnabled || !supabase || !user) return;
    if (!activeChildId || String(activeChildId).startsWith("local_") || activeChildId === DEMO_CHILD_ID) return;

    const subChildId = activeChildId;
    const subGen = sessionGenRef.current;

    const channel = supabase
      .channel(`gs_${subChildId}`)
      .on(
        "postgres_changes",
        { event: "UPDATE", schema: "public", table: "game_states", filter: `child_id=eq.${subChildId}` },
        (payload) => {
          if (activeChildIdRef.current !== subChildId || sessionGenRef.current !== subGen) return;
          const remote = payload.new?.state;
          if (!remote) return;
          setState((prev) => {
            const merged = mergeRealtimeRemoteState(prev, remote, {
              expectedChildId: subChildId,
              currentChildId: activeChildIdRef.current,
              expectedGen: subGen,
              currentGen: sessionGenRef.current,
              lastSavedAt: lastSavedAtRef.current,
              migrateFn: migrateState,
            });
            if (!merged.applied) return prev;
            lastSavedAtRef.current = merged.savedAt;
            return merged.state;
          });
        }
      )
      .subscribe();

    return () => {
      supabase.removeChannel(channel);
    };
  }, [isLoaded, cloudEnabled, supabase, user, activeChildId]);

  // ---------------- Screen-time absolute timer tick ----------------
  // Ticks a LOCAL state every 500ms instead of `state` itself, so the
  // autosave/cloud-sync effect below (which depends on `state`) doesn't fire
  // on every tick and starve cloud sync for the whole countdown. `state` is
  // only committed once, when the timer actually runs out.
  const [displaySecondsLeft, setDisplaySecondsLeft] = useState(null);

  useEffect(() => {
    if (!state?.isTimerActive || !state?.timerEndTime) return;
    const endTime = state.timerEndTime;

    const tick = () => {
      const now = Date.now();
      if (now >= endTime) {
        setDisplaySecondsLeft(0);
        setState((prev) => {
          if (!prev || !prev.isTimerActive) return prev;
          return { ...prev, screenTimeLeft: 0, isTimerActive: false, timerEndTime: 0 };
        });
        return;
      }
      setDisplaySecondsLeft(Math.ceil((endTime - now) / 1000));
    };

    tick();
    const interval = setInterval(tick, 500);
    return () => clearInterval(interval);
  }, [state?.isTimerActive, state?.timerEndTime]);

  // ---------------- Automatic daily reset (P0-01 + P0-02 C7: server-authoritative + bounded CAS retry) ----------------
  useEffect(() => {
    if (!isLoaded || !state || !activeChildId) return;
    if (loadedChildRef.current !== activeChildId) return;
    const todayStr = weekly10System.vnDateKey(new Date());
    if (state.lastResetDate && state.lastResetDate !== todayStr) {
      if (isCloudChild && supabase && activeChildId !== DEMO_CHILD_ID) {
        const reqChildId = activeChildId;
        const reqGen = sessionGenRef.current;
        runDailyResetWithBoundedRetry({
          supabase,
          isCloudChild: true,
          childId: reqChildId,
          initialState: state,
          todayStr,
          computeResetState: (st) => economy.resetDailyTasks(st, Math.random, st.lastResetDate, new Date()),
          maxRetries: 2,
        }).then((res) => {
          if (activeChildIdRef.current !== reqChildId || sessionGenRef.current !== reqGen) return;
          const patch = res.result?.success ? res.committedPatch : res.syncedFromServer ? res.conflictPatch : null;
          if (patch) {
            setState((latest) =>
              mergeCommittedTasksPatch(latest, patch, {
                expectedChildId: reqChildId,
                currentChildId: activeChildIdRef.current,
                expectedGen: reqGen,
                currentGen: sessionGenRef.current,
              })
            );
          }
        });
      } else {
        setState((prev) => (prev ? { ...economy.resetDailyTasks(prev, Math.random, prev.lastResetDate, new Date()), lastResetDate: todayStr } : prev));
      }
    } else if (!state.lastResetDate) {
      setState((prev) => (prev ? { ...prev, lastResetDate: todayStr } : prev));
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [isLoaded, state?.lastResetDate, state?.tasksRevision, activeChildId, isCloudChild, supabase]);

  // ---------------- Helpers ----------------
  /** Field setter that supports both value and functional updater. */
  const makeFieldSetter = useCallback(
    (field) => (valueOrFn) =>
      setState((prev) => {
        if (!prev) return prev;
        const nextVal = typeof valueOrFn === "function" ? valueOrFn(prev[field]) : valueOrFn;
        return { ...prev, [field]: nextVal };
      }),
    []
  );

  const fireConfetti = (opts) => {
    try {
      confetti(opts);
    } catch {
      /* canvas unavailable (SSR/test) */
    }
  };

  // ---------------- Game actions ----------------
  /**
   * Complete/uncomplete a task. V1.3: NO synchronous gates — every task is a
   * frictionless 1-tap claim → escrow. `focusEarned` grants the optional
   * focus-session bonus. Photos are stored device-only by the caller.
   * @param {string} id
   * @param {{ focusEarned?: boolean }} [opts]
   * @returns {{ success: boolean }}
   */
  const completeTask = useCallback((id, opts = {}) => {
    const outcome = { success: true };
    setState((prev) => {
      if (!prev) return prev;
      const task = prev.tasks.find((t) => t.id === id);
      if (!task) return prev;

      if (!task.completed) {
        playSound("complete");
        const { state: next, events } = economy.completeTask(prev, id, Math.random, {
          focusEarned: Boolean(opts.focusEarned),
        });
        if (events?.focusBonus > 0) {
          setTimeout(() => fireConfetti({ particleCount: 40, spread: 50, colors: ["#2E7D32", "#A7F3D0"] }), 120);
        }
        if (events?.leveledUp) {
          setTimeout(() => {
            playSound("level-up");
            fireConfetti({
              particleCount: 150,
              spread: 80,
              origin: { y: 0.6 },
              colors: ["#2E7D32", "#4CAF50", "#D97706", "#FAF8F5"],
            });
          }, 100);
        }
        if (events?.isCritical) {
          setTimeout(() => {
            playSound("coin");
            fireConfetti({ particleCount: 50, angle: 60, spread: 55, origin: { x: 0 }, colors: ["#D97706", "#FBBF24"] });
            fireConfetti({ particleCount: 50, angle: 120, spread: 55, origin: { x: 1 }, colors: ["#D97706", "#FBBF24"] });
          }, 150);
        }
        if (events?.bossDefeated) {
          setTimeout(() => fireConfetti({ particleCount: 200, spread: 100, origin: { y: 0.5 } }), 300);
        }
        // P0-02: chỉ tăng local cho local/demo child; cloud child gọi server weekly10_dispatch('record_independent_day')
        return isCloudChild ? next : weekly10System.recordIndependentDay(next, next.tasks);
      }

      playSound("uncomplete");
      return economy.uncompleteTask(prev, id).state;
    });
    return outcome;
  }, [isCloudChild]);

  // V1.3: Parent-log — parent marks a task done FOR the child (Token Economy
  // model: adult observes & credits; child never touches the phone). Completes
  // then auto-approves in one step, so points land immediately.
  const parentCompleteTask = useCallback((id) => {
    let outcome = { success: false };
    setState((prev) => {
      if (!prev) return prev;
      const task = prev.tasks.find((t) => t.id === id);
      if (!task || task.completed) return prev;
      const { state: done } = economy.completeTask(prev, id);
      const { state: approved } = economy.approveTask(done, id);
      const next = {
        ...approved,
        tasks: approved.tasks.map((t) => (t.id === id ? clearRescue(t) : t)),
      };
      outcome = { success: true };
      playSound("coin");
      return isCloudChild ? next : weekly10System.recordIndependentDay(next, next.tasks);
    });
    return outcome;
  }, [isCloudChild]);

  // ---------------- P0: Approval (escrow) actions ----------------
  const approveTask = useCallback((taskId) => {
    let outcome = { success: false };
    setState((prev) => {
      if (!prev) return prev;
      const { state: next, result } = economy.approveTask(prev, taskId);
      outcome = result;
      if (result.success) playSound("coin");
      return result.success ? next : prev;
    });
    return outcome;
  }, []);

  const approveAllPending = useCallback(() => {
    let outcome = { success: false };
    setState((prev) => {
      if (!prev) return prev;
      const { state: next, result } = economy.approveAllPending(prev);
      outcome = result;
      if (result.count > 0) {
        playSound("reward");
        fireConfetti({ particleCount: 60, spread: 55, colors: ["#2E7D32", "#D97706"] });
      }
      return next;
    });
    return outcome;
  }, []);

  const rejectTask = useCallback((taskId, reasonId = null) => {
    let outcome = { success: false };
    setState((prev) => {
      if (!prev) return prev;
      const { state: next, result } = economy.rejectTask(prev, taskId, reasonId);
      outcome = result;
      if (result.success) playSound("uncomplete");
      return result.success ? next : prev;
    });
    return outcome;
  }, []);

  const nudgeParents = useCallback(() => {
    let outcome = { success: false };
    setState((prev) => {
      if (!prev) return prev;
      const { state: next, result } = economy.addApprovalNudge(prev);
      outcome = result;
      if (result.success) playSound("complete");
      return result.success ? next : prev;
    });
    return outcome;
  }, []);

  // Auto-approve escrow older than 24h — on load and every 10 minutes
  useEffect(() => {
    if (!isLoaded || !state) return;
    const run = () =>
      setState((prev) => {
        if (!prev) return prev;
        const { state: next, result } = economy.autoApproveExpired(prev);
        return result.count > 0 ? next : prev;
      });
    run();
    const interval = setInterval(run, 10 * 60 * 1000);
    return () => clearInterval(interval);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [isLoaded]);

  const mineTreasure = useCallback(() => {
    let outcome = { success: false, message: "Hết Năng Lượng rồi dũng sĩ ơi! Hãy đi làm nhiệm vụ để hồi phục nhé! ⚡" };
    setState((prev) => {
      if (!prev) return prev;
      const { state: next, result } = economy.mineTreasure(prev);
      if (!result.success) return prev;

      playSound("mine");
      if (result.pointReward > 0 && (result.isCritical || result.lootType !== "common")) {
        setTimeout(() => playSound("coin"), 80);
      }
      if (result.lootType === "legendary" && !result.isMaterial) {
        setTimeout(() => {
          playSound("level-up");
          fireConfetti({ particleCount: 120, spread: 80, origin: { y: 0.5 }, colors: ["#FFE4E6", "#D97706", "#FBBF24"] });
        }, 100);
      } else if (result.lootType === "epic" && !result.isMaterial) {
        setTimeout(() => fireConfetti({ particleCount: 50, spread: 60, colors: ["#FBBF24", "#D97706"] }), 100);
      } else if (result.isMaterial && result.lootType === "legendary") {
        setTimeout(() => fireConfetti({ particleCount: 50, spread: 50, colors: ["#FFE4E6", "#D97706", "#FBBF24"] }), 100);
      }

      outcome = result;
      return next;
    });
    return outcome;
  }, []);

  // PIN check runs before the state update (can't await inside a setState updater):
  // cloud children verify via RPC (hash never reaches the client — see AuthContext.js);
  // local/offline children still compare against the client-side copy, since there's
  // no server to call for them.
  const claimReward = useCallback(
    async (id, pin) => {
      if (isCloudChild) {
        const check = await verifyParentPin(pin);
        if (!check.success) {
          return { success: false, message: "Mã PIN của bố mẹ không đúng! ❌" };
        }
      } else if (pin !== state?.parentPin) {
        return { success: false, message: "Mã PIN của bố mẹ không đúng! ❌" };
      }

      let outcome = { success: false, message: "Có lỗi xảy ra!" };
      setState((prev) => {
        if (!prev) return prev;

        const { state: next, result } = economy.claimReward(prev, id);
        if (!result.success) {
          const messages = {
            REWARD_NOT_FOUND: "Phần thưởng không tồn tại! ❌",
            MANDATORY_TASKS_INCOMPLETE:
              "Con chưa làm xong các nhiệm vụ BẮT BUỘC hằng ngày! Hãy hoàn thành bài vở và tập thể dục trước nhé! ⚠️",
            SCREEN_DAILY_LIMIT: `Đã vượt quá giới hạn giờ giải trí hôm nay! (Đã dùng: ${result.used}/${result.max} phút) ⚠️`,
            SCREEN_WEEKLY_LIMIT: `Đã hết lượt đổi giải trí trong tuần này! (Giới hạn: ${result.max} lần/tuần) ⚠️`,
            NOT_ENOUGH_COINS: `Con chưa đủ Hero Coins! Cần thêm ${result.shortage} 🪙 nữa nhé! ⚠️`,
            NOT_ENOUGH_POINTS: `Con chưa đủ Điểm Tích Lũy! Cần thêm ${result.shortage} ⭐ nữa nhé! ⚠️`,
            FREEZE_CAP: `Chỉ được giữ tối đa ${result.max} Thẻ Đóng Băng ❄️ thôi! Dùng bớt rồi mua thêm nhé!`,
          };
          outcome = { success: false, message: messages[result.error] || "Không thể đổi phần thưởng! ❌" };
          return prev;
        }

        playSound("reward");
        fireConfetti({ particleCount: 80, spread: 60, colors: ["#D97706", "#4CAF50", "#2E7D32"] });
        outcome = { success: true, message: `Thành công! Đã duyệt đổi: ${result.rewardTitle} 🎉` };
        return next;
      });
      return outcome;
    },
    [state, isCloudChild, verifyParentPin]
  );

  // ---------------- D2: Boss weekly chest (real loot, once per cycle) ----------------
  const openBossChest = useCallback(() => {
    let outcome = { success: false, message: "Rương chưa thể mở! ❌" };
    setState((prev) => {
      if (!prev) return prev;
      const { state: next, result } = bossSystem.openBossChest(prev);
      if (!result.success) {
        const messages = {
          BOSS_NOT_DEFEATED: "Boss chưa bị đánh bại! Hãy hoàn thành nhiệm vụ để gây sát thương nhé! ⚔️",
          CHEST_ALREADY_OPENED: "Rương đã được mở rồi! Chờ boss tuần sau nhé! 📦",
        };
        outcome = { success: false, message: messages[result.error] || "Có lỗi xảy ra! ❌" };
        return prev;
      }
      playSound("reward");
      fireConfetti({ particleCount: 200, spread: 100, origin: { y: 0.5 }, colors: ["#D97706", "#FBBF24", "#7C3AED"] });
      const eggText = result.loot.egg ? ` + 1 Trứng ${result.loot.egg === "dragon" ? "Rồng 🐉" : result.loot.egg === "wolf" ? "Sói 🐺" : "Thường 🥚"}` : "";
      outcome = { success: true, loot: result.loot, message: `Nhận được ${result.loot.points} ⭐${eggText}!` };
      return next;
    });
    return outcome;
  }, []);

  const hatchPet = useCallback((eggType, potionType) => {
    let outcome = { success: false, message: "Không đủ Trứng hoặc Thuốc ấp! ❌" };
    setState((prev) => {
      if (!prev) return prev;
      const { state: next, result } = petSystem.hatchPet(prev, eggType, potionType);
      if (!result.success) return prev;

      playSound("hatch");
      setTimeout(() => {
        playSound("level-up");
        fireConfetti({ particleCount: 100, spread: 70, colors: ["#2E7D32", "#4CAF50", "#D97706"] });
      }, 300);
      outcome = { success: true, pet: result.pet };
      return next;
    });
    return outcome;
  }, []);

  const feedPet = useCallback((petId, foodType) => {
    let outcome = { success: false, message: "Không đủ Thức ăn! ❌" };
    setState((prev) => {
      if (!prev) return prev;
      const { state: next, result } = petSystem.feedPet(prev, petId, foodType);
      if (!result.success) {
        const messages = {
          NOT_ENOUGH_FOOD: "Không đủ Thức ăn! ❌",
          PET_NOT_FOUND: "Không tìm thấy thú cưng! ❌",
          ALREADY_MOUNT: "Thú cưng đã đạt cấp tối đa và đang là Thú cưỡi! 💖",
        };
        outcome = { success: false, message: messages[result.error] || "Có lỗi xảy ra! ❌" };
        return prev;
      }

      playSound("complete");
      if (result.evolved) {
        setTimeout(() => {
          playSound("level-up");
          fireConfetti({ particleCount: 150, spread: 80, colors: ["#FFE4E6", "#D97706", "#FBBF24"] });
        }, 100);
        outcome = {
          success: true,
          evolved: true,
          message: `Thú cưng ${result.pet.name} đã tiến hóa thành THÚ CƯỠI khổng lồ oai phong! 🦖🌟`,
        };
      } else {
        const foodLabel = foodType === "meat" ? "Thịt Bò 🥩" : foodType === "candy" ? "Kẹo Ngọt 🍬" : "Lá Cây 🌿";
        outcome = {
          success: true,
          message: `Đã cho ${result.pet.name} ăn ${foodLabel}! Thân mật +${result.gain}% ${result.isFavorite ? "🔥 (Món khoái khẩu!)" : "🌸"}`,
        };
      }
      return next;
    });
    return outcome;
  }, []);

  const setActiveCompanion = useCallback((type, id) => {
    setState((prev) => (prev ? petSystem.setActiveCompanion(prev, type, id) : prev));
  }, []);

  // ---------------- §13 Mảnh B — Restitution (đền bù 2 bên) + Cọc cam kết ----------------
  const ageInfoFor = (prev) => ageGroupFor({ birthYear: prev.birthYear, uiMode: activeChild?.ui_mode || "kid" });

  const proposeRestitution = useCallback(
    (payload) => {
      let outcome = { success: false };
      setState((prev) => {
        if (!prev) return prev;
        const { state: next, result } = consequences.proposeRestitution(prev, payload, ageInfoFor(prev));
        outcome = result;
        return result.success ? next : prev;
      });
      return outcome;
    },
    [activeChild]
  );

  const agreeRestitution = useCallback((id) => {
    let outcome = { success: false };
    setState((prev) => {
      if (!prev) return prev;
      const { state: next, result } = consequences.agreeRestitution(prev, id);
      outcome = result;
      if (result.success) playSound("complete");
      return result.success ? next : prev;
    });
    return outcome;
  }, []);

  const dismissRestitution = useCallback((id) => {
    let outcome = { success: false };
    setState((prev) => {
      if (!prev) return prev;
      const { state: next, result } = consequences.dismissRestitution(prev, id);
      outcome = result;
      return result.success ? next : prev;
    });
    return outcome;
  }, []);

  const createPledge = useCallback(
    (payload) => {
      let outcome = { success: false };
      setState((prev) => {
        if (!prev) return prev;
        const uiMode = activeChild?.ui_mode || "kid";
        const { state: next, result } = consequences.createPledge(prev, payload, ageInfoFor(prev), uiMode);
        outcome = result;
        return result.success ? next : prev;
      });
      return outcome;
    },
    [activeChild]
  );

  const resolvePledge = useCallback((id, met) => {
    let outcome = { success: false };
    setState((prev) => {
      if (!prev) return prev;
      const { state: next, result } = consequences.resolvePledge(prev, id, met);
      outcome = result;
      if (result.success && met) playSound("complete");
      return result.success ? next : prev;
    });
    return outcome;
  }, []);

  // ---------------- D3: Co-op — gift food/coins to a sibling ----------------
  const sendGift = useCallback(
    async (toChildId, giftId) => {
      if (!state || !toChildId || toChildId === activeChildId) {
        return { success: false, message: "Không thể gửi quà lúc này! ❌" };
      }
      const { state: deducted, result } = deductGiftCost(state, giftId);
      if (!result.success) {
        const messages = {
          INVALID_GIFT: "Món quà không hợp lệ! ❌",
          NOT_ENOUGH_COINS: `Chưa đủ Hero Coins! Cần thêm ${result.shortage} 🪙 nữa nhé! ⚠️`,
          NOT_ENOUGH_POINTS: `Chưa đủ Điểm Tích Lũy! Cần thêm ${result.shortage} ⭐ nữa nhé! ⚠️`,
        };
        return { success: false, message: messages[result.error] || "Có lỗi xảy ra! ❌" };
      }

      const delivery = await deliverGiftToSibling({
        toChildId,
        giftId,
        fromName: activeChild?.name || state.charName || "anh chị em",
        supabase,
        cloudEnabled,
      });
      if (!delivery.success) {
        return { success: false, message: "Không gửi được quà, thử lại nhé! ❌" };
      }

      setState(deducted);
      playSound("reward");
      fireConfetti({ particleCount: 60, spread: 55, colors: ["#7C3AED", "#D97706"] });
      const toName = childProfiles.find((c) => c.id === toChildId)?.name || "anh chị em";
      return { success: true, message: `Đã gửi quà cho ${toName}! 🎁`, gift: result.gift };
    },
    [state, activeChildId, activeChild, childProfiles, supabase, cloudEnabled]
  );

  const markReceivedGiftsRead = useCallback(() => {
    setState((prev) => (prev ? markGiftsReadPure(prev) : prev));
  }, []);

  // ---------------- B3.5: Cosmetics (Góc Của Tớ) ----------------
  const buyCosmetic = useCallback((cosmeticId) => {
    let outcome = { success: false };
    setState((prev) => {
      if (!prev) return prev;
      const { state: next, result } = cosmeticsSystem.buyCosmetic(prev, cosmeticId);
      outcome = result;
      if (result.success) {
        playSound("reward");
        fireConfetti({ particleCount: 50, spread: 55, colors: ["#D97706", "#7C3AED"] });
      }
      return result.success ? next : prev;
    });
    return outcome;
  }, []);

  const equipCosmetic = useCallback((slot, cosmeticId) => {
    let outcome = { success: false };
    setState((prev) => {
      if (!prev) return prev;
      const { state: next, result } = cosmeticsSystem.equipCosmetic(prev, slot, cosmeticId);
      outcome = result;
      if (result.success) playSound("complete");
      return result.success ? next : prev;
    });
    return outcome;
  }, []);

  const toggleTimerState = useCallback(() => {
    setState((prev) => {
      if (!prev) return prev;
      if (prev.isTimerActive) {
        const remainingSeconds = Math.max(0, Math.ceil((prev.timerEndTime - Date.now()) / 1000));
        return { ...prev, screenTimeLeft: remainingSeconds, isTimerActive: false, timerEndTime: 0 };
      }
      if (prev.screenTimeLeft > 0) {
        return { ...prev, timerEndTime: Date.now() + prev.screenTimeLeft * 1000, isTimerActive: true };
      }
      return prev;
    });
  }, []);

  // Unique id even for same-millisecond batch inserts (onboarding wizard)
  const makeUniqueId = (prefix) =>
    `${prefix}_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;

  // P1-01 (C4): Versioned & Idempotent Parent Task Configuration Sync (await server ACK + CAS + conflict recovery)
  const commitParentTasksMutation = useCallback(
    async (computeFn, { pinOverride = null, initialState = null, onSuccess = null } = {}) => {
      const prev = stateRef.current;
      if (!prev) return { success: false, error: "NO_STATE" };
      const computed = computeFn(prev);
      if (!computed || computed.abort) {
        return computed?.result || { success: false };
      }

      const reqChildId = activeChildId;
      const reqGen = sessionGenRef.current;
      const pinToUse = pinOverride || parentSessionPinRef.current;
      const synced = await dispatchParentTasksSync({
        supabase,
        isCloudChild,
        childId: reqChildId,
        parentPin: pinToUse,
        prevState: prev,
        nextTasks: computed.nextTasks,
        extraState: computed.extraState || {},
        initialState,
        eventId: makeUniqueId("ptasks"),
      });

      if (activeChildIdRef.current !== reqChildId || sessionGenRef.current !== reqGen) {
        return { success: false, error: "STALE_CHILD_SESSION" };
      }

      if (synced.result?.success && synced.committedPatch) {
        if (isCloudChild) cloudRowExistsRef.current = true;
        setState((latest) =>
          mergeCommittedTasksPatch(latest, synced.committedPatch, {
            expectedChildId: reqChildId,
            currentChildId: activeChildIdRef.current,
            expectedGen: reqGen,
            currentGen: sessionGenRef.current,
          })
        );
        if (onSuccess) onSuccess(computed.result);
        return { ...(computed.result || {}), ...synced.result, success: true };
      }

      if (synced.syncedFromServer && synced.conflictPatch) {
        setState((latest) =>
          mergeCommittedTasksPatch(latest, synced.conflictPatch, {
            expectedChildId: reqChildId,
            currentChildId: activeChildIdRef.current,
            expectedGen: reqGen,
            currentGen: sessionGenRef.current,
          })
        );
      }
      if (synced.result?.error === "UNAUTHORIZED_PARENT_PIN") {
        parentSessionPinRef.current = "";
      }
      return synced.result || { success: false, error: "SYNC_FAILED" };
    },
    [isCloudChild, supabase, activeChildId]
  );

  const addCustomTask = useCallback(
    (
      title,
      expVal,
      category,
      isMandatory = false,
      pointsVal = 0,
      energyVal = 0,
      verifyType = "trust",
      durationMin = 0,
      coinReward = 0,
      routineOpts = {}
    ) =>
      commitParentTasksMutation((prev) => {
        const newTask = {
          id: makeUniqueId("custom"),
          title,
          exp: parseInt(expVal) || 15,
          points: parseInt(pointsVal) || parseInt(expVal) || 15,
          energy: parseInt(energyVal) || 15,
          category,
          completed: false,
          completedDate: "",
          statKey: CUSTOM_TASK_STAT_KEY_MAP[category] || "discipline",
          statVal: 2,
          custom: true,
          isMandatory,
          verifyType,
          durationMin: verifyType === "focus" ? toInt(durationMin, 1, 10) : undefined,
          coinReward: Math.max(0, parseInt(coinReward) || 0), // Pha E — xu tiêu vặt/task
          timeBlock: ["morning", "afternoon", "evening", "anytime"].includes(routineOpts?.timeBlock)
            ? routineOpts.timeBlock
            : "anytime",
          schedule: normalizeSchedule(routineOpts?.schedule),
          enabled: routineOpts?.enabled !== false,
        };
        return { nextTasks: [...(prev.tasks || []), newTask], result: { success: true, task: newTask } };
      }),
    [commitParentTasksMutation]
  );

  const deleteTask = useCallback(
    (id) =>
      commitParentTasksMutation((prev) => ({
        nextTasks: (prev.tasks || []).filter((t) => t.id !== id),
        result: { success: true },
      })),
    [commitParentTasksMutation]
  );

  /** #2 UX: phụ huynh sửa gợi ý — đổi nội dung/điểm/loại 1 nhiệm vụ đã có (immutable). */
  const updateTask = useCallback(
    (id, patch) =>
      commitParentTasksMutation((prev) => ({
        nextTasks: (prev.tasks || []).map((t) => (t.id === id ? applyTaskEdit(t, patch, CUSTOM_TASK_STAT_KEY_MAP) : t)),
        result: { success: true },
      })),
    [commitParentTasksMutation]
  );

  /** Pha E §4.5: áp gợi ý auto-chia quỹ — gán coinReward cho từng task (immutable). */
  const applyAllowanceSplit = useCallback(
    (splits) => {
      const byId = new Map((splits || []).map((s) => [s.id, Math.max(0, parseInt(s.coinReward) || 0)]));
      return commitParentTasksMutation((prev) => ({
        nextTasks: (prev.tasks || []).map((t) => (byId.has(t.id) ? { ...t, coinReward: byId.get(t.id) } : t)),
        result: { success: true },
      }));
    },
    [commitParentTasksMutation]
  );

  /** D4: create a smaller version of a task the child keeps missing (Fogg tiny-habit). */
  const splitTask = useCallback(
    (id) =>
      commitParentTasksMutation((prev) => {
        const target = (prev.tasks || []).find((t) => t.id === id);
        if (!target) return { abort: true, result: { success: false } };
        const spec = buildTinyTask(target);
        const tinyTask = {
          id: makeUniqueId("tiny"),
          ...spec,
          completed: false,
          completedDate: "",
          statKey: CUSTOM_TASK_STAT_KEY_MAP[spec.category] || "discipline",
          statVal: 1,
          custom: true,
        };
        const tasks = (prev.tasks || []).map((t) => (t.id === id ? { ...t, missStreak: 0 } : t));
        return { nextTasks: [...tasks, tinyTask], result: { success: true } };
      }),
    [commitParentTasksMutation]
  );

  /** D4: dismiss the at-risk nudge for a task without splitting it. */
  const dismissAtRisk = useCallback((id) => {
    setState((prev) => (prev ? { ...prev, tasks: prev.tasks.map((t) => (t.id === id ? { ...t, missStreak: 0 } : t)) } : prev));
    return { success: true };
  }, []);

  // ---------------- B1.2: gỡ vướng việc chưa xong (không phạt, không xấu hổ) ----------------
  /** Con dời việc: mode "tomorrow" = để mai; "later" = hôm nay giờ khác (kèm nhãn slot). */
  const deferTask = useCallback((id, mode = "tomorrow", slot = null) => {
    setState((prev) =>
      prev ? { ...prev, tasks: prev.tasks.map((t) => (t.id === id ? applyDefer(t, mode, slot) : t)) } : prev
    );
    return { success: true };
  }, []);

  /** Con nhờ người lớn hỗ trợ 1 việc. */
  const requestTaskHelp = useCallback((id) => {
    setState((prev) =>
      prev ? { ...prev, tasks: prev.tasks.map((t) => (t.id === id ? requestHelp(t) : t)) } : prev
    );
    return { success: true };
  }, []);

  /** Con bỏ 1 việc có lý do (lý do lạ → reducer no-op an toàn). */
  const dropTask = useCallback((id, reasonId) => {
    setState((prev) =>
      prev ? { ...prev, tasks: prev.tasks.map((t) => (t.id === id ? applyDrop(t, reasonId) : t)) } : prev
    );
    return { success: true };
  }, []);

  /** Con đổi ý — gỡ trạng thái "đang gỡ vướng" để làm luôn (giữ deferCount tích luỹ). */
  const clearTaskRescue = useCallback((id) => {
    setState((prev) =>
      prev ? { ...prev, tasks: prev.tasks.map((t) => (t.id === id ? clearRescue(t) : t)) } : prev
    );
    return { success: true };
  }, []);

  // ---------------- Kế hoạch ngày mai: một lần buổi tối, dùng ngoài màn hình ----------------
  const saveTomorrowPlan = useCallback((options = {}) => {
    let saved = null;
    setState((prev) => {
      if (!prev) return prev;
      saved = createTomorrowPlan(prev.tasks, options);
      return { ...prev, tomorrowPlan: saved };
    });
    return { success: Boolean(saved), plan: saved };
  }, []);

  const clearTomorrowPlan = useCallback(() => {
    setState((prev) => (prev ? { ...prev, tomorrowPlan: null } : prev));
    return { success: true };
  }, []);

  // ---------------- P1 PA3: Weekly 10 + 1 Thẻ Tích Ô + Routine Planner ----------------
  // P0-01 + P0-02: Server-Authoritative Action RPC `weekly10_dispatch` cho TẤT CẢ mutations (cloud)
  // Guard chống cross-child overwrite: kiểm tra childId + sessionGen và chỉ merge weekly10 bằng functional updater.
  const runWeekly10Action = useCallback(
    async (action, payload, eventPrefix, localMutateFn, onSuccessSound = null, onConfetti = null) => {
      const prev = stateRef.current;
      if (!prev) return { success: false, error: "NO_STATE" };
      const reqChildId = activeChildId;
      const reqGen = sessionGenRef.current;
      const eventId = makeUniqueId(eventPrefix);
      const committed = await dispatchWeekly10Action({
        supabase,
        isCloudChild,
        childId: reqChildId,
        action,
        payload,
        parentPin: parentSessionPinRef.current,
        prevState: prev,
        eventId,
        localMutateFn: (st, now) => localMutateFn(st, eventId, now),
      });
      if (activeChildIdRef.current !== reqChildId || sessionGenRef.current !== reqGen) {
        return { success: false, error: "STALE_CHILD_SESSION" };
      }
      if (committed.result?.success || committed.syncedFromServer) {
        const nextW10 = committed.state?.weekly10;
        if (nextW10) {
          setState((latest) =>
            mergeCommittedWeekly10State(latest, nextW10, {
              expectedChildId: reqChildId,
              currentChildId: activeChildIdRef.current,
              expectedGen: reqGen,
              currentGen: sessionGenRef.current,
            })
          );
        }
      }
      if (committed.result?.error === "UNAUTHORIZED_PARENT_PIN") {
        parentSessionPinRef.current = "";
      }
      if (committed.result?.success && !committed.result?.noop) {
        if (onSuccessSound) {
          const soundName = typeof onSuccessSound === "function" ? onSuccessSound(committed.result) : onSuccessSound;
          if (soundName) playSound(soundName);
        }
        if (onConfetti) onConfetti(committed.result);
      }
      return committed.result;
    },
    [supabase, isCloudChild, activeChildId]
  );

  const recordWeekly10Violation = useCallback(
    (ruleId) =>
      runWeekly10Action(
        "record_violation",
        { ruleId },
        "w10v",
        (prev, eventId, now) =>
          weekly10System.recordWeekly10Violation(prev, { ruleId, actor: "parent", eventId }, now),
        (r) => (r.kind === "deducted" ? "uncomplete" : "complete")
      ),
    [runWeekly10Action]
  );

  const undoWeekly10Event = useCallback(
    () =>
      runWeekly10Action(
        "undo_last_event",
        {},
        "w10u",
        (prev, _eventId, now) => weekly10System.undoLastWeekly10Event(prev, { actor: "parent" }, now),
        "complete"
      ),
    [runWeekly10Action]
  );

  const requestWeekly10Repair = useCallback(
    (slipId) =>
      runWeekly10Action(
        "request_repair",
        { slipId },
        "w10rq",
        (prev, _eventId, now) => weekly10System.requestWeekly10Repair(prev, { slipId }, now),
        "complete"
      ),
    [runWeekly10Action]
  );

  const approveWeekly10Repair = useCallback(
    () =>
      runWeekly10Action(
        "approve_repair",
        {},
        "w10r",
        (prev, eventId, now) => weekly10System.approveWeekly10Repair(prev, { actor: "parent", eventId }, now),
        "reward",
        () => fireConfetti({ particleCount: 50, spread: 50, colors: ["#2E7D32", "#2E7CD6"] })
      ),
    [runWeekly10Action]
  );

  const rejectWeekly10Repair = useCallback(
    () =>
      runWeekly10Action("reject_repair", {}, "w10rj", (prev, _eventId, now) =>
        weekly10System.rejectWeekly10Repair(prev, { actor: "parent" }, now)
      ),
    [runWeekly10Action]
  );

  const settleWeekly10 = useCallback(
    (opts = {}) =>
      runWeekly10Action(
        "settle_week",
        opts && typeof opts === "object" ? opts : {},
        "w10s",
        (prev, eventId, now) => weekly10System.settleWeekly10(prev, { ...(opts || {}), actor: "parent", eventId }, now),
        "reward",
        () => fireConfetti({ particleCount: 70, spread: 60, colors: ["#2E7D32", "#E8A13A"] })
      ),
    [runWeekly10Action]
  );

  const claimWeekly10StampCard = useCallback(
    () =>
      runWeekly10Action(
        "claim_stamp_card",
        {},
        "w10c",
        (prev, eventId, now) => weekly10System.claimWeekly10StampCard(prev, { actor: "parent", eventId }, now),
        "level-up",
        () => fireConfetti({ particleCount: 100, spread: 75, colors: ["#2E7CD6", "#E8A13A", "#2E7D32"] })
      ),
    [runWeekly10Action]
  );

  const startNewWeekly10Week = useCallback(
    () =>
      runWeekly10Action("ensure_week", {}, "w10nw", (prev, _eventId, now) =>
        weekly10System.startNewWeekly10Week(prev, { actor: "parent" }, now)
      ),
    [runWeekly10Action]
  );

  const updateWeekly10Config = useCallback(
    (patch, deferToNextWeek = false) =>
      runWeekly10Action("update_config", { ...patch, deferToNextWeek }, "w10cfg", (prev, _eventId, now) =>
        weekly10System.updateWeekly10Config(prev, { actor: "parent", patch, deferToNextWeek }, now)
      ),
    [runWeekly10Action]
  );

  const applyRoutinePreset = useCallback(
    (presetId) => {
      const built = buildPresetTasks(presetId, makeUniqueId("rp"));
      if (built.length === 0) return Promise.resolve({ success: false });
      return commitParentTasksMutation((prev) => {
        const journeyTasks = (prev.tasks || []).filter((t) => Boolean(t.journeyId));
        return {
          nextTasks: [...built, ...journeyTasks],
          result: { success: true, count: built.length },
        };
      });
    },
    [commitParentTasksMutation]
  );

  const importTimetableRoutine = useCallback(
    (text, mode = "split") => {
      const built = buildTimetableRoutineTasks(text, mode);
      if (!built.success) return Promise.resolve(built);
      return commitParentTasksMutation((prev) => {
        const kept = (prev.tasks || []).filter((t) => t.source !== "timetable_routine" && t.source !== "timetable");
        return {
          nextTasks: [...kept, ...built.tasks],
          extraState: { timetable: built.timetable },
          result: { success: true, count: built.tasks.length },
        };
      });
    },
    [commitParentTasksMutation]
  );

  const saveCoPlan = useCallback((patch) => {
    setState((prev) => {
      if (!prev) return prev;
      return {
        ...prev,
        coPlan: {
          weekGoal: String(patch?.weekGoal || "").trim().slice(0, 160),
          studyWindow: String(patch?.studyWindow || "").trim().slice(0, 40),
          playWindow: String(patch?.playWindow || "").trim().slice(0, 40),
          updatedAt: Date.now(),
        },
      };
    });
    return { success: true };
  }, []);

  // ---------------- GĐ0 A0.5: Scaffolding — phụ huynh mở lớp năng lực đang chờ ----------------
  const setParentConfig = useCallback(
    (valueOrFn) =>
      commitParentTasksMutation((prev) => {
        const nextConfig = typeof valueOrFn === "function" ? valueOrFn(prev.parentConfig) : valueOrFn;
        return {
          nextTasks: prev.tasks || [],
          extraState: { parentConfig: nextConfig },
          result: { success: true },
        };
      }),
    [commitParentTasksMutation]
  );

  const confirmScaffoldLevelUp = useCallback(
    () =>
      commitParentTasksMutation((prev) => {
        const pending = prev.parentConfig?.scaffoldPendingLevel;
        if (pending !== 2 && pending !== 3) return { abort: true, result: { success: false } };
        const nextConfig = confirmScaffoldPromotion(prev.parentConfig, dateKey(new Date()));
        return {
          nextTasks: prev.tasks || [],
          extraState: { parentConfig: nextConfig },
          result: { success: true, level: nextConfig.scaffoldLevel },
        };
      }),
    [commitParentTasksMutation]
  );

  // ---------------- B1.1: nhìn nhận cuối ngày (review emoji 1-tap, không ô text) ----------------
  const submitDailyReview = useCallback((mood) => {
    if (mood !== "good" && mood !== "ok" && mood !== "tough") return { success: false };
    let outcome = { success: false };
    setState((prev) => {
      if (!prev) return prev;
      outcome = { success: true, mood };
      return { ...prev, todayReview: { mood, at: Date.now() } };
    });
    return outcome;
  }, []);

  // ---------------- 📅 Thời khóa biểu (thời khóa biểu → tự sinh nhiệm vụ học) ----------------
  /** Đặt/sửa TKB + làm mới NGAY nhiệm vụ học của hôm nay (không đợi sang ngày). */
  const setTimetable = useCallback(
    (timetable) =>
      commitParentTasksMutation((prev) => {
        const others = (prev.tasks || []).filter((t) => t.source !== "timetable");
        return {
          nextTasks: [...others, ...generateTimetableTasks(timetable, new Date())],
          extraState: { timetable },
          result: { success: true },
        };
      }),
    [commitParentTasksMutation]
  );

  // ---------------- B-lite: Lộ Trình (hành trình thói quen 3 tuần) ----------------
  const startJourney = useCallback(
    (journeyId) =>
      commitParentTasksMutation(
        (prev) => {
          const { state: next, result } = journeySystem.startJourney(prev, journeyId);
          if (!result.success) return { abort: true, result };
          return {
            nextTasks: next.tasks,
            extraState: { journey: next.journey },
            result,
          };
        },
        {
          onSuccess: () => {
            playSound("reward");
            fireConfetti({ particleCount: 70, spread: 60, colors: ["#2E7D32", "#4CAF50", "#D97706"] });
          },
        }
      ),
    [commitParentTasksMutation]
  );

  const cancelJourney = useCallback(
    () =>
      commitParentTasksMutation((prev) => {
        const { state: next, result } = journeySystem.cancelJourney(prev);
        if (!result.success) return { abort: true, result };
        return {
          nextTasks: next.tasks,
          extraState: { journey: next.journey },
          result,
        };
      }),
    [commitParentTasksMutation]
  );

  const clearJourneyCelebration = useCallback(() => {
    setState((prev) => (prev ? { ...prev, lastJourneyCompleted: null } : prev));
  }, []);

  // ---------------- P0 + P1-01 (C5): Hoàn tất Setup Wizard nguyên tử — CHỈ dùng pinOverride, KHÔNG lưu PIN vào phiên ----------------
  const applyOnboardingSetup = useCallback(
    async (opts = {}) => {
      const { parentPin: setupPin, ...setupOpts } = opts || {};
      try {
        return await commitParentTasksMutation(
          (prev) => {
            const { state: next, result } = applyOnboardingSetupPure(prev, setupOpts);
            if (!result.success) return { abort: true, result };
            return {
              nextTasks: next.tasks,
              extraState: {
                journey: next.journey,
                rewards: next.rewards,
                parentConfig: next.parentConfig,
                allowance: next.allowance,
                onboardingCompleted: next.onboardingCompleted,
                birthYear: next.birthYear,
                pets: next.pets,
                activePet: next.activePet,
              },
              result,
            };
          },
          {
            pinOverride: setupPin || null,
            initialState: stateRef.current,
            onSuccess: () => {
              playSound("reward");
              fireConfetti({ particleCount: 70, spread: 60, colors: ["#2E7D32", "#4CAF50", "#D97706"] });
            },
          }
        );
      } finally {
        // P1-01: Tuyệt đối không giữ PIN onboarding trong bộ nhớ khi chuyển sang màn Con /dashboard
        parentSessionPinRef.current = "";
      }
    },
    [commitParentTasksMutation]
  );

  const addCustomReward = useCallback(
    (title, costVal, typeVal, minutes = 0, rarityVal = "rare", currencyVal = "points") => {
      setState((prev) => {
        if (!prev) return prev;
        const newReward = {
          id: makeUniqueId("reward"),
          title,
          cost: parseInt(costVal) || 50,
          currency: currencyVal,
          type: typeVal,
          value: typeVal === "game_time" ? parseInt(minutes) : "custom_perk",
          parentApproved: false,
          rarity: rarityVal,
          custom: true,
        };
        return { ...prev, rewards: [...prev.rewards, newReward] };
      });
      return { success: true };
    },
    []
  );

  const deleteReward = useCallback((id) => {
    setState((prev) => (prev ? { ...prev, rewards: prev.rewards.filter((r) => r.id !== id) } : prev));
    return { success: true };
  }, []);

  const updateReward = useCallback((id, patch) => {
    setState((prev) =>
      prev ? { ...prev, rewards: updateRewardById(prev.rewards, id, patch) } : prev
    );
    return { success: true };
  }, []);

  const resetDailyTasks = useCallback(() => {
    setState((prev) => (prev ? economy.resetDailyTasks(prev) : prev));
  }, []);

  const sendEncouragement = useCallback((text) => {
    setState((prev) =>
      prev
        ? { ...prev, encouragements: [{ id: "msg_" + Date.now(), text, read: false }, ...prev.encouragements] }
        : prev
    );
  }, []);

  // ---------------- V1.2: two-way pigeon — child writes back ----------------
  const sendChildMessage = useCallback((text) => {
    const trimmed = (text || "").trim();
    if (!trimmed) return { success: false };
    playSound("complete");
    setState((prev) =>
      prev
        ? {
            ...prev,
            childMessages: [
              { id: "cmsg_" + Date.now(), text: trimmed.slice(0, 200), read: false, timestamp: Date.now() },
              ...(prev.childMessages || []),
            ].slice(0, 30),
          }
        : prev
    );
    return { success: true };
  }, []);

  const readAllChildMessages = useCallback(() => {
    setState((prev) =>
      prev
        ? { ...prev, childMessages: (prev.childMessages || []).map((m) => ({ ...m, read: true })) }
        : prev
    );
  }, []);

  const clearLastGraduation = useCallback(() => {
    setState((prev) => (prev ? { ...prev, lastGraduation: null } : prev));
  }, []);

  const readAllMessages = useCallback(() => {
    setState((prev) =>
      prev ? { ...prev, encouragements: prev.encouragements.map((m) => ({ ...m, read: true })) } : prev
    );
  }, []);

  const resetEntireGame = useCallback(() => {
    setState((prev) => {
      const fresh = createInitialState({
        name: activeChild?.name || prev?.charName || "",
        charClass: activeChild?.char_class || prev?.charClass || "Warrior",
        uiMode: activeChild?.ui_mode,
      });
      return {
        ...fresh,
        lastResetDate: new Date().toLocaleDateString("vi-VN"),
        encouragements: [
          { id: "e1", text: `Chào mừng ${fresh.charName || "con"} bước vào Hành trình anh hùng! Con sẵn sàng chưa? 🌳`, read: false },
        ],
      };
    });
  }, [activeChild]);

  // ---------------- Context value (same API surface as V0) ----------------
  const s = state || createInitialState();

  const contextValue = useMemo(
    () => ({
        isLoaded: authLoaded && isLoaded,
        hasActiveChild: Boolean(activeChildId && state),
        charName: s.charName,
        setCharName: makeFieldSetter("charName"),
        // uiMode sống ở profile con (activeChild), KHÔNG trong state document —
        // phòng phụ huynh cần nó để gating insight teen (C2.1). Mặc định "kid".
        uiMode: activeChild?.ui_mode || "kid",
        // §13 — năm sinh sống trong state document (JSONB). ageInfo tính sẵn cho consumer
        // (gate hệ quả xu theo tuổi). Thiếu birthYear → fallback ui_mode, known:false.
        birthYear: s.birthYear ?? null,
        setBirthYear: makeFieldSetter("birthYear"),
        ageInfo: ageGroupFor({ birthYear: s.birthYear, uiMode: activeChild?.ui_mode || "kid" }),
        charClass: s.charClass,
        setCharClass: makeFieldSetter("charClass"),
        level: s.level,
        exp: s.exp,
        expToNextLevel: s.level * 100,
        streak: s.streak,
        setStreak: makeFieldSetter("streak"),
        streakFreezes: s.streakFreezes || 0,
        setStreakFreezes: makeFieldSetter("streakFreezes"),
        trustScore: s.trustScore ?? 50,
        setTrustScore: makeFieldSetter("trustScore"),
        pendingCount: s.tasks ? s.tasks.filter((t) => t.approval === "pending").length : 0,
        approvalNudges: s.approvalNudges || [],
        approveTask,
        approveAllPending,
        rejectTask,
        parentCompleteTask,
        nudgeParents,
        cosmetics: s.cosmetics || { owned: [], equipped: { hat: null, frame: null, petAccessory: null } },
        buyCosmetic,
        equipCosmetic,
        history: s.history || [],
        graduatedHabits: s.graduatedHabits || [],
        lastGraduation: s.lastGraduation || null,
        clearLastGraduation,
        childMessages: s.childMessages || [],
        sendChildMessage,
        readAllChildMessages,
        energy: s.energy,
        setEnergy: makeFieldSetter("energy"),
        stats: s.stats,
        setStats: makeFieldSetter("stats"),
        tasks: s.tasks,
        completeTask,
        rewards: s.rewards,
        claimReward,
        toggleTimerState,
        bossHp: s.bossHp,
        bossMaxHp: s.bossMaxHp || BOSS_MAX_HP,
        bossName: s.bossName,
        bossDefeated: s.bossDefeated,
        bossChestOpened: s.bossChestOpened || false,
        bossCycleCount: s.bossCycleCount || 0,
        openBossChest,
        screenTimeLeft: s.isTimerActive && displaySecondsLeft !== null ? displaySecondsLeft : s.screenTimeLeft,
        setScreenTimeLeft: makeFieldSetter("screenTimeLeft"),
        isTimerActive: s.isTimerActive,
        setIsTimerActive: makeFieldSetter("isTimerActive"),
        timerEndTime: s.timerEndTime,
        parentPin: s.parentPin,
        setParentPin: makeFieldSetter("parentPin"),
        encouragements: s.encouragements,
        sendEncouragement,
        readAllMessages,
        addCustomTask,
        deleteTask,
        updateTask,
        applyAllowanceSplit,
        splitTask,
        dismissAtRisk,
        deferTask,
        requestTaskHelp,
        dropTask,
        clearTaskRescue,
        tomorrowPlan: s.tomorrowPlan || null,
        saveTomorrowPlan,
        clearTomorrowPlan,
        weekly10: s.weekly10 || weekly10System.createDefaultWeekly10(),
        coPlan: s.coPlan || null,
        setParentSessionPin,
        recordWeekly10Violation,
        undoWeekly10Event,
        requestWeekly10Repair,
        approveWeekly10Repair,
        rejectWeekly10Repair,
        settleWeekly10,
        claimWeekly10StampCard,
        startNewWeekly10Week,
        updateWeekly10Config,
        applyRoutinePreset,
        importTimetableRoutine,
        saveCoPlan,
        timetable: s.timetable || null,
        setTimetable,
        journey: s.journey || null,
        journeysCompleted: s.journeysCompleted || [],
        lastJourneyCompleted: s.lastJourneyCompleted || null,
        startJourney,
        cancelJourney,
        clearJourneyCelebration,
        applyOnboardingSetup,
        addCustomReward,
        updateReward,
        deleteReward,
        resetDailyTasks,
        resetEntireGame,
        heroCoins: s.heroCoins,
        setHeroCoins: makeFieldSetter("heroCoins"),
        allowance: s.allowance || { periodKey: "", earnedCoins: 0 }, // Pha E — trần kiếm xu chu kỳ
        coinRescaleNotice: s.coinRescaleNotice || false,
        clearCoinRescaleNotice: () => makeFieldSetter("coinRescaleNotice")(false),
        points: s.points,
        setPoints: makeFieldSetter("points"),
        lastPointsGain: s.lastPointsGain,
        setLastPointsGain: makeFieldSetter("lastPointsGain"),
        miningHistory: s.miningHistory,
        setMiningHistory: makeFieldSetter("miningHistory"),
        mineTreasure,
        inventory: s.inventory,
        setInventory: makeFieldSetter("inventory"),
        pets: s.pets,
        setPets: makeFieldSetter("pets"),
        activePet: s.activePet,
        setActivePet: makeFieldSetter("activePet"),
        activeMount: s.activeMount,
        setActiveMount: makeFieldSetter("activeMount"),
        hatchPet,
        feedPet,
        setActiveCompanion,
        // §13 Mảnh B — hệ quả 9-13t (gate qua ageInfo ở action)
        repairFund: s.repairFund || 0,
        familyFund: s.familyFund || 0,
        restitutions: s.restitutions || [],
        pledges: s.pledges || [],
        proposeRestitution,
        agreeRestitution,
        dismissRestitution,
        createPledge,
        resolvePledge,
        receivedGifts: s.receivedGifts || [],
        sendGift,
        markReceivedGiftsRead,
        parentConfig: s.parentConfig,
        setParentConfig,
        // GĐ0 A0.5: Scaffolding level điều khiển cơ chế luồng (kid) + đề xuất mở lớp (parent)
        scaffoldLevel: getScaffoldLevel(s),
        scaffoldPendingLevel: s.parentConfig?.scaffoldPendingLevel ?? null,
        confirmScaffoldLevelUp,
        // B1.1: nhìn nhận cuối ngày (kid)
        todayReview: s.todayReview || null,
        submitDailyReview,
        screenMinutesUsedToday: s.screenMinutesUsedToday,
        setScreenMinutesUsedToday: makeFieldSetter("screenMinutesUsedToday"),
        screenRedeemsThisWeek: s.screenRedeemsThisWeek,
        setScreenRedeemsThisWeek: makeFieldSetter("screenRedeemsThisWeek"),
        treeGrowth: s.treeGrowth || 0,
    }),
    [
      authLoaded,
      isLoaded,
      activeChildId,
      activeChild,
      state,
      s,
      displaySecondsLeft,
      makeFieldSetter,
      approveTask,
      approveAllPending,
      rejectTask,
      parentCompleteTask,
      nudgeParents,
      buyCosmetic,
      equipCosmetic,
      clearLastGraduation,
      sendChildMessage,
      readAllChildMessages,
      completeTask,
      claimReward,
      toggleTimerState,
      openBossChest,
      sendEncouragement,
      readAllMessages,
      addCustomTask,
      deleteTask,
      updateTask,
      applyAllowanceSplit,
      splitTask,
      dismissAtRisk,
      deferTask,
      requestTaskHelp,
      dropTask,
      clearTaskRescue,
      saveTomorrowPlan,
      clearTomorrowPlan,
      setParentSessionPin,
      recordWeekly10Violation,
      undoWeekly10Event,
      requestWeekly10Repair,
      approveWeekly10Repair,
      rejectWeekly10Repair,
      settleWeekly10,
      claimWeekly10StampCard,
      startNewWeekly10Week,
      updateWeekly10Config,
      applyRoutinePreset,
      importTimetableRoutine,
      saveCoPlan,
      confirmScaffoldLevelUp,
      submitDailyReview,
      setTimetable,
      startJourney,
      cancelJourney,
      clearJourneyCelebration,
      applyOnboardingSetup,
      addCustomReward,
      updateReward,
      deleteReward,
      resetDailyTasks,
      resetEntireGame,
      mineTreasure,
      hatchPet,
      feedPet,
      setActiveCompanion,
      sendGift,
      markReceivedGiftsRead,
      setParentConfig,
    ]
  );

  return (
    <GameContext.Provider value={contextValue}>
      {children}
    </GameContext.Provider>
  );
}

export function useGame() {
  const context = useContext(GameContext);
  if (!context) {
    throw new Error("useGame must be used within a GameProvider");
  }
  return context;
}
