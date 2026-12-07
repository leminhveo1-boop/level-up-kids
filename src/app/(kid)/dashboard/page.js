"use client";

import React, { useState, useEffect } from "react";
import { useRouter } from "next/navigation";
import { useGame } from "@/context/GameState";
import { useAuth } from "@/context/AuthContext";
import { useLang } from "@/context/LanguageContext";
import confetti from "canvas-confetti";
import StatusBar from "@/features/kid/components/StatusBar";
import HeroCard from "@/features/kid/components/HeroCard";
import CompanionCard from "@/features/kid/components/CompanionCard";
import RestitutionKidCard from "@/features/kid/components/RestitutionKidCard";
import WorldTreeCard from "@/features/kid/components/WorldTreeCard";
import SeasonBanner from "@/features/kid/components/SeasonBanner";
import StatsGrid from "@/features/kid/components/StatsGrid";
import ScoreboardPanel from "@/features/kid/components/ScoreboardPanel";
import GoalBar from "@/features/kid/components/GoalBar";
import FamilyStrip from "@/features/kid/components/FamilyStrip";
import TaskFilterBar from "@/features/kid/components/TaskFilterBar";
import TaskCard from "@/features/kid/components/TaskCard";
import TaskRescueSheet from "@/features/kid/components/TaskRescueSheet";
import JourneyCard from "@/features/kid/components/JourneyCard";
import LetterModal from "@/features/kid/components/LetterModal";
import CriticalToast from "@/features/kid/components/CriticalToast";
import TomorrowPlanner from "@/features/kid/components/TomorrowPlanner";
import DailyReviewCard from "@/features/kid/components/DailyReviewCard";
import FocusSessionMode from "@/features/kid/components/FocusSessionMode";
import Weekly10Card from "@/features/kid/components/Weekly10Card";
import Collapsible from "@/ui/Collapsible";
import BottomNav from "@/ui/BottomNav";
import { budgetCoinsFor } from "@/lib/game/economy";
import { TIME_BLOCKS, inferTimeBlockForDate, filterTasksForBlock, taskAppliesToDate } from "@/lib/game/routine";
import { SlidersHorizontal, Coins, Mail, NotebookPen, Sparkles, Sun, Sunset, Moon, Clock } from "lucide-react";

export default function DashboardPage() {
  const router = useRouter();
  const { t } = useLang();
  const { childProfiles, activeChildId, selectChild, isDemo, uiMode } = useAuth();
  const {
    isLoaded,
    charName,
    charClass,
    level,
    exp,
    expToNextLevel,
    streak,
    streakFreezes,
    energy,
    stats,
    tasks,
    completeTask,
    encouragements,
    readAllMessages,
    heroCoins,
    points,
    lastPointsGain,
    setLastPointsGain,
    pets,
    inventory,
    parentConfig,
    activePet,
    activeMount,
    pendingCount,
    nudgeParents,
    cosmetics,
    rewards,
    treeGrowth,
    lastGraduation,
    clearLastGraduation,
    history,
    journey,
    lastJourneyCompleted,
    clearJourneyCelebration,
    receivedGifts,
    markReceivedGiftsRead,
    sendGift,
    coinRescaleNotice,
    clearCoinRescaleNotice,
    tomorrowPlan,
    saveTomorrowPlan,
    clearTomorrowPlan,
    scaffoldLevel,
    deferTask,
    requestTaskHelp,
    dropTask,
    clearTaskRescue,
  } = useGame();

  const [taskFilter, setTaskFilter] = useState("all"); // Filter daily tasks
  const [showFilter, setShowFilter] = useState(false); // category filter hidden until asked
  const [viewScope, setViewScope] = useState("now"); // "now" (buổi hiện tại) | "all" (cả ngày)
  const [browseBlock, setBrowseBlock] = useState(() => inferTimeBlockForDate(new Date()));
  const [showFocusSession, setShowFocusSession] = useState(false); // D3.1 chế độ sổ / không màn hình
  const [selectedMessage, setSelectedMessage] = useState(null); // Pigeon Modal Message
  const [criticalToast, setCriticalToast] = useState(null); // Toast for Critical Hit Points!

  // V1.3: OPTIONAL focus companion — the child may run it for a bonus, but it
  // never gates completion and never blocks other tasks.
  const [focusTaskId, setFocusTaskId] = useState(null); // task with an active focus session
  const [focusStartTime, setFocusStartTime] = useState(0);
  const [elapsedSeconds, setElapsedSeconds] = useState(0);

  const [verifyToast, setVerifyToast] = useState(""); // small info toast
  const [rescueTaskId, setRescueTaskId] = useState(null); // B1.2: task đang mở sheet gỡ vướng
  const rescueTask = rescueTaskId ? tasks.find((t) => t.id === rescueTaskId) : null;

  const showVerifyToast = (msg) => {
    setVerifyToast(msg);
    setTimeout(() => setVerifyToast(""), 4500);
  };

  // Focus stopwatch (only runs when the child chose to start one)
  useEffect(() => {
    let interval = null;
    if (focusTaskId && focusStartTime > 0) {
      interval = setInterval(() => {
        setElapsedSeconds(Math.floor((Date.now() - focusStartTime) / 1000));
      }, 500);
    } else {
      setElapsedSeconds(0);
    }
    return () => clearInterval(interval);
  }, [focusTaskId, focusStartTime]);

  const handleTaskComplete = (taskId) => {
    const task = tasks.find((t) => t.id === taskId);
    if (!task) return;

    if (task.completed) {
      completeTask(taskId); // un-tick
      return;
    }

    // Optional focus bonus: earned only if a focus session for THIS task reached
    // the threshold. No session = normal claim, zero friction.
    const isFocused = taskId === focusTaskId;
    const requiredSec = (task.durationMin || 10) * 60 * 0.8;
    const focusEarned = isFocused && elapsedSeconds >= requiredSec;

    completeTask(taskId, { focusEarned });
    if (focusEarned) showVerifyToast(t("game.toast.focusBonus"));

    if (isFocused) {
      setFocusTaskId(null);
      setFocusStartTime(0);
      setElapsedSeconds(0);
    }
  };

  const handleStartFocus = (taskId) => {
    setFocusTaskId(taskId);
    setFocusStartTime(Date.now());
    setElapsedSeconds(0);
  };

  const handleStopFocus = () => {
    setFocusTaskId(null);
    setFocusStartTime(0);
    setElapsedSeconds(0);
  };

  const handleNudge = () => {
    const r = nudgeParents();
    showVerifyToast(r.success ? t("game.toast.nudgeSent") : t("game.toast.nudgeLimit"));
  };

  // Companion pet/mount objects
  const activePetObj = pets?.find((p) => p.id === activePet);
  const activeMountObj = pets?.find((p) => p.id === activeMount);
  const activeCompanion = activeMountObj || activePetObj;

  // Redirect if character doesn't exist (no name)
  useEffect(() => {
    if (isLoaded && !charName) {
      router.push("/");
    }
  }, [isLoaded, charName, router]);

  // Listener for Critical Points Gain
  useEffect(() => {
    if (lastPointsGain) {
      if (lastPointsGain.isCritical) {
        setCriticalToast({
          amount: lastPointsGain.amount,
          taskTitle: lastPointsGain.taskTitle,
        });

        // Auto dismiss after 4 seconds
        const timer = setTimeout(() => {
          setCriticalToast(null);
          setLastPointsGain(null);
        }, 4000);
        return () => clearTimeout(timer);
      } else {
        // Just clear normal gains, no big modal needed
        setLastPointsGain(null);
      }
    }
  }, [lastPointsGain, setLastPointsGain]);

  if (!isLoaded) {
    return (
      <div className="flex flex-col items-center justify-center flex-grow p-6 text-center">
        <div className="animate-spin rounded-full h-12 w-12 border-b-2 border-forest"></div>
        <p className="mt-4 text-forest font-medium">Đang tải thế giới...</p>
      </div>
    );
  }

  const nowDate = new Date();
  const currentBlockKey = inferTimeBlockForDate(nowDate);
  const currentBlockMeta = TIME_BLOCKS.find((b) => b.key === currentBlockKey) || TIME_BLOCKS[0];
  const dueTodayTasks = tasks.filter((t) => taskAppliesToDate(t, nowDate));
  const completedTasksCount = dueTodayTasks.filter((t) => t.completed).length;
  const totalTasksCount = dueTodayTasks.length;
  const completionPercentage = totalTasksCount > 0 ? Math.round((completedTasksCount / totalTasksCount) * 100) : 0;
  const showCoins = budgetCoinsFor(parentConfig) > 0 || heroCoins > 0;
  const hasStarterEggReady =
    (!pets || pets.length === 0) &&
    ((inventory?.eggs?.base || 0) + (inventory?.eggs?.wolf || 0) + (inventory?.eggs?.dragon || 0) > 0) &&
    ((inventory?.potions?.fire || 0) + (inventory?.potions?.ice || 0) + (inventory?.potions?.magic || 0) > 0);

  const scopedTasks =
    viewScope === "now"
      ? filterTasksForBlock(tasks, currentBlockKey, nowDate, { includeAnytime: true })
      : filterTasksForBlock(tasks, browseBlock, nowDate, { includeAnytime: browseBlock === "anytime" });
  const filteredTasks = scopedTasks.filter((task) => taskFilter === "all" || task.category === taskFilter);

  const unreadLetters = encouragements.filter((e) => !e.read);

  const handleOpenLetter = (letter) => {
    setSelectedMessage(letter);
    readAllMessages();
    // Celebrate pigeon arrival
    confetti({
      particleCount: 40,
      angle: 60,
      spread: 55,
      origin: { x: 0 },
    });
  };

  // Kanban lanes (B6): WIP-1 focus lane → today → waiting → done.
  // Tap-to-move instead of drag — better for young motor skills.
  // NOTE: `t` here is the translator; lane filter args are renamed `task` to avoid shadowing.
  const TASK_LANES = [
    { key: "doing", labelKey: "game.lane.doing", filter: (task) => !task.completed && task.id === focusTaskId },
    { key: "today", labelKey: "game.lane.today", filter: (task) => !task.completed && task.id !== focusTaskId },
    { key: "waiting", labelKey: "game.lane.waiting", filter: (task) => task.completed && task.approval === "pending" },
    { key: "done", labelKey: "game.lane.done", filter: (task) => task.completed && task.approval !== "pending" },
  ];

  return (
    // Demo mode: reserve extra bottom space so the floating paywall banner never
    // covers the last task/card (Nielsen error-prevention / reachability).
    <div className={`flex flex-col flex-grow relative ${isDemo ? "pb-44" : "pb-20"}`}>
      {/* Scrollable Main Area */}
      <div className="flex-grow p-5 space-y-5 overflow-y-auto">
        <StatusBar
          energy={energy}
          points={points}
          heroCoins={heroCoins}
          showCoins={showCoins}
          streak={streak}
          streakFreezes={streakFreezes}
          encouragements={encouragements}
          unreadCount={unreadLetters.length}
          onOpenLetter={handleOpenLetter}
        />

        {/* 💫 Thông báo 1-lần: ví đã quy đổi sang tỷ giá mới (1 xu = 1.000đ), giá trị KHÔNG đổi */}
        {coinRescaleNotice && (
          <div className="w-full bg-amber-light border-2 border-amber p-3.5 rounded-2xl flex items-start gap-2.5 animate-fade-in">
            <Coins size={20} className="text-amber-dark flex-shrink-0 mt-0.5" />
            <div className="space-y-2 flex-grow min-w-0">
              <p className="text-[12px] font-black text-amber-dark leading-snug">
                Xu của con vừa đổi sang tỷ giá mới — mỗi xu giờ đáng 1.000đ. Giá quà cũng đổi theo nên giá trị vẫn y nguyên nhé! 💫
              </p>
              <button
                onClick={clearCoinRescaleNotice}
                className="min-h-tap bg-sky text-white text-[10px] font-black px-5 rounded-xl active:scale-95 transition-transform"
              >
                Con hiểu rồi!
              </button>
            </div>
          </div>
        )}

        <HeroCard
          charName={charName}
          charClass={charClass}
          level={level}
          exp={exp}
          expToNextLevel={expToNextLevel}
          cosmetics={cosmetics}
          activePetObj={activePetObj}
          activeMountObj={activeMountObj}
        />

        {/* PA3 — Khối 2: Quà tuần Weekly 10 + 1 Thẻ Tích Ô + Tiến trình trưởng thành */}
        <Weekly10Card />

        {/* P0 — Quà chào mừng ngày 1: con có sẵn trứng & thuốc → mời ấp bạn đồng hành ngay */}
        {hasStarterEggReady && (
          <button
            type="button"
            onClick={() => router.push("/mining?tab=pet")}
            className="w-full bg-white border-2 accent-border rounded-2xl p-3.5 flex items-center gap-3 text-left shadow-game-flat active:scale-[0.99] transition-transform"
          >
            <span className="w-10 h-10 rounded-xl accent-soft-bg flex items-center justify-center flex-shrink-0 accent-text">
              <Sparkles size={20} />
            </span>
            <span className="flex-grow min-w-0">
              <span className="block text-scale-xs font-bold text-forest-dark">Con có 1 quả trứng đang chờ ấp!</span>
              <span className="block text-scale-2xs text-gray-500">Chạm để mở khóa bạn thú cưng đầu tiên ngay bây giờ</span>
            </span>
          </button>
        )}

        {/* 🛤️ B-lite: active journey — the child's guided path (sits with tasks) */}
        {journey && <JourneyCard journey={journey} tasks={tasks} />}

        <TomorrowPlanner
          tasks={tasks}
          plan={tomorrowPlan}
          onSave={saveTomorrowPlan}
          onClear={clearTomorrowPlan}
          allTasksCompleted={totalTasksCount > 0 && completedTasksCount === totalTasksCount}
          uiMode={uiMode}
          scaffoldLevel={scaffoldLevel}
        />

        {/* B1.1 — nhìn nhận cuối ngày (mở từ Scaffolding Level 2) */}
        <DailyReviewCard allTasksCompleted={totalTasksCount > 0 && completedTasksCount === totalTasksCount} />

        {/* ===== FOCAL BLOCK: today's tasks — the one thing the child opens the
             app to do. Promoted above the ambient "world" cards so the primary
             action never sits below the fold (visual hierarchy / Von Restorff). ===== */}
        <div className="space-y-3">
          <div className="flex flex-col space-y-2.5">
            <div className="flex items-center justify-between gap-2">
              <div className="flex items-center gap-2 min-w-0">
                {currentBlockKey === "morning" ? (
                  <Sun size={18} className="accent-text flex-shrink-0" />
                ) : currentBlockKey === "afternoon" ? (
                  <Sunset size={18} className="accent-text flex-shrink-0" />
                ) : currentBlockKey === "evening" ? (
                  <Moon size={18} className="accent-text flex-shrink-0" />
                ) : (
                  <Clock size={18} className="accent-text flex-shrink-0" />
                )}
                <h3 className="text-[17px] font-bold text-[#33271A] truncate">
                  {viewScope === "now" ? currentBlockMeta.label : t("game.tasks.title")}
                </h3>
                <span className="text-[12px] font-bold accent-text accent-soft-bg px-2 py-0.5 rounded-full flex-shrink-0">
                  {completedTasksCount}/{totalTasksCount}
                </span>
              </div>

              <div className="flex items-center gap-1.5 flex-shrink-0">
                <div className="inline-flex bg-[#F6EFE4] p-0.5 rounded-xl">
                  <button
                    type="button"
                    onClick={() => setViewScope("now")}
                    className={`px-2.5 py-1 rounded-lg text-[12px] font-semibold transition-colors ${
                      viewScope === "now" ? "accent-bg text-white" : "text-[#5C5243]"
                    }`}
                  >
                    Buổi này
                  </button>
                  <button
                    type="button"
                    onClick={() => setViewScope("all")}
                    className={`px-2.5 py-1 rounded-lg text-[12px] font-semibold transition-colors ${
                      viewScope === "all" ? "accent-bg text-white" : "text-[#5C5243]"
                    }`}
                  >
                    Cả ngày
                  </button>
                </div>

                <button
                  type="button"
                  onClick={() => setShowFilter((v) => !v)}
                  aria-label="Lọc theo nhóm"
                  className={`hit-target w-9 h-9 flex items-center justify-center rounded-full border flex-shrink-0 transition-colors ${
                    showFilter || taskFilter !== "all"
                      ? "accent-bg text-white accent-border"
                      : "bg-white text-[#6C5F4E] border-[#ECE2D2]"
                  }`}
                >
                  <SlidersHorizontal size={15} />
                </button>
              </div>
            </div>

            {viewScope === "all" && (
              <div className="flex gap-1.5 overflow-x-auto pb-0.5">
                {TIME_BLOCKS.map((blk) => {
                  const cnt = filterTasksForBlock(tasks, blk.key, nowDate, { includeAnytime: blk.key === "anytime" }).length;
                  const active = browseBlock === blk.key;
                  return (
                    <button
                      key={blk.key}
                      type="button"
                      onClick={() => setBrowseBlock(blk.key)}
                      className={`min-h-[36px] px-3 rounded-full border text-[12px] font-semibold whitespace-nowrap transition-colors ${
                        active
                          ? "accent-soft-bg accent-border accent-text"
                          : "bg-white border-[#ECE2D2] text-[#5C5243]"
                      }`}
                    >
                      {blk.label} ({cnt})
                    </button>
                  );
                })}
              </div>
            )}

            {/* D3.1 — lối vào Chế độ sổ: danh sách sạch để in / đặt giờ phiên */}
            <button
              type="button"
              onClick={() => setShowFocusSession(true)}
              className="w-full min-h-tap flex items-center justify-center gap-2 bg-white border border-[#ECE2D2] rounded-xl px-4 py-2 text-[12px] font-semibold text-[#5C5243] active:scale-[0.99] transition-transform"
            >
              <NotebookPen size={15} /> Chế độ sổ · in việc / đặt giờ phiên
            </button>

            {/* P0: Pending approval summary + child-initiated nudge */}
            {pendingCount > 0 && (
              <div className="w-full bg-sky-light/60 border border-sky/30 p-2.5 rounded-xl flex items-center justify-between gap-2">
                <span className="text-[11px] text-sky-dark font-bold flex items-center gap-1">
                  {t("game.tasks.pending", { n: pendingCount })}
                </span>
                <button
                  type="button"
                  onClick={handleNudge}
                  className="min-h-tap flex-shrink-0 bg-white border border-sky/40 text-sky-dark text-[10px] font-black px-3 rounded-xl active:scale-95 transition-transform"
                >
                  {t("game.tasks.nudge")}
                </button>
              </div>
            )}

            {/* 🎁 D3: unread gifts from siblings */}
            {receivedGifts?.some((g) => !g.read) && (
              <div className="w-full accent-soft-bg border-2 accent-border p-3 rounded-2xl space-y-1.5">
                <span className="text-[10px] font-black accent-text uppercase tracking-wider">{t("game.tasks.giftsTitle")}</span>
                {receivedGifts.filter((g) => !g.read).slice(0, 3).map((g) => (
                  <p key={g.id} className="text-[11px] font-bold text-forest-dark">
                    {t("game.tasks.gaveYou", { emoji: g.emoji, name: g.fromName, label: g.label })}
                  </p>
                ))}
                <button
                  onClick={markReceivedGiftsRead}
                  className="min-h-tap bg-white accent-border border accent-text text-[10px] font-black px-3 rounded-xl active:scale-95 transition-transform"
                >
                  {t("game.tasks.thanks")}
                </button>
              </div>
            )}

            {/* Verification gate toast */}
            {verifyToast && (
              <div className="w-full bg-rose-50 border border-red-200 p-2.5 rounded-xl text-[11px] text-terracotta font-bold text-center animate-fade-in">
                {verifyToast}
              </div>
            )}

            {/* 🏆 Journey conquered banner (B-lite Lộ Trình) */}
            {lastJourneyCompleted && (
              <div className="w-full bg-forest-light/30 border-2 border-forest p-3.5 rounded-2xl text-center space-y-2 animate-fade-in">
                <p className="text-2xl">{lastJourneyCompleted.icon}🏆</p>
                <p className="text-[12px] font-black text-forest-dark leading-snug">
                  {t("game.journey.done.title", { title: lastJourneyCompleted.title })}
                </p>
                <p className="text-[10px] text-gray-500 font-medium">
                  {t("game.journey.done.desc", {
                    success: lastJourneyCompleted.successDays,
                    total: lastJourneyCompleted.totalDays,
                  })}
                </p>
                <button
                  onClick={clearJourneyCelebration}
                  className="min-h-tap bg-forest text-white text-[10px] font-black px-5 rounded-xl active:scale-95 transition-transform"
                >
                  {t("game.journey.done.cta")}
                </button>
              </div>
            )}

            {/* 🎓 Graduation ceremony banner (Overjustification defense) */}
            {lastGraduation && (
              <div className="w-full bg-amber-light border-2 border-amber p-3.5 rounded-2xl text-center space-y-2 animate-fade-in">
                <p className="text-2xl">🎓✨</p>
                <p className="text-[12px] font-black text-amber-dark leading-snug">
                  {t("game.grad.instinct", { title: lastGraduation.title })}
                </p>
                <p className="text-[10px] text-gray-500 font-medium">
                  {t("game.grad.desc", { days: lastGraduation.days })}
                </p>
                <button
                  onClick={clearLastGraduation}
                  className="min-h-tap bg-amber text-white text-[10px] font-black px-5 rounded-xl active:scale-95 transition-transform"
                >
                  {t("game.grad.cta")}
                </button>
              </div>
            )}

            <GoalBar rewards={rewards} heroCoins={heroCoins} points={points} showCoins={showCoins} />

            <RestitutionKidCard />

            {!isDemo && childProfiles.length > 1 && (
              <FamilyStrip
                childProfiles={childProfiles}
                activeChildId={activeChildId}
                heroCoins={heroCoins}
                points={points}
                showCoins={showCoins}
                onSelectChild={selectChild}
                sendGift={sendGift}
              />
            )}

            {showFilter && <TaskFilterBar taskFilter={taskFilter} onChange={setTaskFilter} />}
          </div>

          {/* Tasks — Kanban-grouped view */}
          <div className="space-y-3.5">
            {filteredTasks.length === 0 ? (
              <div className="bg-white border-2 border-sand border-dashed p-8 rounded-2xl text-center space-y-3">
                <p className="text-xs text-gray-400 font-bold">{t("game.tasks.empty")}</p>
                {taskFilter !== "all" && (
                  <button
                    type="button"
                    onClick={() => setTaskFilter("all")}
                    className="min-h-tap accent-text text-xs font-black underline underline-offset-2"
                  >
                    {t("game.filter.all")}
                  </button>
                )}
              </div>
            ) : (
              TASK_LANES.map(({ key, labelKey, filter }) => {
                const group = filteredTasks
                  .filter(filter)
                  .sort((a, b) => (a.isMandatory === b.isMandatory ? 0 : a.isMandatory ? -1 : 1));
                if (group.length === 0) return null;
                return (
                  <div key={key} className="space-y-2">
                    <div className="flex items-center justify-between px-1">
                      <span className="text-[11px] font-black text-gray-400 uppercase tracking-wider">{t(labelKey)}</span>
                      <span className="text-[10px] font-black text-gray-300">{group.length}</span>
                    </div>
                    {group.map((task) => (
                      <TaskCard
                        key={task.id}
                        task={task}
                        isFocusing={focusTaskId === task.id}
                        elapsedSeconds={elapsedSeconds}
                        onToggleComplete={handleTaskComplete}
                        onStartFocus={handleStartFocus}
                        onStopFocus={handleStopFocus}
                        onRescue={setRescueTaskId}
                        onClearRescue={clearTaskRescue}
                      />
                    ))}
                  </div>
                );
              })
            )}
          </div>
        </div>

        {/* ===== AMBIENT ZONE — gấp gọn vào 1 ngăn mở rộng để màn hình chính giữ gọn 3 khối (PA3) ===== */}
        <div className="bg-[#F6EFE4] rounded-2xl p-3">
          <Collapsible
            summary="Thế giới của con (Thú cưng · Cây · Bảng thành tích)"
            icon={Sparkles}
            tone="quiet"
          >
            <div className="pt-2 space-y-4">
              {activeCompanion && <CompanionCard companion={activeCompanion} />}
              <SeasonBanner />
              <WorldTreeCard treeGrowth={treeGrowth} />
              <StatsGrid stats={stats} />
              <ScoreboardPanel history={history} uiMode={uiMode} />
            </div>
          </Collapsible>
        </div>
      </div>

      {selectedMessage && (
        <LetterModal message={selectedMessage} charName={charName} onClose={() => setSelectedMessage(null)} />
      )}

      {criticalToast && (
        <CriticalToast toast={criticalToast} charName={charName} onClose={() => setCriticalToast(null)} />
      )}

      {/* B1.2 — Thẻ Hỗ trợ: 4 lối gỡ vướng cho việc chưa xong (không phạt). */}
      {rescueTask && (
        <TaskRescueSheet
          task={rescueTask}
          onDefer={(mode, slot) => deferTask(rescueTask.id, mode, slot)}
          onHelp={() => requestTaskHelp(rescueTask.id)}
          onDrop={(reasonId) => dropTask(rescueTask.id, reasonId)}
          onClose={() => setRescueTaskId(null)}
        />
      )}

      {/* D3.1 — Chế độ sổ / không màn hình (overlay toàn màn) */}
      {showFocusSession && <FocusSessionMode onClose={() => setShowFocusSession(false)} />}

      {/* Floating Carrier Pigeon if there are unread messages */}
      {unreadLetters.length > 0 && (
        <button
          onClick={() => handleOpenLetter(unreadLetters[0])}
          className="fixed bottom-24 right-6 w-12 h-12 bg-white border-2 border-amber rounded-full shadow-game-amber flex items-center justify-center z-40 animate-bounce active:scale-95 transition-transform"
          type="button"
          title="Bồ câu đưa thư từ bố mẹ đang đợi con!"
        >
          <Mail size={22} className="text-amber-dark" />
          <span className="absolute -top-1 -right-1 bg-terracotta text-white font-extrabold text-[10px] h-4 w-4 rounded-full flex items-center justify-center border border-white animate-pulse">
            !
          </span>
        </button>
      )}

      <BottomNav />
    </div>
  );
}
