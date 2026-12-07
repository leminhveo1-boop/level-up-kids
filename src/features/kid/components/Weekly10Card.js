"use client";

import React, { useState } from "react";
import { useGame } from "@/context/GameState";
import { calculateWeekly10Payout, getEligibleRepairSlips, vnDateKey } from "@/lib/game/weekly10";
import { Check, RefreshCw, Sparkles, X } from "lucide-react";

function formatPayout(w) {
  const p = calculateWeekly10Payout(w);
  if (p.mode === "money") return `${p.amount.toLocaleString("vi-VN")}đ`;
  if (p.mode === "minutes") return `${p.amount} phút`;
  return `+${p.amount} ô thẻ quà`;
}

/**
 * Màn hình Con — Khối 2: Quà tuần Weekly 10 + 1 Thẻ Tích Ô (PA3).
 * Quân luật Kid mode (AGENTS.md):
 * - Nền trắng trên canvas kem ấm, chữ nâu ấm 3 tầng (#33271A / #5C5243 / #6C5F4E, CẤM xám slate).
 * - DUY NHẤT 1 màu nhấn xanh dương #2E7CD6 (.accent-bg / .accent-text / .accent-soft-bg / .accent-border).
 */
export default function Weekly10Card() {
  const { weekly10, requestWeekly10Repair } = useGame();
  const [showRepairSheet, setShowRepairSheet] = useState(false);
  const [feedback, setFeedback] = useState("");

  if (!weekly10) return null;

  const today = vnDateKey(new Date());
  const eligibleSlips = getEligibleRepairSlips(weekly10, new Date());
  const recoveredToday = weekly10.lastRecoveredDate === today;
  const payoutText = formatPayout(weekly10);

  const handleSubmitRepair = async (slipId) => {
    const r = await requestWeekly10Repair(slipId);
    setShowRepairSheet(false);
    if (r?.success) {
      setFeedback("Đã gửi báo sửa sai sang Phòng Bố Mẹ rồi nhé!");
    } else if (r?.error === "SAME_DAY_REPAIR_BLOCKED") {
      setFeedback("Ngày mai con làm đúng quy ước là lấy lại được +1 phần nhé!");
    } else if (r?.error === "DAILY_RECOVERY_LIMIT") {
      setFeedback("Hôm nay con đã lấy lại 1 phần rồi — ngày mai tiếp tục giữ tốt nhé!");
    } else if (r?.error === "CONFLICT_STALE_REVISION") {
      setFeedback("Dữ liệu vừa được cập nhật mới — con xem lại rồi bấm lại nhé!");
    }
    setTimeout(() => setFeedback(""), 4000);
  };

  const card = weekly10.stampCard;
  const previewEnd =
    weekly10.settled || !card
      ? card?.filled || 0
      : Math.min(card.target, (card.filled || 0) + weekly10.shares);

  return (
    <>
      <div className="bg-white border border-[#ECE2D2] rounded-2xl p-4 space-y-3 shadow-game-flat">
        {/* Header: Tiến trình trưởng thành (R10 không trừ) + Quà tuần x/10 */}
        <div className="flex items-start justify-between gap-2">
          <div className="min-w-0">
            <p className="text-[12px] font-semibold text-[#6C5F4E]">Quà của con tuần này</p>
            <p className="text-[20px] font-bold text-[#33271A] leading-tight">
              {weekly10.shares}
              <span className="text-[13px] font-semibold text-[#6C5F4E]">/10 phần</span>
              <span className="text-[14px] font-bold accent-text"> · {payoutText}</span>
            </p>
          </div>
          <span className="inline-flex items-center gap-1 px-2.5 py-1 rounded-full accent-soft-bg accent-text text-[12px] font-bold flex-shrink-0">
            <Sparkles size={13} /> {weekly10.independentDays || 0} ngày tự lập
          </span>
        </div>

        {/* 10 ô trực quan (trẻ 6 tuổi đếm phát hiểu ngay) */}
        <div className="grid grid-cols-10 gap-1.5" aria-label={`Còn ${weekly10.shares} trên 10 phần quà`}>
          {Array.from({ length: 10 }).map((_, idx) => (
            <div
              key={idx}
              className={`h-4 rounded-md transition-colors ${
                idx < weekly10.shares ? "accent-bg" : "bg-[#F6EFE4] border border-[#ECE2D2]"
              }`}
            />
          ))}
        </div>

        {/* Thẻ Tích Ô (cho nhà 0đ chọn chế độ stamp_card) */}
        {weekly10.rewardMode === "stamp_card" && card && (
          <div className="bg-[#F6EFE4] rounded-xl p-3 space-y-2">
            <div className="flex items-center justify-between gap-2">
              <span className="text-[13px] font-bold text-[#33271A] truncate">
                {card.icon} {card.title}
              </span>
              <span className="text-[12px] font-bold accent-text flex-shrink-0">
                {card.filled}/{card.target} ô
              </span>
            </div>
            <div className="grid grid-cols-10 gap-1">
              {Array.from({ length: card.target }).map((_, i) => {
                const isDone = i < card.filled;
                const isPreview = !isDone && i < previewEnd;
                return (
                  <div
                    key={i}
                    className={`aspect-square rounded-md flex items-center justify-center text-[10px] font-bold ${
                      isDone
                        ? "accent-bg text-white"
                        : isPreview
                        ? "accent-soft-bg accent-text border border-dashed accent-border"
                        : "bg-white text-[#6C5F4E] border border-dashed border-[#DFD3C1]"
                    }`}
                  >
                    {isDone ? "✓" : isPreview ? "+" : i + 1}
                  </div>
                );
              })}
            </div>
            <p className="text-[12px] font-medium text-[#5C5243]">
              {card.readyToClaim
                ? "Đủ ô rồi! Chờ bố mẹ trao quà cho con nhé!"
                : weekly10.settled
                ? "Đã tô xong ô của tuần này!"
                : `Chủ Nhật con sẽ tô thêm +${weekly10.shares} ô (ô nét đứt).`}
            </p>
          </div>
        )}

        {/* Trạng thái sửa sai (R07) */}
        {feedback && (
          <p className="text-[12px] font-semibold accent-text accent-soft-bg rounded-xl px-3 py-2">
            {feedback}
          </p>
        )}

        {!weekly10.settled && weekly10.shares < 10 && (
          <div>
            {weekly10.pendingRepair ? (
              <span className="inline-flex items-center gap-1.5 text-[12px] font-semibold accent-text accent-soft-bg px-3 py-1.5 rounded-xl">
                <RefreshCw size={13} /> Đã báo sửa sai · Chờ bố mẹ xác nhận
              </span>
            ) : recoveredToday ? (
              <p className="text-[12px] font-medium text-[#5C5243]">
                Hôm nay con đã lấy lại 1 phần rồi — ngày mai giữ tốt tiếp nhé!
              </p>
            ) : eligibleSlips.length > 0 ? (
              <button
                type="button"
                onClick={() => setShowRepairSheet(true)}
                className="w-full min-h-tap accent-bg text-white text-[14px] font-bold rounded-xl px-4 flex items-center justify-center gap-2 active:scale-[0.99] transition-transform"
              >
                <RefreshCw size={16} /> Con muốn sửa sai (+1 phần)
              </button>
            ) : (
              <p className="text-[12px] font-medium text-[#5C5243]">
                Ngày mai con làm đúng quy ước là lấy lại được +1 phần nhé!
              </p>
            )}
          </div>
        )}
      </div>

      {/* Sheet chọn đúng quy ước đã khắc phục (R07) */}
      {showRepairSheet && (
        <div className="fixed inset-0 z-50 bg-black/45 flex items-center justify-center p-4">
          <div className="bg-white rounded-2xl w-full max-w-sm p-5 space-y-3.5 border border-[#ECE2D2]">
            <div className="flex items-center justify-between gap-2">
              <h3 className="text-[17px] font-bold text-[#33271A]">Con muốn sửa sai (+1 phần)</h3>
              <button
                type="button"
                onClick={() => setShowRepairSheet(false)}
                aria-label="Đóng"
                className="w-9 h-9 rounded-xl border border-[#ECE2D2] flex items-center justify-center text-[#5C5243]"
              >
                <X size={16} />
              </button>
            </div>
            <p className="text-[13px] text-[#5C5243] leading-relaxed">
              Chọn đúng quy ước con đã khắc phục và làm tốt hôm nay để gửi bố mẹ xác nhận (tối đa 1 phần/ngày):
            </p>
            <div className="space-y-2">
              {eligibleSlips.map((slip) => (
                <button
                  key={slip.id}
                  type="button"
                  onClick={() => handleSubmitRepair(slip.id)}
                  className="w-full min-h-tap text-left bg-[#FDFBF7] border border-[#ECE2D2] hover:border-[#2E7CD6] rounded-xl px-3.5 py-2.5 flex items-center gap-2 text-[13px] font-semibold text-[#33271A]"
                >
                  <Check size={16} className="accent-text flex-shrink-0" />
                  <span>Đã sửa & làm đúng: {slip.ruleTitle}</span>
                </button>
              ))}
            </div>
            <button
              type="button"
              onClick={() => setShowRepairSheet(false)}
              className="w-full min-h-tap bg-[#F6EFE4] text-[#5C5243] text-[13px] font-semibold rounded-xl"
            >
              Đóng
            </button>
          </div>
        </div>
      )}
    </>
  );
}
