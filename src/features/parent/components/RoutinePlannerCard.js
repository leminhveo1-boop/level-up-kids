"use client";

import React, { useState } from "react";
import { useGame } from "@/context/GameState";
import {
  TIME_BLOCKS,
  ROUTINE_PRESETS,
  taskAppliesToWeekday,
} from "@/lib/game/routine";
import { assessDailyWorkload } from "@/lib/game/workload";
import { createSampleTimetableText } from "@/lib/game/timetable";
import Collapsible from "@/ui/Collapsible";
import {
  AlertTriangle,
  Calendar,
  Check,
  Clock,
  Gift,
  Moon,
  Plus,
  Printer,
  Sun,
  Sunset,
  Trash2,
  Users,
  X,
} from "lucide-react";

const WEEKDAYS = [
  { key: "mon", short: "T2", full: "Thứ 2" },
  { key: "tue", short: "T3", full: "Thứ 3" },
  { key: "wed", short: "T4", full: "Thứ 4" },
  { key: "thu", short: "T5", full: "Thứ 5" },
  { key: "fri", short: "T6", full: "Thứ 6" },
  { key: "sat", short: "T7", full: "Thứ 7" },
  { key: "sun", short: "CN", full: "Chủ Nhật" },
];

const STAMP_PRESETS = [
  { icon: "🍦", title: "Đi ăn kem cuối tuần", target: 10 },
  { icon: "📚", title: "Chọn 1 cuốn truyện tranh mới", target: 20 },
  { icon: "🧱", title: "Bộ đồ chơi / Lego mơ ước", target: 30 },
];

function BlockIcon({ blockKey, size = 15 }) {
  if (blockKey === "morning") return <Sun size={size} />;
  if (blockKey === "afternoon") return <Sunset size={size} />;
  if (blockKey === "evening") return <Moon size={size} />;
  return <Clock size={size} />;
}

function scheduleTag(sch) {
  if (!sch || sch.type === "daily") return "Mỗi ngày";
  if (sch.type === "weekdays") return "T2–T6";
  if (sch.type === "weekend") return "T7–CN";
  if (sch.type === "custom") {
    const labels = (sch.days || [])
      .map((k) => WEEKDAYS.find((d) => d.key === k)?.short)
      .filter(Boolean);
    return labels.length ? labels.join(", ") : "Chọn thứ";
  }
  if (sch.type === "once") return sch.dueDate ? `1 lần · ${sch.dueDate}` : "1 lần";
  return "Mỗi ngày";
}

function rewardSummary(w) {
  if (!w) return "";
  if (w.rewardMode === "money") return `${Number(w.moneyMaxVnd || 0).toLocaleString("vi-VN")}đ/tuần`;
  if (w.rewardMode === "minutes") return `${w.minutesMax || 50} phút/tuần`;
  return `${w.stampCard?.icon || "📚"} ${w.stampCard?.title || "Thẻ quà"} (${w.stampCard?.target || 20} ô)`;
}

/**
 * Phòng Bố Mẹ — Xưởng Lập Kế Hoạch cho Con (PA3: Weekly 10 + 4 buổi + Lặp theo thứ + Co-Planning + In A4).
 * Chuẩn SaaS monochrome AGENTS.md: card trắng, hairline border, max weight 700, xanh forest chỉ cho primary CTA.
 */
export default function RoutinePlannerCard({ showFlash }) {
  const {
    charName,
    tasks,
    weekly10,
    coPlan,
    addCustomTask,
    updateTask,
    deleteTask,
    updateWeekly10Config,
    applyRoutinePreset,
    importTimetableRoutine,
    saveCoPlan,
  } = useGame();

  const [selectedDay, setSelectedDay] = useState("mon");
  const [newRuleTitle, setNewRuleTitle] = useState("");
  const [customStampTitle, setCustomStampTitle] = useState(weekly10?.stampCard?.title || "");

  // Modal thêm việc tối giản (3 bước chính, ẩn EXP/Năng lượng)
  const [showAddModal, setShowAddModal] = useState(false);
  const [newTitle, setNewTitle] = useState("");
  const [newBlock, setNewBlock] = useState("evening");
  const [newSchedType, setNewSchedType] = useState("weekdays");
  const [newDays, setNewDays] = useState(["mon", "wed", "fri"]);
  const [newDueDate, setNewDueDate] = useState("");
  const [newMandatory, setNewMandatory] = useState(false);
  const [newDuration, setNewDuration] = useState(0);

  // Co-Planning 5 phút & Bản in A4
  const [showCoPlan, setShowCoPlan] = useState(false);
  const [goalInput, setGoalInput] = useState(coPlan?.weekGoal || "Tự giác ngồi vào bàn học đúng giờ");
  const [studyInput, setStudyInput] = useState(coPlan?.studyWindow || "19:30 – 20:30");
  const [playInput, setPlayInput] = useState(coPlan?.playWindow || "17:00 – 18:00");
  const [showPrint, setShowPrint] = useState(false);

  // TKB nhanh (tách từng môn / gộp 1 việc)
  const [ttText, setTtText] = useState(createSampleTimetableText());
  const [ttMode, setTtMode] = useState("split");

  const dayTasks = (tasks || []).filter((t) => taskAppliesToWeekday(t, selectedDay));
  const enabledDayTasks = dayTasks.filter((t) => t.enabled !== false);
  const workload = assessDailyWorkload(enabledDayTasks);
  const activeDayObj = WEEKDAYS.find((d) => d.key === selectedDay) || WEEKDAYS[0];

  const stampLocked = Boolean(weekly10?.stampCard?.filled > 0 || weekly10?.stampCard?.readyToClaim);

  const handleRewardMode = async (mode) => {
    const r = await updateWeekly10Config({ rewardMode: mode }, true);
    if (r?.success) {
      showFlash(
        r.deferredToNextWeek
          ? "Đã hẹn đổi loại Quà Tuần áp dụng từ Thứ 2 tuần sau (R08 — không đổi giữa tuần)."
          : "Đã cập nhật loại Quà Tuần 10 phần."
      );
    } else if (r?.error === "CONFLICT_STALE_REVISION") {
      showFlash("Dữ liệu vừa thay đổi trên thiết bị khác — đã tải bản mới nhất.");
    } else if (r?.error === "UNAUTHORIZED_PARENT_PIN") {
      showFlash("Cần xác thực mã PIN Phòng Bố Mẹ để thay đổi cấu hình.");
    }
  };

  const handleMoneyMax = async (amt) => {
    const r = await updateWeekly10Config({ moneyMaxVnd: amt }, true);
    if (r?.success) {
      showFlash(
        r.deferredToNextWeek
          ? `Đã hẹn mức ${amt.toLocaleString("vi-VN")}đ/tuần áp dụng từ Thứ 2 tuần sau (R08).`
          : `Đã đặt quà tuần tối đa ${amt.toLocaleString("vi-VN")}đ.`
      );
    } else if (r?.error === "CONFLICT_STALE_REVISION") {
      showFlash("Dữ liệu vừa thay đổi trên thiết bị khác — đã tải bản mới nhất.");
    } else if (r?.error === "UNAUTHORIZED_PARENT_PIN") {
      showFlash("Cần xác thực mã PIN Phòng Bố Mẹ để thay đổi ngân sách.");
    }
  };

  const handleMinutesMax = async (mins) => {
    const r = await updateWeekly10Config({ minutesMax: mins }, true);
    if (r?.success) {
      showFlash(
        r.deferredToNextWeek
          ? `Đã hẹn mức ${mins} phút/tuần áp dụng từ Thứ 2 tuần sau (R08).`
          : `Đã đặt quà tuần tối đa ${mins} phút.`
      );
    } else if (r?.error === "CONFLICT_STALE_REVISION") {
      showFlash("Dữ liệu vừa thay đổi trên thiết bị khác — đã tải bản mới nhất.");
    } else if (r?.error === "UNAUTHORIZED_PARENT_PIN") {
      showFlash("Cần xác thực mã PIN Phòng Bố Mẹ để thay đổi cấu hình.");
    }
  };

  const handleStampPreset = async (preset) => {
    const r = await updateWeekly10Config({
      rewardMode: "stamp_card",
      stampIcon: preset.icon,
      stampTitle: preset.title,
      stampTarget: preset.target,
    });
    if (r?.success) {
      setCustomStampTitle(preset.title);
      showFlash(
        r.deferredToNextWeek
          ? `Đã hẹn đổi Thẻ Quà sang ${preset.icon} ${preset.title} (${preset.target} ô) từ Thứ 2 tuần sau (R08).`
          : `Đã chọn Thẻ Quà: ${preset.icon} ${preset.title} (${preset.target} ô).`
      );
    } else if (r?.error === "STAMP_CARD_LOCKED_IN_PROGRESS" || r?.error === "TARGET_BELOW_FILLED") {
      showFlash(`Thẻ đang tích (${weekly10.stampCard.filled}/${weekly10.stampCard.target} ô) — giữ nguyên cam kết cho tới khi hoàn thành thẻ.`);
    }
  };

  const handleSaveCustomStamp = async () => {
    const trimmed = customStampTitle.trim();
    if (!trimmed) return;
    const r = await updateWeekly10Config({ stampTitle: trimmed });
    if (r?.success) {
      showFlash(
        r.deferredToNextWeek
          ? `Đã hẹn đổi tên quà sang "${trimmed}" từ Thứ 2 tuần sau (R08).`
          : "Đã đổi tên phần quà trên Thẻ Tích Ô."
      );
    } else if (r?.error === "STAMP_CARD_LOCKED_IN_PROGRESS") {
      showFlash("Thẻ đang tích ô — khóa đổi tên quà để giữ lời hứa với con.");
    }
  };

  const handleCancelPendingConfig = async () => {
    const r = await updateWeekly10Config({ clearPendingConfig: true });
    if (r?.success) showFlash("Đã hủy lịch đổi cấu hình tuần sau — giữ nguyên cấu hình hiện tại.");
  };

  const handleAddRule = async (e) => {
    e.preventDefault();
    const title = newRuleTitle.trim();
    if (!title || !weekly10) return;
    const nextRules = [
      ...(weekly10.rules || []),
      { id: `w10_r_${Date.now()}`, title, familiarized: false, enabled: true },
    ];
    const r = await updateWeekly10Config({ rules: nextRules });
    if (r?.success) {
      setNewRuleTitle("");
      showFlash("Đã thêm quy ước mới (có 1 lần nhắc làm quen đầu tiên).");
    }
  };

  const handleToggleRule = async (ruleId) => {
    if (!weekly10) return;
    const nextRules = (weekly10.rules || []).map((r) =>
      r.id === ruleId ? { ...r, enabled: !r.enabled } : r
    );
    await updateWeekly10Config({ rules: nextRules });
  };

  const reportTaskSyncError = (r) => {
    if (!r || r.success) return false;
    if (r.error === "CONFLICT_STALE_TASKS_REVISION") {
      showFlash("Kế hoạch vừa được chỉnh từ thiết bị khác — đã tải bản mới nhất, bố mẹ kiểm tra lại nhé.");
      return true;
    }
    if (r.error === "UNAUTHORIZED_PARENT_PIN") {
      showFlash("Cần xác thực mã PIN Phòng Bố Mẹ để lưu thay đổi kế hoạch.");
      return true;
    }
    return false;
  };

  const handleApplyPreset = async (presetId) => {
    const r = await applyRoutinePreset(presetId);
    if (!reportTaskSyncError(r) && r?.success) {
      showFlash(`Đã nạp mẫu "${ROUTINE_PRESETS[presetId].name}" (${r.count} việc theo buổi).`);
    }
  };

  const toggleCustomDay = (dayKey) => {
    setNewDays((prev) => (prev.includes(dayKey) ? prev.filter((d) => d !== dayKey) : [...prev, dayKey]));
  };

  const handleSaveNewTask = async (e) => {
    e.preventDefault();
    if (!newTitle.trim()) return;
    const schedule =
      newSchedType === "custom"
        ? { type: "custom", days: newDays.length ? newDays : [selectedDay] }
        : newSchedType === "once"
        ? { type: "once", dueDate: newDueDate }
        : { type: newSchedType };

    const r = await addCustomTask(
      newTitle.trim(),
      15,
      newDuration > 0 ? "intellect" : "discipline",
      newMandatory,
      15,
      15,
      newDuration > 0 ? "focus" : "trust",
      newDuration,
      0,
      { timeBlock: newBlock, schedule, enabled: true }
    );
    if (reportTaskSyncError(r) || !r?.success) return;
    setNewTitle("");
    setNewMandatory(false);
    setNewDuration(0);
    setShowAddModal(false);
    showFlash("Đã thêm việc mới vào kế hoạch!");
  };

  const handleImportTt = async () => {
    const r = await importTimetableRoutine(ttText, ttMode);
    if (reportTaskSyncError(r)) return;
    if (r?.success) showFlash(`Đã nạp ${r.count} việc học từ TKB vào lịch theo buổi.`);
    else showFlash("Chưa nhận ra dòng TKB (ví dụ: T2: Toán, Tiếng Việt).");
  };

  const handleSaveCoPlan = (e) => {
    e.preventDefault();
    saveCoPlan({ weekGoal: goalInput, studyWindow: studyInput, playWindow: playInput });
    setShowCoPlan(false);
    setShowPrint(true);
    showFlash("Đã chốt tuần cùng con! Bản in A4 đã sẵn sàng.");
  };

  return (
    <div className="space-y-4">
      {/* 1. Cài đặt Quà Tuần 10 phần (PA3: Thẻ Tích Ô 0đ / Tiền / Phút) */}
      {weekly10 && (
        <div className="bg-white border border-sand rounded-xl p-4 space-y-3 shadow-game-flat">
          <div className="flex items-center justify-between gap-2">
            <h3 className="text-scale-sm font-bold text-forest-dark flex items-center gap-1.5">
              <Gift size={16} className="text-forest" /> Quà tuần 10 phần (chọn 1 lần)
            </h3>
            <span className="text-scale-2xs text-gray-500">{weekly10.shares}/10 hiện tại</span>
          </div>

          <div className="grid grid-cols-3 gap-1.5">
            {[
              ["stamp_card", "Thẻ Tích Ô (0đ)"],
              ["money", "Tiền thưởng"],
              ["minutes", "Phút giải trí"],
            ].map(([mode, label]) => (
              <button
                key={mode}
                type="button"
                onClick={() => handleRewardMode(mode)}
                className={`min-h-tap rounded-xl border text-scale-2xs font-bold px-2 transition-colors ${
                  weekly10.rewardMode === mode
                    ? "bg-forest-light/30 border-forest text-forest-dark"
                    : "bg-white border-sand text-gray-600"
                }`}
              >
                {label}
              </button>
            ))}
          </div>

          {weekly10.rewardMode === "stamp_card" && (
            <div className="space-y-2">
              <p className="text-scale-2xs text-gray-500">
                {stampLocked
                  ? `Thẻ đang tích (${weekly10.stampCard.filled}/${weekly10.stampCard.target} ô) — mục tiêu và tên quà được khóa để giữ cam kết với con cho tới khi hoàn thành thẻ.`
                  : "Cho gia đình 0đ, không thưởng màn hình: cuối tuần con tô đúng số phần còn lại lên 1 tấm thẻ quà."}
              </p>
              <div className="grid grid-cols-3 gap-1.5">
                {STAMP_PRESETS.map((p) => (
                  <button
                    key={p.target}
                    type="button"
                    disabled={stampLocked}
                    onClick={() => handleStampPreset(p)}
                    className={`min-h-tap rounded-xl border p-2 text-left transition-colors disabled:opacity-50 ${
                      weekly10.stampCard?.target === p.target
                        ? "bg-forest-light/25 border-forest text-forest-dark"
                        : "bg-sand-light border-sand text-gray-600"
                    }`}
                  >
                    <span className="block text-scale-2xs font-bold truncate">{p.icon} {p.target} ô</span>
                    <span className="block text-[11px] text-gray-500 truncate">{p.title}</span>
                  </button>
                ))}
              </div>
              <div className="flex gap-2">
                <input
                  type="text"
                  disabled={stampLocked}
                  value={customStampTitle}
                  onChange={(e) => setCustomStampTitle(e.target.value)}
                  placeholder="Tên món quà trên thẻ..."
                  className="flex-1 min-h-tap bg-sand-light border border-sand rounded-xl px-3 text-scale-xs text-forest-dark disabled:opacity-50"
                />
                <button
                  type="button"
                  disabled={stampLocked}
                  onClick={handleSaveCustomStamp}
                  className="min-h-tap bg-white border border-sand text-forest-dark text-scale-2xs font-bold px-3 rounded-xl disabled:opacity-50"
                >
                  Lưu tên
                </button>
              </div>
            </div>
          )}

          {weekly10.rewardMode === "money" && (
            <div className="space-y-2">
              <p className="text-scale-2xs text-gray-500">Mức tối đa mỗi tuần (tự chia 10 phần, làm tròn xuống; đổi giữa tuần áp dụng từ Thứ 2 tuần sau):</p>
              <div className="grid grid-cols-3 gap-1.5">
                {[30000, 50000, 100000].map((amt) => (
                  <button
                    key={amt}
                    type="button"
                    onClick={() => handleMoneyMax(amt)}
                    className={`min-h-tap rounded-xl border text-scale-xs font-bold ${
                      weekly10.moneyMaxVnd === amt
                        ? "bg-forest-light/30 border-forest text-forest-dark"
                        : "bg-white border-sand text-gray-600"
                    }`}
                  >
                    {amt / 1000}k/tuần
                  </button>
                ))}
              </div>
            </div>
          )}

          {weekly10.rewardMode === "minutes" && (
            <div className="space-y-2">
              <p className="text-scale-2xs text-gray-500">Tổng phút giải trí tùy chọn tối đa mỗi tuần (mỗi phần = 10%; đổi giữa tuần áp dụng từ Thứ 2 tuần sau):</p>
              <div className="grid grid-cols-3 gap-1.5">
                {[30, 50, 60].map((mins) => (
                  <button
                    key={mins}
                    type="button"
                    onClick={() => handleMinutesMax(mins)}
                    className={`min-h-tap rounded-xl border text-scale-xs font-bold ${
                      weekly10.minutesMax === mins
                        ? "bg-forest-light/30 border-forest text-forest-dark"
                        : "bg-white border-sand text-gray-600"
                    }`}
                  >
                    {mins} phút
                  </button>
                ))}
              </div>
            </div>
          )}

          {weekly10.pendingConfig && (
            <div className="flex items-center justify-between gap-2 text-[11px] font-semibold text-forest-dark bg-forest-light/20 border border-forest/25 rounded-xl px-3 py-2">
              <span>Đã hẹn cấu hình mới cho Thứ 2 tuần sau (giữ nguyên cam kết tuần hiện tại theo R08).</span>
              <button
                type="button"
                onClick={handleCancelPendingConfig}
                className="flex-shrink-0 text-[11px] font-bold text-gray-600 underline"
              >
                Hủy hẹn
              </button>
            </div>
          )}

          <Collapsible
            summary={`Quy ước giữ quà (${(weekly10.rules || []).filter((r) => r.enabled).length} đang bật)`}
            tone="quiet"
          >
            <div className="space-y-2 pt-2">
              {(weekly10.rules || []).map((rule) => (
                <div key={rule.id} className="flex items-center justify-between gap-2 border border-sand rounded-xl px-3 py-2">
                  <div className="min-w-0">
                    <p className={`text-scale-2xs font-semibold truncate ${rule.enabled ? "text-forest-dark" : "text-gray-400 line-through"}`}>
                      {rule.title}
                    </p>
                    <p className="text-[11px] text-gray-500">
                      {rule.familiarized ? "Đang áp dụng" : "Mới · có 1 lần nhắc làm quen"}
                    </p>
                  </div>
                  <button
                    type="button"
                    onClick={() => handleToggleRule(rule.id)}
                    className={`min-h-tap px-3 rounded-xl text-scale-2xs font-bold border ${
                      rule.enabled ? "bg-forest-light/25 border-forest text-forest-dark" : "bg-white border-sand text-gray-500"
                    }`}
                  >
                    {rule.enabled ? "Đang bật" : "Đang tắt"}
                  </button>
                </div>
              ))}
              <form onSubmit={handleAddRule} className="flex gap-2">
                <input
                  type="text"
                  value={newRuleTitle}
                  onChange={(e) => setNewRuleTitle(e.target.value)}
                  placeholder="Thêm quy ước mới (vd: Đi ngủ trước 21h30)..."
                  className="flex-1 min-h-tap bg-sand-light border border-sand rounded-xl px-3 text-scale-xs text-forest-dark"
                />
                <button
                  type="submit"
                  className="min-h-tap bg-forest text-white text-scale-2xs font-bold px-3 rounded-xl"
                >
                  Thêm
                </button>
              </form>
            </div>
          </Collapsible>
        </div>
      )}

      {/* 2. Bộ mẫu hoàn cảnh VN 1-chạm + Co-Planning & In A4 */}
      <div className="bg-white border border-sand rounded-xl p-4 space-y-3 shadow-game-flat">
        <div className="flex items-center justify-between gap-2">
          <h3 className="text-scale-sm font-bold text-forest-dark">Xưởng lập kế hoạch nhanh</h3>
          <button
            type="button"
            onClick={() => setShowAddModal(true)}
            className="min-h-tap bg-forest text-white text-scale-2xs font-bold px-3 rounded-xl flex items-center gap-1 active:scale-95 transition-transform"
          >
            <Plus size={15} /> Thêm việc
          </button>
        </div>

        <div className="grid grid-cols-2 gap-2">
          {Object.values(ROUTINE_PRESETS).map((preset) => (
            <button
              key={preset.id}
              type="button"
              onClick={() => handleApplyPreset(preset.id)}
              className="min-h-tap bg-sand-light border border-sand rounded-xl p-2.5 text-left active:scale-[0.99] transition-transform hover:border-forest/40"
            >
              <span className="block text-scale-xs font-bold text-forest-dark">{preset.name}</span>
              <span className="block text-[11px] text-gray-500">{preset.meta}</span>
            </button>
          ))}
        </div>

        <div className="flex gap-2">
          <button
            type="button"
            onClick={() => setShowCoPlan(true)}
            className="flex-1 min-h-tap bg-white border border-sand text-forest-dark text-scale-2xs font-bold rounded-xl px-3 flex items-center justify-center gap-1.5"
          >
            <Users size={15} /> Chốt tuần 5p
          </button>
          <button
            type="button"
            onClick={() => setShowPrint(true)}
            className="flex-1 min-h-tap bg-white border border-sand text-forest-dark text-scale-2xs font-bold rounded-xl px-3 flex items-center justify-center gap-1.5"
          >
            <Printer size={15} /> In lịch A4
          </button>
        </div>
      </div>

      {/* 3. Lịch theo Thứ (T2–CN) + 4 Khung buổi + Cảnh báo tải ngày mềm */}
      <div className="bg-white border border-sand rounded-xl p-4 space-y-3 shadow-game-flat">
        <div className="flex items-center justify-between gap-2">
          <h3 className="text-scale-sm font-bold text-forest-dark">Lịch {activeDayObj.full}</h3>
          <span className="text-scale-2xs text-gray-500">
            {workload.taskCount} việc · {workload.focusMinutes}p tập trung
          </span>
        </div>

        <div className="grid grid-cols-7 gap-1">
          {WEEKDAYS.map((d) => {
            const cnt = (tasks || []).filter((t) => t.enabled !== false && taskAppliesToWeekday(t, d.key)).length;
            const active = selectedDay === d.key;
            return (
              <button
                key={d.key}
                type="button"
                onClick={() => setSelectedDay(d.key)}
                className={`min-h-[48px] rounded-xl border flex flex-col items-center justify-center text-xs transition-colors ${
                  active ? "bg-forest text-white border-forest" : "bg-white border-sand text-gray-600"
                }`}
              >
                <span className="font-bold">{d.short}</span>
                <span className={`text-[11px] ${active ? "text-white/90" : "text-gray-400"}`}>{cnt}</span>
              </button>
            );
          })}
        </div>

        {workload.overloaded && (
          <div className="bg-amber-light/50 border border-amber/40 rounded-xl p-3 flex items-start gap-2 text-scale-2xs text-amber-dark">
            <AlertTriangle size={15} className="flex-shrink-0 mt-0.5" />
            <span>{workload.message}</span>
          </div>
        )}

        <div className="space-y-3">
          {TIME_BLOCKS.map((blk) => {
            const list = dayTasks.filter((t) => (t.timeBlock || "anytime") === blk.key);
            if (list.length === 0) return null;
            return (
              <div key={blk.key} className="space-y-1.5">
                <div className="flex items-center justify-between text-scale-2xs text-gray-500 px-0.5">
                  <span className="font-bold text-forest-dark flex items-center gap-1.5">
                    <BlockIcon blockKey={blk.key} size={14} /> {blk.label}
                  </span>
                  <span>{blk.time}</span>
                </div>
                {list.map((tk) => (
                  <div
                    key={tk.id}
                    className={`border border-sand rounded-xl px-3 py-2 flex items-center gap-2 ${
                      tk.enabled === false ? "opacity-55 bg-sand-light" : "bg-white"
                    }`}
                  >
                    <button
                      type="button"
                      onClick={async () => {
                        const r = await updateTask(tk.id, { enabled: tk.enabled === false });
                        reportTaskSyncError(r);
                      }}
                      className={`min-h-[32px] px-2 rounded-lg text-[11px] font-bold border flex-shrink-0 ${
                        tk.enabled === false
                          ? "bg-white border-sand text-gray-400"
                          : "bg-forest-light/25 border-forest/40 text-forest-dark"
                      }`}
                    >
                      {tk.enabled === false ? "Tắt" : "Bật"}
                    </button>
                    <div className="min-w-0 flex-1">
                      <p className="text-scale-xs font-semibold text-forest-dark truncate">{tk.title}</p>
                      <p className="text-[11px] text-gray-500">
                        {scheduleTag(tk.schedule)}
                        {tk.durationMin ? ` · ${tk.durationMin}p` : ""}
                        {tk.isMandatory ? " · Việc chính" : ""}
                      </p>
                    </div>
                    <button
                      type="button"
                      onClick={async () => {
                        const r = await deleteTask(tk.id);
                        if (!reportTaskSyncError(r) && r?.success) showFlash("Đã xóa việc khỏi kế hoạch.");
                      }}
                      aria-label="Xóa việc"
                      className="w-9 h-9 rounded-lg border border-sand text-gray-400 hover:text-terracotta flex items-center justify-center flex-shrink-0"
                    >
                      <Trash2 size={14} />
                    </button>
                  </div>
                ))}
              </div>
            );
          })}

          {dayTasks.length === 0 && (
            <div className="border border-dashed border-sand rounded-xl p-4 text-center space-y-2">
              <p className="text-scale-2xs text-gray-500">Chưa có việc nào cho {activeDayObj.full}.</p>
              <button
                type="button"
                onClick={() => setShowAddModal(true)}
                className="min-h-tap bg-white border border-sand text-forest-dark text-scale-2xs font-bold px-3 rounded-xl"
              >
                + Thêm việc cho {activeDayObj.full}
              </button>
            </div>
          )}
        </div>
      </div>

      {/* 4. Nhập nhanh TKB (Tách từng môn / Gộp theo buổi) */}
      <div className="bg-white border border-sand rounded-xl p-4 shadow-game-flat">
        <Collapsible summary="Nhập nhanh Thời khóa biểu (tách môn hoặc gộp)" icon={Calendar} tone="quiet">
          <div className="space-y-2.5 pt-2">
            <textarea
              rows={4}
              value={ttText}
              onChange={(e) => setTtText(e.target.value)}
              className="w-full bg-sand-light border border-sand rounded-xl p-3 text-scale-2xs text-forest-dark"
            />
            <div className="grid grid-cols-2 gap-2">
              <button
                type="button"
                onClick={() => setTtMode("split")}
                className={`min-h-tap rounded-xl border text-scale-2xs font-bold ${
                  ttMode === "split" ? "bg-forest-light/25 border-forest text-forest-dark" : "bg-white border-sand text-gray-600"
                }`}
              >
                Tách từng môn
              </button>
              <button
                type="button"
                onClick={() => setTtMode("merged")}
                className={`min-h-tap rounded-xl border text-scale-2xs font-bold ${
                  ttMode === "merged" ? "bg-forest-light/25 border-forest text-forest-dark" : "bg-white border-sand text-gray-600"
                }`}
              >
                Gộp 1 việc/buổi tối
              </button>
            </div>
            <button
              type="button"
              onClick={handleImportTt}
              className="w-full min-h-tap bg-forest text-white text-scale-xs font-bold rounded-xl flex items-center justify-center gap-1.5"
            >
              <Calendar size={15} /> Đổ TKB vào kế hoạch
            </button>
          </div>
        </Collapsible>
      </div>

      {/* Modal thêm việc tối giản */}
      {showAddModal && (
        <div className="fixed inset-0 z-50 bg-black/45 flex items-center justify-center p-4">
          <form onSubmit={handleSaveNewTask} className="bg-white rounded-2xl w-full max-w-md p-5 space-y-4 max-h-[90vh] overflow-y-auto">
            <div className="flex items-center justify-between">
              <h3 className="text-scale-md font-bold text-forest-dark">Thêm việc mới</h3>
              <button type="button" onClick={() => setShowAddModal(false)} className="w-9 h-9 rounded-lg border border-sand flex items-center justify-center text-gray-500">
                <X size={16} />
              </button>
            </div>

            <div className="space-y-1">
              <label className="text-scale-2xs font-bold text-forest-dark">1. Tên việc con cần làm</label>
              <input
                type="text"
                value={newTitle}
                onChange={(e) => setNewTitle(e.target.value)}
                placeholder="Ví dụ: Đọc sách 15 phút, Học đàn..."
                className="w-full min-h-tap bg-sand-light border border-sand rounded-xl px-3 text-scale-xs text-forest-dark"
                autoFocus
              />
            </div>

            <div className="space-y-1">
              <span className="text-scale-2xs font-bold text-forest-dark">2. Làm vào buổi nào?</span>
              <div className="grid grid-cols-2 gap-1.5">
                {TIME_BLOCKS.map((b) => (
                  <button
                    key={b.key}
                    type="button"
                    onClick={() => setNewBlock(b.key)}
                    className={`min-h-tap rounded-xl border px-3 text-scale-2xs font-bold flex items-center gap-1.5 ${
                      newBlock === b.key ? "bg-forest-light/25 border-forest text-forest-dark" : "bg-white border-sand text-gray-600"
                    }`}
                  >
                    <BlockIcon blockKey={b.key} size={14} /> {b.label}
                  </button>
                ))}
              </div>
            </div>

            <div className="space-y-1.5">
              <span className="text-scale-2xs font-bold text-forest-dark">3. Lịch lặp</span>
              <div className="grid grid-cols-2 gap-1.5">
                {[
                  ["daily", "Mỗi ngày"],
                  ["weekdays", "Ngày đi học (T2–T6)"],
                  ["weekend", "Cuối tuần (T7–CN)"],
                  ["custom", "Chọn thứ riêng"],
                  ["once", "1 lần có ngày hạn"],
                ].map(([k, lbl]) => (
                  <button
                    key={k}
                    type="button"
                    onClick={() => setNewSchedType(k)}
                    className={`min-h-tap rounded-xl border px-2.5 text-scale-2xs font-bold ${
                      newSchedType === k ? "bg-forest-light/25 border-forest text-forest-dark" : "bg-white border-sand text-gray-600"
                    }`}
                  >
                    {lbl}
                  </button>
                ))}
              </div>

              {newSchedType === "custom" && (
                <div className="grid grid-cols-7 gap-1 pt-1">
                  {WEEKDAYS.map((d) => (
                    <button
                      key={d.key}
                      type="button"
                      onClick={() => toggleCustomDay(d.key)}
                      className={`min-h-[38px] rounded-lg border text-xs font-bold ${
                        newDays.includes(d.key) ? "bg-forest text-white border-forest" : "bg-white border-sand text-gray-600"
                      }`}
                    >
                      {d.short}
                    </button>
                  ))}
                </div>
              )}

              {newSchedType === "once" && (
                <input
                  type="date"
                  value={newDueDate}
                  onChange={(e) => setNewDueDate(e.target.value)}
                  className="w-full min-h-tap bg-sand-light border border-sand rounded-xl px-3 text-scale-xs text-forest-dark"
                />
              )}
            </div>

            <div className="flex items-center justify-between gap-2 bg-sand-light rounded-xl px-3 py-2">
              <label className="text-scale-2xs font-semibold text-forest-dark flex items-center gap-2">
                <input type="checkbox" checked={newMandatory} onChange={(e) => setNewMandatory(e.target.checked)} />
                Việc chính trong ngày
              </label>
              <select
                value={newDuration}
                onChange={(e) => setNewDuration(Number(e.target.value))}
                className="bg-white border border-sand rounded-lg px-2 py-1 text-scale-2xs font-semibold text-forest-dark"
              >
                <option value={0}>Không hẹn giờ</option>
                <option value={15}>15 phút</option>
                <option value={20}>20 phút</option>
                <option value={30}>30 phút</option>
              </select>
            </div>

            <div className="flex gap-2">
              <button type="button" onClick={() => setShowAddModal(false)} className="flex-1 min-h-tap bg-white border border-sand text-gray-600 text-scale-xs font-bold rounded-xl">
                Hủy
              </button>
              <button type="submit" className="flex-1 min-h-tap bg-forest text-white text-scale-xs font-bold rounded-xl flex items-center justify-center gap-1">
                <Check size={15} /> Lưu vào lịch
              </button>
            </div>
          </form>
        </div>
      )}

      {/* Modal Co-Planning 5 phút Chủ Nhật */}
      {showCoPlan && (
        <div className="fixed inset-0 z-50 bg-black/45 flex items-center justify-center p-4">
          <form onSubmit={handleSaveCoPlan} className="bg-white rounded-2xl w-full max-w-md p-5 space-y-4">
            <div className="flex items-center justify-between">
              <h3 className="text-scale-md font-bold text-forest-dark">Chốt tuần 5 phút cùng {charName}</h3>
              <button type="button" onClick={() => setShowCoPlan(false)} className="w-9 h-9 rounded-lg border border-sand flex items-center justify-center text-gray-500">
                <X size={16} />
              </button>
            </div>
            <div className="space-y-1">
              <label className="text-scale-2xs font-bold text-forest-dark">Mục tiêu trưởng thành tuần này</label>
              <input
                type="text"
                value={goalInput}
                onChange={(e) => setGoalInput(e.target.value)}
                className="w-full min-h-tap bg-sand-light border border-sand rounded-xl px-3 text-scale-xs text-forest-dark"
              />
            </div>
            <div className="grid grid-cols-2 gap-2">
              <div className="space-y-1">
                <label className="text-scale-2xs font-bold text-forest-dark">Giờ tập trung học</label>
                <input
                  type="text"
                  value={studyInput}
                  onChange={(e) => setStudyInput(e.target.value)}
                  className="w-full min-h-tap bg-sand-light border border-sand rounded-xl px-3 text-scale-xs text-forest-dark"
                />
              </div>
              <div className="space-y-1">
                <label className="text-scale-2xs font-bold text-forest-dark">Giờ chơi tự do</label>
                <input
                  type="text"
                  value={playInput}
                  onChange={(e) => setPlayInput(e.target.value)}
                  className="w-full min-h-tap bg-sand-light border border-sand rounded-xl px-3 text-scale-xs text-forest-dark"
                />
              </div>
            </div>
            <p className="text-scale-2xs text-gray-500 bg-sand-light rounded-xl p-2.5">
              Quà tuần 10 phần đã thống nhất: <span className="font-bold text-forest-dark">{rewardSummary(weekly10)}</span>
            </p>
            <div className="flex gap-2">
              <button type="button" onClick={() => setShowCoPlan(false)} className="flex-1 min-h-tap bg-white border border-sand text-gray-600 text-scale-xs font-bold rounded-xl">
                Đóng
              </button>
              <button type="submit" className="flex-1 min-h-tap bg-forest text-white text-scale-xs font-bold rounded-xl">
                Chốt tuần & xem bản in
              </button>
            </div>
          </form>
        </div>
      )}

      {/* Modal Bản Kế Hoạch Tuần In A4 */}
      {showPrint && (
        <div className="fixed inset-0 z-50 bg-black/50 flex items-center justify-center p-4 print:static print:bg-white print:p-0">
          <div className="bg-white rounded-2xl w-full max-w-4xl max-h-[92vh] overflow-y-auto p-5 space-y-4 print:max-w-none print:max-h-none print:p-0 print:rounded-none">
            <div className="flex items-center justify-between print:hidden">
              <h3 className="text-scale-md font-bold text-forest-dark">Bản Kế Hoạch Tuần In A4</h3>
              <div className="flex gap-2">
                <button
                  type="button"
                  onClick={() => window.print()}
                  className="min-h-tap bg-forest text-white text-scale-2xs font-bold px-3 rounded-xl flex items-center gap-1.5"
                >
                  <Printer size={15} /> In tờ A4
                </button>
                <button type="button" onClick={() => setShowPrint(false)} className="w-10 h-10 rounded-xl border border-sand flex items-center justify-center text-gray-500">
                  <X size={16} />
                </button>
              </div>
            </div>

            <div className="border border-sand rounded-xl p-4 space-y-3 print:border-0 print:p-0">
              <div className="flex flex-wrap items-end justify-between gap-2 border-b-2 border-gray-800 pb-2">
                <div>
                  <h4 className="text-lg font-bold text-forest-dark">Kế hoạch tuần của {charName}</h4>
                  <p className="text-xs text-gray-500">Quà tuần 10 phần: {rewardSummary(weekly10)} · Đầu tuần sẵn 10/10 phần</p>
                </div>
                <p className="text-xs text-gray-600">
                  Học: <strong>{coPlan?.studyWindow || studyInput}</strong> · Chơi: <strong>{coPlan?.playWindow || playInput}</strong>
                </p>
              </div>

              <div className="grid grid-cols-1 sm:grid-cols-2 gap-2 bg-sand-light rounded-lg p-2.5 text-xs text-forest-dark">
                <div><strong>Mục tiêu tuần:</strong> {coPlan?.weekGoal || goalInput}</div>
                <div><strong>10 phần quà:</strong> ☐ ☐ ☐ ☐ ☐ ☐ ☐ ☐ ☐ ☐</div>
              </div>

              <div className="overflow-x-auto">
                <table className="w-full border-collapse text-[11px] min-w-[640px]">
                  <thead>
                    <tr className="bg-sand-light">
                      <th className="border border-sand p-1.5 text-left w-24">Buổi</th>
                      {WEEKDAYS.map((d) => (
                        <th key={d.key} className="border border-sand p-1.5 text-center">{d.short}</th>
                      ))}
                    </tr>
                  </thead>
                  <tbody>
                    {TIME_BLOCKS.filter((b) => b.key !== "anytime").map((blk) => (
                      <tr key={blk.key}>
                        <td className="border border-sand p-1.5 font-bold align-top">{blk.label}</td>
                        {WEEKDAYS.map((d) => {
                          const items = (tasks || []).filter(
                            (t) => t.enabled !== false && (t.timeBlock || "anytime") === blk.key && taskAppliesToWeekday(t, d.key)
                          );
                          return (
                            <td key={d.key} className="border border-sand p-1.5 align-top space-y-1">
                              {items.map((tk) => (
                                <div key={tk.id} className="flex items-start gap-1">
                                  <span>☐</span>
                                  <span>{tk.title}</span>
                                </div>
                              ))}
                            </td>
                          );
                        })}
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>

              <div className="flex items-center justify-between text-[11px] text-gray-500 pt-1">
                <span>Giao kèo: Con {charName} …………………  Bố/Mẹ …………………</span>
                <span>Level Up Kids · Weekly 10</span>
              </div>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
