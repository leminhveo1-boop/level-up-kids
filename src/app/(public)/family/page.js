"use client";

import React, { useState } from "react";
import { useRouter } from "next/navigation";
import { useAuth } from "@/context/AuthContext";
import { useLang } from "@/context/LanguageContext";
import { getExperienceBrand } from "@/lib/experience";

const CLASS_EMOJI = { Warrior: "🛡️", Mage: "🔮", Druid: "🌱" };

export default function FamilyPage() {
  const router = useRouter();
  const { t, locale, setLocale } = useLang();
  const {
    authLoaded,
    cloudEnabled,
    user,
    profile,
    isPremium,
    isPaid,
    childLimit,
    childProfiles,
    activeChildId,
    selectChild,
    deleteChild,
    signOut,
  } = useAuth();

  const [errorMessage, setErrorMessage] = useState("");
  const [deleteTarget, setDeleteTarget] = useState(null); // P1-02 (C5): PIN confirmation modal for cloud child deletion
  const [deletePin, setDeletePin] = useState("");
  const [deleteError, setDeleteError] = useState("");
  const [deleting, setDeleting] = useState(false);

  if (!authLoaded) {
    return (
      <div className="flex flex-col items-center justify-center flex-grow p-6 text-center">
        <div className="animate-spin rounded-full h-12 w-12 border-b-2 border-forest"></div>
        <p className="mt-4 text-forest font-medium">{t("common.loading")}</p>
      </div>
    );
  }

  const canAddChild = childProfiles.length < childLimit;

  const handlePlay = (childId) => {
    selectChild(childId);
    router.push("/dashboard");
  };

  const handleDelete = async (child) => {
    const isCloudProfile = cloudEnabled && user && !String(child.id).startsWith("local_");
    if (isCloudProfile) {
      setDeleteTarget(child);
      setDeletePin("");
      setDeleteError("");
      return;
    }
    if (!confirm(t("children.deleteConfirm"))) return;
    const res = await deleteChild(child.id);
    if (!res.success) {
      setErrorMessage(res.error || t("common.error"));
      setTimeout(() => setErrorMessage(""), 4000);
    }
  };

  const handleConfirmCloudDelete = async (e) => {
    e.preventDefault();
    if (!deleteTarget) return;
    if (deletePin.trim().length < 4) {
      setDeleteError("Bố mẹ nhập mã PIN (tối thiểu 4 số) để xác nhận xóa hồ sơ.");
      return;
    }
    setDeleting(true);
    setDeleteError("");
    const res = await deleteChild(deleteTarget.id, deletePin.trim());
    setDeleting(false);
    if (!res.success) {
      setDeleteError(
        res.error === "UNAUTHORIZED_PARENT_PIN"
          ? "Mã PIN bố mẹ chưa đúng (hoặc đang tạm khóa 5 phút do nhập sai nhiều lần)."
          : res.error || t("common.error")
      );
      return;
    }
    setDeletePin("");
    setDeleteTarget(null);
  };

  return (
    <div className="flex flex-col flex-grow p-6 space-y-5">
      {/* Header row */}
      <div className="flex items-center justify-between">
        <button
          onClick={() => router.push("/")}
          className="text-xs font-bold text-gray-500 hover:text-forest-dark uppercase tracking-wider"
        >
          ⬅️ {t("common.back")}
        </button>

        <div className="flex items-center gap-2">
          <button
            type="button"
            onClick={() => setLocale(locale === "vi" ? "en" : "vi")}
            className="text-[10px] font-black text-forest bg-white border border-sand px-2.5 py-1 rounded-full uppercase tracking-wider shadow-sm active:scale-95 transition-transform"
          >
            {locale === "vi" ? "🇬🇧 EN" : "🇻🇳 VI"}
          </button>

          {/* Plan badge */}
          <span
            className={`text-[11px] font-black px-2.5 py-1 rounded-full border uppercase tracking-wider ${
              isPremium
                ? "bg-amber-light text-amber-dark border-amber"
                : "bg-sand text-gray-500 border-sand-dark"
            }`}
          >
            {isPremium ? `👑 ${t("premium.badge")}` : t("premium.freeBadge")}
          </span>
        </div>
      </div>

      {/* Account info */}
      {cloudEnabled && user && (
        <div className="bg-white border-2 border-sand rounded-2xl p-3.5 flex items-center justify-between shadow-game-flat">
          <div className="min-w-0">
            <p className="text-xs font-black text-forest-dark truncate">{profile?.display_name || user.email}</p>
            <p className="text-[11px] text-gray-400 font-bold truncate">{user.email}</p>
            {isPremium && profile?.premium_until && (
              <p className="text-[11px] text-amber-dark font-bold">
                {t("premium.activeUntil")}: {new Date(profile.premium_until).toLocaleDateString(locale === "vi" ? "vi-VN" : "en-US")}
              </p>
            )}
          </div>
          <button
            onClick={async () => {
              await signOut();
              router.push("/auth");
            }}
            className="text-[11px] font-black text-terracotta border border-red-200 bg-rose-50 px-3 py-1.5 rounded-xl uppercase tracking-wider active:scale-95 transition-transform flex-shrink-0"
          >
            {t("auth.signOut")}
          </button>
        </div>
      )}

      {/* Admin entry — chỉ hiện với tài khoản quản trị (is_admin) */}
      {cloudEnabled && profile?.is_admin && (
        <button
          onClick={() => router.push("/admin")}
          className="w-full bg-forest text-sand-light font-black text-xs px-5 py-3 rounded-xl border-2 border-forest shadow-game-forest btn-game-transition active:shadow-game-pressed uppercase tracking-wider"
        >
          🛠️ Bảng vận hành
        </button>
      )}

      {/* Title */}
      <div className="text-center space-y-1">
        <h1 className="text-xl font-black text-forest uppercase tracking-tight">{t("children.title")}</h1>
      </div>

      {errorMessage && (
        <p className="text-[11px] font-bold text-terracotta text-center bg-rose-50 border border-red-100 rounded-xl p-2">
          ⚠️ {errorMessage}
        </p>
      )}

      {/* Children list */}
      <div className="space-y-3 flex-grow">
        {childProfiles.map((child) => (
          <div
            key={child.id}
            className={`bg-white border-2 rounded-2xl p-4 flex items-center gap-3 shadow-game-flat transition-all ${
              activeChildId === child.id ? "border-forest" : "border-sand"
            }`}
          >
            <div className="w-12 h-12 bg-sand-light border-2 border-sand rounded-xl flex items-center justify-center text-2xl">
              {CLASS_EMOJI[child.char_class] || "🛡️"}
            </div>
            <div className="flex-grow min-w-0">
              <h3 className="text-sm font-black text-forest-dark leading-tight break-words" title={child.name}>{child.name}</h3>
              <p className="text-[11px] text-gray-400 font-bold">
                {getExperienceBrand(child.ui_mode).name}
              </p>
            </div>
            <button
              onClick={() => handlePlay(child.id)}
              className="bg-forest text-sand-light font-black text-[10px] px-4 py-2.5 rounded-xl border-2 border-forest shadow-game-forest btn-game-transition active:shadow-game-pressed flex-shrink-0"
            >
              {t("children.play")}
            </button>
            <button
              onClick={() => handleDelete(child)}
              className="text-terracotta hover:text-red-700 text-sm p-1"
              title={t("children.delete")}
            >
              🗑️
            </button>
          </div>
        ))}

        {/* Add child (paid) / paywall + demo (unpaid) */}
        {canAddChild && isPaid ? (
          <button
            onClick={() => router.push("/register")}
            className="w-full bg-white border-2 border-dashed border-sand hover:border-forest rounded-2xl p-4 text-sm font-black text-gray-400 hover:text-forest transition-colors"
          >
            {t("children.add")}
          </button>
        ) : (
          <div className="bg-amber-light/50 border-2 border-amber/30 rounded-2xl p-4 text-center space-y-3">
            <p className="text-[11px] font-bold text-amber-dark">
              {isPaid ? t("children.limitFree") : t("children.paidOnly")}
            </p>
            <div className="flex flex-col gap-2">
              <button
                onClick={() => router.push("/premium")}
                className="bg-amber text-white font-black text-xs px-5 py-3 rounded-xl border-2 border-amber shadow-game-amber btn-game-transition active:shadow-game-pressed"
              >
                👑 {t("premium.title")}
              </button>
              {!isPaid && (
                <button
                  onClick={() => router.push("/demo")}
                  className="bg-white text-forest font-black text-xs px-5 py-3 rounded-xl border-2 border-forest shadow-game-forest btn-game-transition active:shadow-game-pressed"
                >
                  {t("children.tryDemo")}
                </button>
              )}
            </div>
          </div>
        )}
      </div>

      {/* Premium entry for cloud users */}
      {cloudEnabled && user && !isPremium && canAddChild && (
        <button
          onClick={() => router.push("/premium")}
          className="text-[11px] font-bold text-amber hover:underline uppercase tracking-wider text-center"
        >
          👑 {t("premium.title")}
        </button>
      )}

      {/* P1-02 (C5): PIN confirmation modal for deleting a cloud child profile */}
      {deleteTarget && (
        <div className="fixed inset-0 z-50 bg-black/45 flex items-center justify-center p-4">
          <form
            onSubmit={handleConfirmCloudDelete}
            className="w-full max-w-sm bg-white border border-sand rounded-2xl p-5 space-y-3.5 shadow-xl"
          >
            <h2 className="text-base font-bold text-forest-dark">
              Xóa hồ sơ &ldquo;{deleteTarget.name}&rdquo;?
            </h2>
            <p className="text-xs text-gray-500 leading-relaxed">
              {t("children.deleteConfirm")} Nhập mã PIN bố mẹ để xác nhận thao tác này.
            </p>
            <input
              type="password"
              inputMode="numeric"
              autoFocus
              value={deletePin}
              onChange={(e) => {
                setDeletePin(e.target.value);
                setDeleteError("");
              }}
              placeholder="Nhập mã PIN bố mẹ..."
              className="w-full min-h-tap bg-sand-light border border-sand rounded-xl px-3.5 text-sm text-forest-dark"
            />
            {deleteError && (
              <p className="text-xs font-semibold text-terracotta bg-rose-50 border border-red-100 rounded-xl px-3 py-2">
                {deleteError}
              </p>
            )}
            <div className="flex gap-2">
              <button
                type="button"
                disabled={deleting}
                onClick={() => {
                  setDeleteTarget(null);
                  setDeletePin("");
                  setDeleteError("");
                }}
                className="flex-1 min-h-tap bg-white border border-sand text-gray-600 text-xs font-bold rounded-xl"
              >
                Hủy
              </button>
              <button
                type="submit"
                disabled={deleting}
                className="flex-1 min-h-tap bg-terracotta text-white text-xs font-bold rounded-xl disabled:opacity-50"
              >
                {deleting ? "Đang xóa..." : "Xác nhận xóa"}
              </button>
            </div>
          </form>
        </div>
      )}
    </div>
  );
}
