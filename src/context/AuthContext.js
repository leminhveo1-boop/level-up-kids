"use client";

import React, { createContext, useContext, useState, useEffect, useCallback } from "react";
import { getSupabase, isCloudEnabled } from "@/lib/supabase/client";
import { DEMO_CHILD, DEMO_CHILD_ID } from "@/lib/game/demo";

const AuthContext = createContext(null);

const LOCAL_CHILDREN_KEY = "luk_children";
const ACTIVE_CHILD_KEY = "luk_active_child";
const LEGACY_STATE_KEY = "quocbao_game_state";

/** Paid-only model: free accounts get demo only (0 real children) */
export const FREE_CHILD_LIMIT = 0;
export const PREMIUM_CHILD_LIMIT = 6;

function readJson(key, fallback) {
  try {
    const raw = localStorage.getItem(key);
    return raw ? JSON.parse(raw) : fallback;
  } catch {
    return fallback;
  }
}

export function AuthProvider({ children }) {
  const cloudEnabled = isCloudEnabled();
  const supabase = getSupabase();

  const [authLoaded, setAuthLoaded] = useState(false);
  const [user, setUser] = useState(null);
  const [profile, setProfile] = useState(null); // { plan, premium_until, payment_code, locale, display_name }
  const [childProfiles, setChildProfiles] = useState([]); // [{ id, name, char_class }]
  const [activeChildId, setActiveChildId] = useState(null);

  const isPremium = Boolean(
    profile?.plan === "premium" &&
      (!profile.premium_until || new Date(profile.premium_until) > new Date())
  );
  // Paid gate only applies in cloud mode; local mode (no env) stays open for self-host/dev
  const isPaid = !cloudEnabled || isPremium;
  const childLimit = !cloudEnabled ? PREMIUM_CHILD_LIMIT : isPremium ? PREMIUM_CHILD_LIMIT : FREE_CHILD_LIMIT;
  const isDemo = activeChildId === DEMO_CHILD_ID;

  // ---------- bootstrap ----------
  useEffect(() => {
    let cancelled = false;

    const bootstrapLocal = () => {
      // Local-only mode: children list in localStorage; migrate legacy single-child save
      let kids = readJson(LOCAL_CHILDREN_KEY, []);
      const legacyRaw = localStorage.getItem(LEGACY_STATE_KEY);
      if (kids.length === 0 && legacyRaw) {
        try {
          const legacy = JSON.parse(legacyRaw);
          const legacyChild = {
            id: "local_legacy",
            name: legacy.charName || "Anh Hùng Nhí",
            char_class: legacy.charClass || "Warrior",
          };
          kids = [legacyChild];
          localStorage.setItem(LOCAL_CHILDREN_KEY, JSON.stringify(kids));
          localStorage.setItem(`luk_state_${legacyChild.id}`, legacyRaw);
        } catch {
          /* corrupt legacy state — start fresh */
        }
      }
      if (cancelled) return;
      setChildProfiles(kids);
      const savedActive = localStorage.getItem(ACTIVE_CHILD_KEY);
      setActiveChildId(kids.some((k) => k.id === savedActive) ? savedActive : kids[0]?.id || null);
      setAuthLoaded(true);
    };

    const bootstrapCloud = async () => {
      try {
        const { data: sessionData } = await supabase.auth.getSession();
        const sessionUser = sessionData?.session?.user || null;
        if (cancelled) return;
        setUser(sessionUser);
        if (sessionUser) {
          await refreshAccount(sessionUser.id);
        }
      } catch {
        // getSession / nạp hồ sơ lỗi → vẫn cho app thoát loading (hiện màn
        // chưa-đăng-nhập hoặc lỗi) thay vì treo spinner vô hạn.
      } finally {
        if (!cancelled) setAuthLoaded(true);
      }
    };

    if (cloudEnabled && supabase) {
      bootstrapCloud();
      const { data: sub } = supabase.auth.onAuthStateChange((_event, session) => {
        const nextUser = session?.user || null;
        setUser(nextUser);
        if (nextUser) refreshAccount(nextUser.id);
        else {
          setProfile(null);
          setChildProfiles([]);
          setActiveChildId(null);
        }
      });
      return () => {
        cancelled = true;
        sub?.subscription?.unsubscribe();
      };
    }

    bootstrapLocal();
    return () => {
      cancelled = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // ---------- cloud account loaders ----------
  const refreshAccount = useCallback(
    async (uid) => {
      if (!supabase) return;
      const userId = uid || user?.id;
      if (!userId) return;

      // KHÔNG select("*"): profiles giấu parent_pin_hash/pin_* bằng column-level grant,
      // nên "*" chạm cột chưa cấp → 42501 → profile null. Chọn đúng các cột an toàn.
      const PROFILE_COLS =
        "id, email, display_name, plan, premium_until, premium_since, payment_code, locale, referral_code, referred_by, created_at, is_admin";
      const [{ data: prof }, { data: kids }] = await Promise.all([
        supabase.from("profiles").select(PROFILE_COLS).eq("id", userId).single(),
        supabase.from("children").select("id, name, char_class, ui_mode").eq("parent_id", userId).order("created_at"),
      ]);

      setProfile(prof || null);
      setChildProfiles(kids || []);
      const savedActive = localStorage.getItem(ACTIVE_CHILD_KEY);
      setActiveChildId((prev) => {
        const list = kids || [];
        if (list.some((k) => k.id === prev)) return prev;
        if (list.some((k) => k.id === savedActive)) return savedActive;
        return list[0]?.id || null;
      });
    },
    [supabase, user]
  );

  // ---------- actions ----------
  const signUp = useCallback(
    async (email, password, displayName) => {
      if (!supabase) return { success: false, error: "CLOUD_DISABLED" };
      const { data, error } = await supabase.auth.signUp({
        email,
        password,
        options: { data: { display_name: displayName } },
      });
      if (error) return { success: false, error: error.message };
      // hasSession=true when email confirmation is disabled (instant sign-in)
      return { success: true, hasSession: Boolean(data?.session) };
    },
    [supabase]
  );

  const signIn = useCallback(
    async (email, password) => {
      if (!supabase) return { success: false, error: "CLOUD_DISABLED" };
      const { error } = await supabase.auth.signInWithPassword({ email, password });
      if (error) return { success: false, error: error.message };
      return { success: true };
    },
    [supabase]
  );

  const signOut = useCallback(async () => {
    if (supabase) await supabase.auth.signOut();
    localStorage.removeItem(ACTIVE_CHILD_KEY);
  }, [supabase]);

  const selectChild = useCallback((childId) => {
    setActiveChildId(childId);
    // demo selection is session-only, never persisted
    if (childId && childId !== DEMO_CHILD_ID) localStorage.setItem(ACTIVE_CHILD_KEY, childId);
    else localStorage.removeItem(ACTIVE_CHILD_KEY);
  }, []);

  /** Enter showcase demo mode (view freely, nothing persisted). */
  const enterDemo = useCallback(() => {
    setActiveChildId(DEMO_CHILD_ID);
    localStorage.removeItem(ACTIVE_CHILD_KEY);
  }, []);

  const exitDemo = useCallback(() => {
    setActiveChildId(null);
  }, []);

  const createChild = useCallback(
    async (name, charClass, uiMode = "kid") => {
      if (childProfiles.length >= childLimit) {
        return { success: false, error: "CHILD_LIMIT_REACHED", limit: childLimit };
      }

      if (cloudEnabled && supabase && user) {
        const { data, error } = await supabase
          .from("children")
          .insert({ parent_id: user.id, name, char_class: charClass, ui_mode: uiMode })
          .select("id, name, char_class, ui_mode")
          .single();
        if (error) {
          const msg = error.message || "";
          const code = msg.includes("PREMIUM_REQUIRED")
            ? "PREMIUM_REQUIRED"
            : msg.includes("FREE_PLAN_CHILD_LIMIT") || msg.includes("MAX_CHILDREN_REACHED")
            ? "CHILD_LIMIT_REACHED"
            : msg;
          return { success: false, error: code, limit: childLimit };
        }
        setChildProfiles((prev) => [...prev, data]);
        selectChild(data.id);
        return { success: true, child: data };
      }

      // local mode
      const child = { id: "local_" + Date.now(), name, char_class: charClass, ui_mode: uiMode };
      const next = [...childProfiles, child];
      setChildProfiles(next);
      localStorage.setItem(LOCAL_CHILDREN_KEY, JSON.stringify(next));
      selectChild(child.id);
      return { success: true, child };
    },
    [childProfiles, childLimit, cloudEnabled, supabase, user, selectChild]
  );

  const deleteChild = useCallback(
    async (childId, parentPin = "") => {
      if (cloudEnabled && supabase && user && !String(childId).startsWith("local_")) {
        if (!parentPin || typeof parentPin !== "string") {
          return { success: false, error: "UNAUTHORIZED_PARENT_PIN" };
        }
        const { data, error } = await supabase.rpc("delete_child_with_pin", {
          p_child_id: childId,
          p_parent_pin: parentPin,
        });
        if (error) return { success: false, error: error.message };
        if (!data?.ok) return { success: false, error: data?.error || "DELETE_FAILED" };
      } else {
        const next = childProfiles.filter((c) => c.id !== childId);
        localStorage.setItem(LOCAL_CHILDREN_KEY, JSON.stringify(next));
      }
      localStorage.removeItem(`luk_state_${childId}`);
      setChildProfiles((prev) => prev.filter((c) => c.id !== childId));
      if (activeChildId === childId) selectChild(null);
      return { success: true };
    },
    [cloudEnabled, supabase, user, childProfiles, activeChildId, selectChild]
  );

  /** Switch a child's UI mode (kid 6-11 / teen 12+) — parents can adjust anytime. */
  const setChildUiMode = useCallback(
    async (childId, uiMode) => {
      if (cloudEnabled && supabase && user && !String(childId).startsWith("local_")) {
        const { error } = await supabase.from("children").update({ ui_mode: uiMode }).eq("id", childId);
        if (error) return { success: false, error: error.message };
      } else {
        const next = childProfiles.map((c) => (c.id === childId ? { ...c, ui_mode: uiMode } : c));
        localStorage.setItem(LOCAL_CHILDREN_KEY, JSON.stringify(next));
      }
      setChildProfiles((prev) => prev.map((c) => (c.id === childId ? { ...c, ui_mode: uiMode } : c)));
      return { success: true };
    },
    [cloudEnabled, supabase, user, childProfiles]
  );

  const redeemActivationCode = useCallback(
    async (code) => {
      if (!supabase || !user) return { success: false, error: "NOT_AUTHENTICATED" };
      const { data, error } = await supabase.rpc("redeem_activation_code", { p_code: code });
      if (error) return { success: false, error: error.message };
      if (data?.success) await refreshAccount();
      return data;
    },
    [supabase, user, refreshAccount]
  );

  /** Referee applies a friend's referral code — both families get +6 months at first activation. */
  const applyReferralCode = useCallback(
    async (code) => {
      if (!supabase || !user) return { success: false, error: "NOT_AUTHENTICATED" };
      const { data, error } = await supabase.rpc("apply_referral_code", { p_code: code });
      if (error) return { success: false, error: error.message };
      if (data?.success) await refreshAccount();
      return data;
    },
    [supabase, user, refreshAccount]
  );

  // True when the parent PIN for this child lives server-side (profiles.parent_pin_hash)
  // instead of the client-visible game_states JSON — see verifyParentPin/changeParentPin.
  // Matches the same guard used for cloud saves (GameState.js) so PIN handling and
  // state sync always agree on which children are "real" cloud children.
  const isCloudChild = cloudEnabled && Boolean(user) && !String(activeChildId || "").startsWith("local_");

  /** Check the parent PIN via server-side RPC — the hash never reaches the client. */
  const verifyParentPin = useCallback(
    async (pin) => {
      if (!supabase || !user) return { success: false, error: "NOT_AUTHENTICATED" };
      const { data, error } = await supabase.rpc("verify_parent_pin", { p_pin: pin });
      if (error) return { success: false, error: error.message };
      return { success: Boolean(data) };
    },
    [supabase, user]
  );

  /** Change the parent PIN. oldPin is required unless none was ever set (first-time onboarding). */
  const changeParentPin = useCallback(
    async (newPin, oldPin) => {
      if (!supabase || !user) return { success: false, error: "NOT_AUTHENTICATED" };
      const { data, error } = await supabase.rpc("set_parent_pin", {
        p_new_pin: newPin,
        p_old_pin: oldPin || null,
      });
      if (error) return { success: false, error: error.message };
      return { success: Boolean(data) };
    },
    [supabase, user]
  );

  /**
   * Reset a forgotten parent PIN by re-proving the ACCOUNT password. The RPC
   * verifies the password server-side (child shares the session but not the
   * password), so no old PIN is needed — see 20260716000003_reset_parent_pin.
   */
  const resetParentPin = useCallback(
    async (accountPassword, newPin) => {
      if (!supabase || !user) return { success: false, error: "NOT_AUTHENTICATED" };
      const { data, error } = await supabase.rpc("reset_parent_pin", {
        p_account_password: accountPassword,
        p_new_pin: newPin,
      });
      if (error) return { success: false, error: error.message };
      return { success: Boolean(data) };
    },
    [supabase, user]
  );

  const activeChild = isDemo
    ? DEMO_CHILD
    : childProfiles.find((c) => c.id === activeChildId) || null;

  return (
    <AuthContext.Provider
      value={{
        authLoaded,
        cloudEnabled,
        user,
        profile,
        isPremium,
        isPaid,
        isDemo,
        childLimit,
        childProfiles,
        activeChild,
        activeChildId,
        isCloudChild,
        signUp,
        signIn,
        signOut,
        selectChild,
        enterDemo,
        exitDemo,
        createChild,
        deleteChild,
        setChildUiMode,
        uiMode: activeChild?.ui_mode || "kid",
        redeemActivationCode,
        applyReferralCode,
        refreshAccount,
        verifyParentPin,
        changeParentPin,
        resetParentPin,
      }}
    >
      {children}
    </AuthContext.Provider>
  );
}

export function useAuth() {
  const ctx = useContext(AuthContext);
  if (!ctx) throw new Error("useAuth must be used within an AuthProvider");
  return ctx;
}
