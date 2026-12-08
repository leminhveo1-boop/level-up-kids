"use client";

import React, { createContext, useContext, useState, useEffect, useCallback } from "react";
import { apiFetch, isCloudEnabled } from "@/lib/api/client";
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

  const [authLoaded, setAuthLoaded] = useState(false);
  const [user, setUser] = useState(null);
  const [profile, setProfile] = useState(null);
  const [childProfiles, setChildProfiles] = useState([]);
  const [activeChildId, setActiveChildId] = useState(null);

  const isPremium = Boolean(
    profile?.plan === "premium" &&
      (!profile.premium_until || new Date(profile.premium_until) > new Date())
  );
  const isPaid = !cloudEnabled || isPremium;
  const childLimit = !cloudEnabled ? PREMIUM_CHILD_LIMIT : isPremium ? PREMIUM_CHILD_LIMIT : FREE_CHILD_LIMIT;
  const isDemo = activeChildId === DEMO_CHILD_ID;

  const applyAccountPayload = useCallback((payload) => {
    const nextUser = payload?.user || null;
    const nextProfile = payload?.profile || null;
    const kids = Array.isArray(payload?.children) ? payload.children : [];

    setUser(nextUser);
    setProfile(nextProfile);
    setChildProfiles(kids);

    if (!nextUser) {
      setActiveChildId(null);
      return;
    }

    const savedActive = localStorage.getItem(ACTIVE_CHILD_KEY);
    setActiveChildId((prev) => {
      if (kids.some((k) => k.id === prev)) return prev;
      if (kids.some((k) => k.id === savedActive)) return savedActive;
      return kids[0]?.id || null;
    });
  }, []);

  // ---------- cloud account loader ----------
  const refreshAccount = useCallback(async () => {
    if (!cloudEnabled) return;
    const { ok, data } = await apiFetch("/api/auth/session");
    if (ok && data) {
      applyAccountPayload(data);
    }
  }, [cloudEnabled, applyAccountPayload]);

  // ---------- bootstrap ----------
  useEffect(() => {
    let cancelled = false;

    const bootstrapLocal = () => {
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
          /* corrupt legacy state */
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
        const { ok, data } = await apiFetch("/api/auth/session");
        if (cancelled) return;
        if (ok && data) applyAccountPayload(data);
      } catch {
        // Fallback thoát spinner an toàn
      } finally {
        if (!cancelled) setAuthLoaded(true);
      }
    };

    if (cloudEnabled) {
      bootstrapCloud();
    } else {
      bootstrapLocal();
    }

    return () => {
      cancelled = true;
    };
  }, [cloudEnabled, applyAccountPayload]);

  // ---------- auth actions ----------
  const signUp = useCallback(
    async (email, password, displayName) => {
      if (!cloudEnabled) return { success: false, error: "CLOUD_DISABLED" };
      const { ok, data, error } = await apiFetch("/api/auth/signup", {
        method: "POST",
        body: { email, password, displayName },
      });
      if (error || !ok || !data?.success) {
        return { success: false, error: data?.error || error || "SIGNUP_FAILED" };
      }
      applyAccountPayload(data);
      return { success: true, hasSession: Boolean(data.hasSession) };
    },
    [cloudEnabled, applyAccountPayload]
  );

  const signIn = useCallback(
    async (email, password) => {
      if (!cloudEnabled) return { success: false, error: "CLOUD_DISABLED" };
      const { ok, data, error } = await apiFetch("/api/auth/signin", {
        method: "POST",
        body: { email, password },
      });
      if (error || !ok || !data?.success) {
        return { success: false, error: data?.error || error || "INVALID_CREDENTIALS" };
      }
      applyAccountPayload(data);
      return { success: true };
    },
    [cloudEnabled, applyAccountPayload]
  );

  const signOut = useCallback(async () => {
    if (cloudEnabled) {
      await apiFetch("/api/auth/signout", { method: "POST" });
    }
    localStorage.removeItem(ACTIVE_CHILD_KEY);
    setUser(null);
    setProfile(null);
    setChildProfiles([]);
    setActiveChildId(null);
  }, [cloudEnabled]);

  const requestPasswordReset = useCallback(
    async (email) => {
      if (!cloudEnabled) return { success: false, error: "CLOUD_DISABLED" };
      const { ok, data, error } = await apiFetch("/api/auth/reset-password", {
        method: "POST",
        body: { action: "request", email },
      });
      if (error || !ok || !data?.success) {
        return { success: false, error: data?.error || error || "RESET_FAILED" };
      }
      return { success: true };
    },
    [cloudEnabled]
  );

  const confirmPasswordReset = useCallback(
    async (email, code, newPassword) => {
      if (!cloudEnabled) return { success: false, error: "CLOUD_DISABLED" };
      const { ok, data, error } = await apiFetch("/api/auth/reset-password", {
        method: "POST",
        body: { action: "confirm", email, code, newPassword },
      });
      if (error || !ok || !data?.success) {
        return { success: false, error: data?.error || error || "INVALID_OR_EXPIRED_CODE" };
      }
      applyAccountPayload(data);
      return { success: true };
    },
    [cloudEnabled, applyAccountPayload]
  );

  const selectChild = useCallback((childId) => {
    setActiveChildId(childId);
    if (childId && childId !== DEMO_CHILD_ID) localStorage.setItem(ACTIVE_CHILD_KEY, childId);
    else localStorage.removeItem(ACTIVE_CHILD_KEY);
  }, []);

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

      if (cloudEnabled && user) {
        const { ok, data, error } = await apiFetch("/api/children", {
          method: "POST",
          body: { name, char_class: charClass, ui_mode: uiMode },
        });
        if (error || !ok || !data?.ok) {
          const code =
            data?.error === "MAX_CHILDREN_REACHED" ? "CHILD_LIMIT_REACHED" : data?.error || error || "CREATE_CHILD_FAILED";
          return { success: false, error: code, limit: childLimit };
        }
        setChildProfiles((prev) => [...prev, data.child]);
        selectChild(data.child.id);
        return { success: true, child: data.child };
      }

      const child = { id: "local_" + Date.now(), name, char_class: charClass, ui_mode: uiMode };
      const next = [...childProfiles, child];
      setChildProfiles(next);
      localStorage.setItem(LOCAL_CHILDREN_KEY, JSON.stringify(next));
      selectChild(child.id);
      return { success: true, child };
    },
    [childProfiles, childLimit, cloudEnabled, user, selectChild]
  );

  const deleteChild = useCallback(
    async (childId, parentPin = "") => {
      if (cloudEnabled && user && !String(childId).startsWith("local_")) {
        if (!parentPin || typeof parentPin !== "string") {
          return { success: false, error: "UNAUTHORIZED_PARENT_PIN" };
        }
        const { ok, data, error } = await apiFetch(`/api/children/${encodeURIComponent(childId)}`, {
          method: "DELETE",
          body: { parentPin },
        });
        if (error || !ok || !data?.ok) {
          return { success: false, error: data?.error || error || "DELETE_FAILED" };
        }
      } else {
        const next = childProfiles.filter((c) => c.id !== childId);
        localStorage.setItem(LOCAL_CHILDREN_KEY, JSON.stringify(next));
      }
      localStorage.removeItem(`luk_state_${childId}`);
      setChildProfiles((prev) => prev.filter((c) => c.id !== childId));
      if (activeChildId === childId) selectChild(null);
      return { success: true };
    },
    [cloudEnabled, user, childProfiles, activeChildId, selectChild]
  );

  const setChildUiMode = useCallback(
    async (childId, uiMode) => {
      if (cloudEnabled && user && !String(childId).startsWith("local_")) {
        const { ok, data, error } = await apiFetch(`/api/children/${encodeURIComponent(childId)}`, {
          method: "PATCH",
          body: { ui_mode: uiMode },
        });
        if (error || !ok || !data?.ok) {
          return { success: false, error: data?.error || error || "UPDATE_FAILED" };
        }
      } else {
        const next = childProfiles.map((c) => (c.id === childId ? { ...c, ui_mode: uiMode } : c));
        localStorage.setItem(LOCAL_CHILDREN_KEY, JSON.stringify(next));
      }
      setChildProfiles((prev) => prev.map((c) => (c.id === childId ? { ...c, ui_mode: uiMode } : c)));
      return { success: true };
    },
    [cloudEnabled, user, childProfiles]
  );

  const redeemActivationCode = useCallback(
    async (code) => {
      if (!cloudEnabled || !user) return { success: false, error: "NOT_AUTHENTICATED" };
      const { data, error } = await apiFetch("/api/billing/redeem-code", {
        method: "POST",
        body: { code },
      });
      if (error || !data) return { success: false, error: error || "REDEEM_FAILED" };
      if (data.success) await refreshAccount();
      return data;
    },
    [cloudEnabled, user, refreshAccount]
  );

  const applyReferralCode = useCallback(
    async (code) => {
      if (!cloudEnabled || !user) return { success: false, error: "NOT_AUTHENTICATED" };
      const { data, error } = await apiFetch("/api/billing/referral", {
        method: "POST",
        body: { code },
      });
      if (error || !data) return { success: false, error: error || "REFERRAL_FAILED" };
      if (data.success) await refreshAccount();
      return data;
    },
    [cloudEnabled, user, refreshAccount]
  );

  const isCloudChild = cloudEnabled && Boolean(user) && !String(activeChildId || "").startsWith("local_");

  const verifyParentPin = useCallback(
    async (pin) => {
      if (!cloudEnabled || !user) return { success: false, error: "NOT_AUTHENTICATED" };
      const { data, error } = await apiFetch("/api/pin", {
        method: "POST",
        body: { action: "verify", pin },
      });
      if (error) return { success: false, error };
      return { success: Boolean(data?.success) };
    },
    [cloudEnabled, user]
  );

  const changeParentPin = useCallback(
    async (newPin, oldPin) => {
      if (!cloudEnabled || !user) return { success: false, error: "NOT_AUTHENTICATED" };
      const { data, error } = await apiFetch("/api/pin", {
        method: "POST",
        body: { action: "set", newPin, oldPin: oldPin || null },
      });
      if (error) return { success: false, error };
      return { success: Boolean(data?.success) };
    },
    [cloudEnabled, user]
  );

  const resetParentPin = useCallback(
    async (accountPassword, newPin) => {
      if (!cloudEnabled || !user) return { success: false, error: "NOT_AUTHENTICATED" };
      const { data, error } = await apiFetch("/api/pin", {
        method: "POST",
        body: { action: "reset", accountPassword, newPin },
      });
      if (error) return { success: false, error };
      return { success: Boolean(data?.success) };
    },
    [cloudEnabled, user]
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
        requestPasswordReset,
        confirmPasswordReset,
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
