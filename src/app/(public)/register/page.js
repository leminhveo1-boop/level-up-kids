"use client";

import React, { useState } from "react";
import { useRouter } from "next/navigation";
import { useAuth } from "@/context/AuthContext";
import { track } from "@/lib/analytics";
import { getExperienceBrand } from "@/lib/experience";

const CLASSES = [
  {
    id: "Warrior",
    title: "Chiến Binh Quả Cảm ⚔️",
    description: "Vượt qua thử thách rèn luyện thể chất, dũng mãnh và kỷ luật cực cao.",
    baseStats: { strength: 14, intellect: 9, discipline: 11, creative: 8, help: 8 },
    emoji: "🛡️",
    color: "border-terracotta bg-rose-50 text-terracotta",
    accent: "bg-terracotta",
  },
  {
    id: "Mage",
    title: "Pháp Sư Trí Tuệ 🧠",
    description: "Đam mê đọc sách, khám phá kiến thức mới, sáng tạo không ngừng.",
    baseStats: { strength: 8, intellect: 14, discipline: 9, creative: 11, help: 8 },
    emoji: "🔮",
    color: "border-sky bg-blue-50 text-sky",
    accent: "bg-sky",
  },
  {
    id: "Druid",
    title: "Thần Cây Bảo Vệ 🌳",
    description: "Luôn giúp đỡ mọi người xung quanh, hiền hòa, yêu thiên nhiên.",
    baseStats: { strength: 9, intellect: 8, discipline: 10, creative: 9, help: 14 },
    emoji: "🌱",
    color: "border-forest bg-green-50 text-forest",
    accent: "bg-forest-medium",
  },
];

export default function RegisterPage() {
  const router = useRouter();
  const { authLoaded, isPaid, createChild, childLimit, childProfiles } = useAuth();

  // Paid-only: creating a real child requires premium — send prospects to the paywall
  React.useEffect(() => {
    if (authLoaded && !isPaid) router.replace("/premium");
  }, [authLoaded, isPaid, router]);

  const [nameInput, setNameInput] = useState("");
  const [selectedClass, setSelectedClass] = useState("Warrior");
  const [ageGroup, setAgeGroup] = useState("kid"); // kid 6-11 | teen 12+
  const [birthYear, setBirthYear] = useState(""); // §13: hỏi ngay lúc tạo hồ sơ để mở đúng hệ quả & ageBand
  const [busy, setBusy] = useState(false);
  const [errorMessage, setErrorMessage] = useState("");
  const experienceBrand = getExperienceBrand(ageGroup);
  const currentYear = new Date().getFullYear();

  const handleSelectBirthYear = (raw) => {
    setBirthYear(raw);
    const yr = parseInt(raw, 10);
    if (Number.isInteger(yr)) {
      setAgeGroup(currentYear - yr >= 12 ? "teen" : "kid");
    }
  };

  const handleStartAdventure = async () => {
    if (!nameInput.trim()) {
      setErrorMessage("Vui lòng nhập tên Anh Hùng của con nhé!");
      return;
    }
    setBusy(true);
    setErrorMessage("");

    const res = await createChild(nameInput.trim(), selectedClass, ageGroup);
    setBusy(false);

    if (!res.success) {
      if (res.error === "CHILD_LIMIT_REACHED") {
        setErrorMessage(
          `Gói hiện tại chỉ tạo được ${childLimit} hồ sơ con (đang có ${childProfiles.length}). Nâng cấp Premium để thêm bé nhé! 👑`
        );
      } else if (res.error === "PREMIUM_REQUIRED") {
        router.push("/premium");
      } else {
        setErrorMessage(res.error || "Có lỗi xảy ra, vui lòng thử lại!");
      }
      return;
    }

    // Truyền birthYear tạm cho GameState.js nạp ngay vào state mới của con (không cần migration DB).
    const parsedYear = parseInt(birthYear, 10);
    if (res.child?.id && Number.isInteger(parsedYear)) {
      try {
        localStorage.setItem(`luk_pending_birthyear_${res.child.id}`, String(parsedYear));
      } catch {
        /* storage unavailable */
      }
    }

    track("child_created", { char_class: selectedClass, has_birth_year: Number.isInteger(parsedYear) });
    router.push("/setup");
  };

  return (
    <div className="flex flex-col flex-grow p-6 relative">
      <div className="absolute top-0 right-0 w-32 h-32 bg-forest-accent opacity-20 rounded-full blur-2xl -z-10"></div>

      {/* Back button */}
      <button
        onClick={() => router.push("/family")}
        className="self-start text-xs font-bold text-gray-500 hover:text-forest-dark uppercase tracking-wider mb-4 flex items-center gap-1"
      >
        ⬅️ Quay lại
      </button>

      {/* Header */}
      <div className="text-center space-y-1.5 mb-6">
        <h2 className="text-2xl font-black text-forest tracking-tight">Tạo hồ sơ {experienceBrand.name}</h2>
        <p className="text-xs font-medium text-gray-500">
          {ageGroup === "teen"
            ? "Không gian tự định hướng dành cho tuổi 12+"
            : "Hành trình xây thói quen và trách nhiệm cho tuổi 6–11"}
        </p>
      </div>

      {/* Name Input Card */}
      <div className="bg-white border-2 border-sand p-4 rounded-2xl shadow-game-flat space-y-3 mb-4">
        <label className="block text-xs font-black text-forest-dark">Tên của con</label>
        <input
          type="text"
          value={nameInput}
          onChange={(e) => setNameInput(e.target.value)}
          placeholder="Nhập tên của con..."
          className="w-full bg-sand-light border-2 border-sand rounded-xl px-4 py-3 text-base font-bold text-forest-dark focus:outline-none focus:border-forest transition-colors"
          maxLength={18}
        />
      </div>

      {/* Age + UI mode (kid vs teen aesthetics) */}
      <div className="bg-white border-2 border-sand p-4 rounded-2xl shadow-game-flat space-y-3 mb-6">
        <div className="space-y-1.5">
          <label htmlFor="child-age-select" className="block text-xs font-black text-forest-dark">
            Tuổi của con (giúp chọn đúng nhiệm vụ &amp; giao diện)
          </label>
          <select
            id="child-age-select"
            value={birthYear}
            onChange={(e) => handleSelectBirthYear(e.target.value)}
            className="w-full min-h-tap bg-sand-light border-2 border-sand rounded-xl px-3 py-2.5 text-sm font-bold text-forest-dark focus:outline-none focus:border-forest"
          >
            <option value="">— Chọn tuổi của con (khuyên dùng) —</option>
            {Array.from({ length: 13 }, (_, i) => i + 4).map((age) => {
              const yr = currentYear - age;
              return (
                <option key={yr} value={yr}>
                  {age} tuổi (sinh năm {yr})
                </option>
              );
            })}
          </select>
        </div>

        <label className="block text-xs font-black text-forest-dark uppercase tracking-wider">Nhóm Tuổi (chọn giao diện phù hợp)</label>
        <div className="grid grid-cols-2 gap-2">
          <button
            type="button"
            onClick={() => setAgeGroup("kid")}
            className={`min-h-tap p-3 rounded-xl border-2 text-center transition-all ${
              ageGroup === "kid" ? "border-forest bg-forest-light/20" : "border-sand"
            }`}
          >
            <p className="text-sm font-black text-forest-dark">Level Up Kids</p>
            <p className="text-[10px] text-gray-400 font-bold">6–11 tuổi · Xây thói quen qua trải nghiệm vui</p>
          </button>
          <button
            type="button"
            onClick={() => setAgeGroup("teen")}
            className={`min-h-tap p-3 rounded-xl border-2 text-center transition-all ${
              ageGroup === "teen" ? "border-forest bg-forest-light/20" : "border-sand"
            }`}
          >
            <p className="text-sm font-black text-forest-dark">Level Up Teens</p>
            <p className="text-[10px] text-gray-400 font-bold">12+ tuổi · Tự định hướng, bố mẹ hỗ trợ</p>
          </button>
        </div>
      </div>

      {/* Class Selection */}
      <div className="space-y-4 flex-grow">
        <label className="block text-xs font-black text-forest-dark">
          {ageGroup === "teen" ? "Chọn phong cách phát triển" : "Chọn lớp nhân vật"}
        </label>

        <div className="space-y-3">
          {CLASSES.map((c) => {
            const isSelected = selectedClass === c.id;
            return (
              <button
                key={c.id}
                onClick={() => setSelectedClass(c.id)}
                className={`w-full text-left bg-white border-2 rounded-2xl p-4 flex items-start gap-4 transition-all duration-100 ${
                  isSelected
                    ? "border-forest shadow-game-forest translate-y-[-2px]"
                    : "border-sand shadow-game-flat hover:border-sand-dark"
                }`}
              >
                {/* Class Avatar */}
                <div className={`w-12 h-12 rounded-xl flex items-center justify-center text-2xl border-2 ${
                  isSelected ? "bg-sand" : "bg-sand-light"
                }`}>
                  {c.emoji}
                </div>

                {/* Class Details */}
                <div className="flex-grow space-y-1">
                  <h3 className="text-sm font-extrabold text-forest-dark">{c.title}</h3>
                  <p className="text-[11px] text-gray-500 leading-normal">{c.description}</p>

                  {/* Stats previews */}
                  <div className="flex flex-wrap gap-2 pt-1.5">
                    {Object.entries(c.baseStats).map(([key, val]) => {
                      let statLabel = "";
                      if (key === "strength") statLabel = "❤️ Thể lực";
                      if (key === "intellect") statLabel = "🧠 Trí tuệ";
                      if (key === "discipline") statLabel = "⚡ Kỷ luật";
                      if (key === "creative") statLabel = "🎨 Sáng tạo";
                      if (key === "help") statLabel = "🤝 Giúp đỡ";

                      // Highlight key stat of class
                      const isMainStat = (key === "strength" && c.id === "Warrior") ||
                                       (key === "intellect" && c.id === "Mage") ||
                                       (key === "help" && c.id === "Druid");

                      return (
                        <span
                          key={key}
                          className={`text-[11px] font-bold px-2 py-0.5 rounded-full border ${
                            isMainStat
                              ? "bg-amber-light border-amber text-amber"
                              : "bg-sand-light border-sand text-gray-500"
                          }`}
                        >
                          {statLabel}: {val}
                        </span>
                      );
                    })}
                  </div>
                </div>
              </button>
            );
          })}
        </div>
      </div>

      {/* Launch Action */}
      <div className="mt-8 pb-4 space-y-3">
        {errorMessage && (
          <p className="text-[11px] font-bold text-terracotta text-center bg-rose-50 border border-red-100 rounded-xl p-2.5">
            ⚠️ {errorMessage}
          </p>
        )}
        <button
          onClick={handleStartAdventure}
          disabled={busy}
          className={`w-full font-extrabold text-base py-4 px-6 rounded-2xl border-2 btn-game-transition ${
            busy
              ? "bg-gray-100 border-sand text-gray-400"
              : "bg-forest text-sand-light border-forest shadow-game-forest active:shadow-game-pressed"
          }`}
        >
          {busy ? "Đang tạo..." : ageGroup === "teen" ? "Bắt đầu Level Up Teens" : "Bắt đầu Level Up Kids"}
        </button>
      </div>
    </div>
  );
}
