"use client";

import React from "react";
import { Star, Coins } from "lucide-react";
import { stripEmoji } from "@/lib/text";

/** 🎯 Goal gradient — ưu tiên quà Xu 🪙 khi Quỹ tiêu vặt bật, fallback sang quà Điểm ⭐ gần nhất. */
export default function GoalBar({ rewards, heroCoins = 0, points = 0, showCoins = true }) {
  const goal = React.useMemo(() => {
    const list = rewards || [];
    if (showCoins) {
      const coinCandidates = list
        .filter((r) => r.currency === "heroCoins" && r.type === "perk" && r.cost > heroCoins)
        .sort((a, b) => a.cost - b.cost);
      if (coinCandidates[0]) return { item: coinCandidates[0], currency: "heroCoins", current: heroCoins };
    }
    const pointCandidates = list
      .filter((r) => (r.currency || "points") === "points" && r.cost > points)
      .sort((a, b) => a.cost - b.cost);
    if (pointCandidates[0]) return { item: pointCandidates[0], currency: "points", current: points };
    return null;
  }, [rewards, heroCoins, points, showCoins]);

  if (!goal) return null;

  const pct = Math.round((goal.current / Math.max(1, goal.item.cost)) * 100);
  const goalTitle = stripEmoji(goal.item.title);
  const isCoin = goal.currency === "heroCoins";

  return (
    <div className="w-full bg-white border border-sand p-3 rounded-2xl shadow-game-flat space-y-2">
      <div className="flex items-center justify-between gap-2">
        <p className="text-scale-2xs font-black text-forest-dark min-w-0 leading-snug line-clamp-2">{goalTitle}</p>
        <span className="flex items-center gap-1 text-scale-2xs font-black text-amber-dark flex-shrink-0">
          {goal.current}/{goal.item.cost}
          {isCoin ? <Coins size={12} className="text-coin" fill="currentColor" /> : <Star size={12} className="text-amber" fill="currentColor" />}
        </span>
      </div>
      <div className="h-2.5 bg-sand rounded-full overflow-hidden">
        <div
          className="h-full bg-amber rounded-full transition-all duration-500"
          style={{ width: `${Math.min(100, pct)}%` }}
        />
      </div>
    </div>
  );
}
