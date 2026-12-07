"use client";

import React from "react";
import { useGame } from "@/context/GameState";
import { calculateWeekly10Payout } from "@/lib/game/weekly10";
import { Check, Gift, RefreshCw, ShieldCheck, Undo2 } from "lucide-react";

function formatVnd(n) {
  return `${Number(n || 0).toLocaleString("vi-VN")}đ`;
}

function payoutLabel(w) {
  const p = calculateWeekly10Payout(w);
  if (p.mode === "money") return formatVnd(p.amount);
  if (p.mode === "minutes") return `${p.amount} phút`;
  return `+${p.amount} ô thẻ quà`;
}

function maxRewardSummary(w) {
  if (w.rewardMode === "money") return `Tối đa ${formatVnd(w.moneyMaxVnd)}/tuần`;
  if (w.rewardMode === "minutes") return `Tối đa ${w.minutesMax} phút/tuần`;
  return `${w.stampCard.icon} ${w.stampCard.title} (${w.stampCard.filled}/${w.stampCard.target} ô)`;
}

/**
 * Phòng Bố Mẹ — Hành pháp 1 chạm Weekly 10 (PA3).
 * Chuẩn SaaS monochrome (AGENTS.md): card trắng, hairline border, max weight 700,
 * xanh forest CHỈ cho primary CTA, không chữ IN HOA.
 */
export default function Weekly10EnforcementCard({ showFlash }) {
  const {
    charName,
    weekly10,
    recordWeekly10Violation,
    undoWeekly10Event,
    approveWeekly10Repair,
    rejectWeekly10Repair,
    settleWeekly10,
    claimWeekly10StampCard,
    startNewWeekly10Week,
  } = useGame();

  if (!weekly10) return null;

  const activeRules = (weekly10.rules || []).filter((r) => r.enabled);
  const currentVal = payoutLabel(weekly10);

  const reportRpcError = (r) => {
    if (!r || r.success) return false;
    if (r.error === "CONFLICT_STALE_REVISION") {
      showFlash("Dữ liệu vừa cập nhật từ thiết bị khác — đã tải bản mới nhất, bố mẹ kiểm tra lại nhé.");
      return true;
    }
    if (r.error === "UNAUTHORIZED_PARENT_PIN") {
      showFlash("Phiên mã PIN chưa hợp lệ — bố mẹ vào lại Phòng Bố Mẹ để xác thực PIN nhé.");
      return true;
    }
    if (r.error === "WEEK_ALREADY_SETTLED") {
      showFlash("Tuần này đã chốt sổ rồi.");
      return true;
    }
    if (r.error === "SETTLE_BEFORE_SUNDAY_BLOCKED") {
      showFlash("Chỉ chốt sổ vào Chủ Nhật (hoặc chốt bù tuần trước) để giữ đúng nhịp tuần nhé.");
      return true;
    }
    if (r.error === "WEEK_NOT_ENDED_YET") {
      showFlash("Chưa sang Thứ 2 tuần mới — hệ thống sẽ tự mở 10/10 khi tuần mới bắt đầu.");
      return true;
    }
    if (r.error === "DAILY_RECOVERY_LIMIT") {
      showFlash("Hôm nay đã phục hồi đủ 1 phần rồi (giới hạn 1 phần/ngày).");
      return true;
    }
    if (r.error === "DUPLICATE_VIOLATION_COOLDOWN") {
      showFlash("Vừa ghi nhận quy ước này trong vòng 10 giây — hệ thống tự chặn trừ trùng (R05).");
      return true;
    }
    return false;
  };

  const handleViolation = async (rule) => {
    const r = await recordWeekly10Violation(rule.id);
    if (reportRpcError(r) || !r?.success) return;
    if (r.kind === "familiarized") {
      showFlash(`Đã nhắc lần đầu quy ước mới "${rule.title}" (0 trừ). Từ sau vi phạm sẽ trừ -1 phần.`);
    } else if (r.kind === "at_zero") {
      showFlash("Quà tuần đã ở 0/10 (không trừ âm). Bố mẹ trao đổi trực tiếp cùng con nhé.");
    } else {
      showFlash(`Đã trừ -1 phần (${rule.title}). Quà tuần còn ${r.shares}/10.`);
    }
  };

  const handleUndo = async () => {
    const r = await undoWeekly10Event();
    if (!reportRpcError(r) && r?.success) showFlash("Đã hoàn tác thao tác nhầm vừa rồi.");
  };

  const handleApproveRepair = async () => {
    const r = await approveWeekly10Repair();
    if (!reportRpcError(r) && r?.success) showFlash(`Đã xác nhận sửa sai! Quà tuần hồi lên ${r.shares}/10.`);
  };

  const handleRejectRepair = async () => {
    const r = await rejectWeekly10Repair();
    if (!reportRpcError(r) && r?.success) showFlash(`Đã nhắc ${charName} hoàn thiện thêm rồi báo lại.`);
  };

  const handleSettlePrevious = async (prev) => {
    if (!prev) return;
    const r = await settleWeekly10({ target: "previous", weekKey: prev.weekKey });
    if (reportRpcError(r) || !r?.success) return;
    if (r.cardWaitingClaim) {
      showFlash(`Đã chốt bù tuần ${prev.weekKey} — Thẻ Tích Ô đang đầy chờ trao quà.`);
    } else if (r.payout?.mode === "stamp_card") {
      showFlash(`Đã chốt bù tuần ${prev.weekKey}: cộng +${r.payout.amount} ô lên Thẻ Quà của ${charName}!`);
    } else {
      showFlash(`Đã chốt bù tuần ${prev.weekKey} cho ${charName}: ${payoutLabel(prev)}.`);
    }
  };

  const handleSettle = async () => {
    const r = await settleWeekly10();
    if (reportRpcError(r) || !r?.success) return;
    if (r.cardWaitingClaim) {
      showFlash("Đã chốt tuần — Thẻ Tích Ô đang đầy chờ bố mẹ xác nhận trao quà.");
    } else if (r.payout?.mode === "stamp_card") {
      showFlash(`Đã chốt tuần: cộng +${r.payout.amount} ô lên Thẻ Quà của ${charName}!`);
    } else {
      showFlash(`Đã chốt tuần cho ${charName}: ${currentVal}.`);
    }
  };

  const handleClaimCard = async () => {
    const r = await claimWeekly10StampCard();
    if (!reportRpcError(r) && r?.success) showFlash(`Đã xác nhận trao quà "${r.claimedTitle}" và mở thẻ tích ô mới!`);
  };

  const handleNewWeek = async () => {
    const r = await startNewWeekly10Week();
    if (!reportRpcError(r) && r?.success) showFlash(`Đã mở tuần mới 10/10 phần quà cho ${charName}.`);
  };

  const unsettledList =
    Array.isArray(weekly10.unsettledWeeks) && weekly10.unsettledWeeks.length > 0
      ? weekly10.unsettledWeeks
      : weekly10.unsettledPreviousWeek
      ? [weekly10.unsettledPreviousWeek]
      : [];

  return (
    <div className="space-y-3">
      {/* P1-01 / P1-02: Bảo toàn quyền chốt TẤT CẢ các tuần trước đã tham gia chưa chốt */}
      {unsettledList.map((prev) => (
        <div key={prev.weekKey} className="bg-white border border-forest/30 rounded-xl p-4 space-y-2.5 shadow-game-flat">
          <div className="flex items-center justify-between gap-2">
            <h3 className="text-scale-sm font-bold text-forest-dark">
              Tuần {prev.weekKey} chưa chốt sổ
            </h3>
            <span className="text-scale-xs font-bold text-forest">
              {prev.shares}/10
            </span>
          </div>
          <p className="text-scale-2xs text-gray-500">
            Quyền lợi tuần {prev.weekKey} của {charName} vẫn được giữ nguyên: <span className="font-bold text-forest-dark">{payoutLabel(prev)}</span>.
          </p>
          <button
            type="button"
            onClick={() => handleSettlePrevious(prev)}
            className="w-full min-h-tap bg-forest text-white text-scale-xs font-bold rounded-xl px-4 flex items-center justify-center gap-1.5 active:scale-[0.99] transition-transform"
          >
            <Check size={16} /> Chốt bù tuần {prev.weekKey} ({prev.shares}/10)
          </button>
        </div>
      ))}

      {/* Thẻ quà đầy ô chờ bố mẹ trao */}
      {weekly10.stampCard?.readyToClaim && (
        <div className="bg-white border border-forest/30 rounded-xl p-4 space-y-2.5 shadow-game-flat">
          <div className="flex items-center gap-2">
            <Gift size={16} className="text-forest flex-shrink-0" />
            <h3 className="text-scale-sm font-bold text-forest-dark">
              {charName} đã tô đủ {weekly10.stampCard.target}/{weekly10.stampCard.target} ô quà
            </h3>
          </div>
          <p className="text-scale-2xs text-gray-500">
            Quà đã đạt: <span className="font-bold text-forest-dark">{weekly10.stampCard.icon} {weekly10.stampCard.title}</span>. Xác nhận đã trao để mở thẻ mới ở 0 ô.
          </p>
          <button
            type="button"
            onClick={handleClaimCard}
            className="w-full min-h-tap bg-forest text-white text-scale-xs font-bold rounded-xl px-4 flex items-center justify-center gap-1.5 active:scale-[0.99] transition-transform"
          >
            <Check size={16} /> Xác nhận đã trao quà & mở thẻ mới
          </button>
        </div>
      )}

      {/* Con báo đã sửa sai chờ xác nhận 1 chạm (R07) */}
      {weekly10.pendingRepair && (
        <div className="bg-white border border-forest/30 rounded-xl p-4 space-y-2.5 shadow-game-flat">
          <div className="flex items-center gap-2">
            <RefreshCw size={16} className="text-forest flex-shrink-0" />
            <h3 className="text-scale-sm font-bold text-forest-dark">
              {charName} báo đã sửa sai (+1 phần)
            </h3>
          </div>
          <p className="text-scale-2xs text-gray-500">
            Quy ước đã khắc phục: <span className="font-bold text-forest-dark">{weekly10.pendingRepair.ruleTitle}</span> (tối đa 1 phần/ngày).
          </p>
          <div className="flex gap-2">
            <button
              type="button"
              onClick={handleApproveRepair}
              className="flex-1 min-h-tap bg-forest text-white text-scale-xs font-bold rounded-xl px-3 flex items-center justify-center gap-1 active:scale-95 transition-transform"
            >
              <Check size={15} /> Xác nhận (+1)
            </button>
            <button
              type="button"
              onClick={handleRejectRepair}
              className="flex-1 min-h-tap bg-white border border-sand text-gray-600 text-scale-xs font-bold rounded-xl px-3 active:scale-95 transition-transform"
            >
              Nhắc làm thêm
            </button>
          </div>
        </div>
      )}

      {/* Bảng hành pháp 1 chạm Weekly 10 */}
      <div className="bg-white border border-sand rounded-xl p-4 space-y-3 shadow-game-flat">
        <div className="flex items-start justify-between gap-2">
          <div className="min-w-0">
            <div className="flex items-center gap-1.5">
              <ShieldCheck size={16} className="text-forest flex-shrink-0" />
              <h3 className="text-scale-sm font-bold text-forest-dark">
                Quà tuần của {charName}: {weekly10.shares}/10 ({currentVal})
              </h3>
            </div>
            <p className="text-scale-2xs text-gray-500 mt-0.5">
              {maxRewardSummary(weekly10)} · Tự lập {weekly10.independentDays || 0} ngày
            </p>
          </div>
          {weekly10.lastEvent && !weekly10.settled && (
            <button
              type="button"
              onClick={handleUndo}
              className="min-h-tap flex-shrink-0 bg-white border border-sand text-gray-600 text-scale-2xs font-bold px-2.5 rounded-xl flex items-center gap-1 active:scale-95 transition-transform"
            >
              <Undo2 size={14} /> Hoàn tác
            </button>
          )}
        </div>

        {/* 10 ô trực quan */}
        <div className="grid grid-cols-10 gap-1" aria-label={`${weekly10.shares} trên 10 phần quà`}>
          {Array.from({ length: 10 }).map((_, idx) => (
            <div
              key={idx}
              className={`h-3.5 rounded ${idx < weekly10.shares ? "bg-forest" : "bg-sand-light border border-sand"}`}
            />
          ))}
        </div>

        {!weekly10.settled ? (
          <>
            <p className="text-scale-2xs text-gray-500">
              Quy ước mới được nhắc 1 lần đầu (0 trừ); đã áp dụng thì vi phạm trừ ngay -1 phần.
            </p>
            <div className="space-y-2">
              {activeRules.map((rule) => (
                <div key={rule.id} className="border border-sand rounded-xl px-3 py-2.5 flex items-center justify-between gap-2">
                  <div className="min-w-0 flex-1">
                    <p className="text-scale-xs font-semibold text-forest-dark truncate">{rule.title}</p>
                    <p className="text-[11px] text-gray-500">
                      {rule.familiarized ? "Đang áp dụng · Vi phạm -1 phần" : "Quy ước mới · Nhắc làm quen lần đầu"}
                    </p>
                  </div>
                  <button
                    type="button"
                    onClick={() => handleViolation(rule)}
                    className="min-h-tap flex-shrink-0 bg-white border border-sand text-forest-dark text-scale-2xs font-bold px-3 rounded-xl active:scale-95 transition-transform hover:bg-sand-light"
                  >
                    {rule.familiarized ? "Vi phạm (-1)" : "Nhắc lần đầu"}
                  </button>
                </div>
              ))}
            </div>
            <div className="pt-1 border-t border-sand">
              <button
                type="button"
                onClick={handleSettle}
                className="w-full min-h-tap bg-forest text-white text-scale-xs font-bold rounded-xl px-4 flex items-center justify-center gap-1.5 active:scale-[0.99] transition-transform"
              >
                <Check size={16} /> Chốt Chủ Nhật ({currentVal})
              </button>
            </div>
          </>
        ) : (
          <div className="space-y-2.5 pt-1">
            <p className="text-scale-2xs text-gray-600 bg-sand-light rounded-xl px-3 py-2">
              Tuần này đã chốt sổ ({weekly10.shares}/10 phần). Bấm mở tuần mới khi sang Thứ 2 để trao lại 10/10 phần quà.
            </p>
            <button
              type="button"
              onClick={handleNewWeek}
              className="w-full min-h-tap bg-forest text-white text-scale-xs font-bold rounded-xl px-4 flex items-center justify-center gap-1.5 active:scale-[0.99] transition-transform"
            >
              <RefreshCw size={15} /> Mở tuần mới (10/10 phần)
            </button>
          </div>
        )}
      </div>
    </div>
  );
}
