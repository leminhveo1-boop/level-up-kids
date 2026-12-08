/**
 * Cloudflare Workers Cron Jobs (thay thế pg_cron + 3 Supabase Edge Functions):
 * - 0 3 * * *  (10:00 VN): runLifecycleEmails (welcome / day3 / week4 qua Resend)
 * - 0 13 * * * (20:00 VN): runEveningPush (nhắc phụ huynh duyệt điểm, tôn trọng quiet hours 22:00-07:00 VN)
 * - 0 17 * * * (00:00 VN): runExpirePremium (hạ tài khoản hết hạn về 'free')
 * - 0 12 * * 0 (19:00 VN CN): runWeeklyEmails (báo cáo tuần gia đình qua Resend)
 */

import { expirePremiumServer } from "./billing";

const DAY_MS = 24 * 60 * 60 * 1000;
const VIETNAM_TIME_ZONE = "Asia/Ho_Chi_Minh";

export function isNotificationQuietTime(date = new Date()) {
  const hour = Number(
    new Intl.DateTimeFormat("en-GB", {
      timeZone: VIETNAM_TIME_ZONE,
      hour: "2-digit",
      hourCycle: "h23",
    }).format(date)
  );
  return hour >= 22 || hour < 7;
}

function safeJson(raw, fallback = {}) {
  if (!raw) return fallback;
  if (typeof raw === "object") return raw;
  try {
    return JSON.parse(raw);
  } catch {
    return fallback;
  }
}

const sumCompleted = (h) => (Array.isArray(h) ? h.reduce((s, x) => s + (x?.completed || 0), 0) : 0);

function lifecycleShell(appUrl, title, body, cta) {
  return `
<div style="font-family:system-ui,sans-serif;background:#FDFBF7;padding:24px;max-width:520px;margin:0 auto;">
  <h1 style="color:#2E7D32;font-size:20px;margin:0 0 12px;">🌳 ${title}</h1>
  ${body}
  <a href="${appUrl}/dashboard" style="display:inline-block;margin:16px 0 4px;background:#2E7D32;color:#fff;text-decoration:none;font-weight:700;font-size:14px;padding:12px 20px;border-radius:12px;">${cta}</a>
  <p style="color:#bbb;font-size:11px;margin-top:16px;">Level Up Kids · Email tự động</p>
</div>`;
}

function buildLifecycleMail(kind, parentName, kidNames, appUrl) {
  const p = parentName || "bố mẹ";
  if (kind === "welcome") {
    return {
      subject: "🎉 Chào mừng đến Level Up Kids!",
      html: lifecycleShell(
        appUrl,
        "Đã kích hoạt — bắt đầu trong 3 bước",
        `<p style="color:#555;font-size:14px;line-height:1.6;">Chào ${p}, tài khoản đã mở khoá trọn bộ! Để ${kidNames} vào guồng nhanh nhất:</p>
         <ol style="color:#444;font-size:14px;line-height:1.9;padding-left:20px;">
           <li><b>Chọn 1 Lộ Trình 3 tuần</b> đúng tuổi con (app soạn sẵn việc + mẹo).</li>
           <li><b>Giao vài việc</b> — con tick, điểm treo chờ duyệt.</li>
           <li><b>Tối mở app 30 giây</b> duyệt điểm cho con.</li>
         </ol>
         <p style="color:#888;font-size:13px;">Chỉ cần đều đặn 30 giây mỗi tối — phần còn lại app lo.</p>`,
        "Bắt đầu ngay"
      ),
    };
  }
  if (kind === "day3") {
    return {
      subject: `Cần giúp ${kidNames} bắt đầu không?`,
      html: lifecycleShell(
        appUrl,
        "Vài mẹo để con vào guồng",
        `<p style="color:#555;font-size:14px;line-height:1.6;">Chào ${p}, mình thấy ${kidNames} chưa hoàn thành việc nào — chuyện rất bình thường ở mấy ngày đầu. Vài gợi ý nhỏ:</p>
         <ul style="color:#444;font-size:14px;line-height:1.9;padding-left:20px;">
           <li>Bắt đầu bằng <b>1–2 việc thật dễ</b> con chắc chắn làm được (tạo đà thắng đầu tiên).</li>
           <li>Tối cùng con mở app, tick thử 1 việc — cảm giác "lên điểm" là thứ kéo con quay lại.</li>
           <li>Chưa biết giao gì? Mở tab <b>Việc &amp; Quà</b> → chọn 1 <b>Lộ Trình</b> theo tuổi, app giao sẵn.</li>
         </ul>`,
        "Mở app cùng con"
      ),
    };
  }
  if (kind === "week4") {
    return {
      subject: "Chững lại một chút? Hoàn toàn bình thường 🌱",
      html: lifecycleShell(
        appUrl,
        "Gần 8/10 gia đình cũng chững ở tuần 2–3",
        `<p style="color:#555;font-size:14px;line-height:1.6;">Chào ${p}, tuần qua ${kidNames} có vẻ chậm nhịp — và đây là điều <b>gần như nhà nào cũng gặp</b> khi một thói quen đang hình thành.</p>
         <ul style="color:#444;font-size:14px;line-height:1.9;padding-left:20px;">
           <li><b>Rút xuống 1 việc mục tiêu</b> duy nhất trong tuần này — ít mà đều thắng nhiều mà bỏ.</li>
           <li>Bật <b>Tuần Bận</b> nếu bố mẹ đang quá tải: app tự duyệt, không cần mở mỗi tối.</li>
           <li>Gửi con <b>1 lời khen</b> qua Sổ Vàng — công nhận đúng lúc kéo con lại mạnh hơn điểm thưởng.</li>
         </ul>`,
        "Làm lại nhẹ nhàng"
      ),
    };
  }
  return null;
}

export async function runLifecycleEmails(db, env, now = new Date()) {
  const resendKey = env?.RESEND_API_KEY;
  if (!resendKey) return { skipped: "no_resend_key", sent: 0 };

  const from = env.EMAIL_FROM || "Level Up Kids <onboarding@resend.dev>";
  const testOverride = env.EMAIL_TEST_OVERRIDE || "";
  const appUrl = env.APP_URL || "https://level-up-kids.buithelong.workers.dev";
  const nowIso = now.toISOString();

  const { results: parents } = await db
    .prepare(
      `SELECT id, email, display_name, premium_since
       FROM profiles
       WHERE plan = 'premium' AND premium_since IS NOT NULL AND premium_until > ?`
    )
    .bind(nowIso)
    .all();

  const { results: logRows } = await db.prepare("SELECT profile_id, kind FROM lifecycle_log").all();
  const sent = new Set((logRows || []).map((r) => `${r.profile_id}:${r.kind}`));

  let sentCount = 0;
  const failures = [];

  for (const parent of parents || []) {
    const { results: kids } = await db
      .prepare("SELECT id, name FROM children WHERE parent_id = ?")
      .bind(parent.id)
      .all();
    if (!kids || kids.length === 0) continue;

    const daysSince = Math.floor((now.getTime() - new Date(parent.premium_since).getTime()) / DAY_MS);
    const histories = [];
    for (const k of kids) {
      const stRow = await db.prepare("SELECT state FROM game_states WHERE child_id = ?").bind(k.id).first();
      const st = safeJson(stRow?.state, {});
      histories.push(Array.isArray(st.history) ? st.history : []);
    }

    const totalEver = histories.reduce((s, h) => s + sumCompleted(h), 0);
    const lastWeek = histories.reduce((s, h) => s + sumCompleted(h.slice(-7)), 0);

    let kind = null;
    if (daysSince <= 1) kind = "welcome";
    else if (daysSince >= 3 && daysSince <= 6 && totalEver === 0) kind = "day3";
    else if (daysSince >= 26 && daysSince <= 33 && lastWeek < 3) kind = "week4";
    if (!kind || sent.has(`${parent.id}:${kind}`)) continue;

    const kidNames = kids.map((k) => k.name).join(", ");
    const mail = buildLifecycleMail(kind, parent.display_name, kidNames, appUrl);
    if (!mail) continue;

    const to = testOverride || parent.email;
    const res = await fetch("https://api.resend.com/emails", {
      method: "POST",
      headers: { Authorization: `Bearer ${resendKey}`, "Content-Type": "application/json" },
      body: JSON.stringify({ from, to: [to], subject: mail.subject, html: mail.html }),
    });
    if (res.ok) {
      await db
        .prepare("INSERT OR IGNORE INTO lifecycle_log (profile_id, kind, sent_at) VALUES (?, ?, ?)")
        .bind(parent.id, kind, nowIso)
        .run();
      sentCount++;
    } else {
      failures.push(`${to}(${kind}): ${await res.text()}`);
    }
  }

  return { sent: sentCount, failures };
}

function compareLine(fullHistory) {
  const thisWeekDays = fullHistory.slice(-7);
  const lastWeekDays = fullHistory.slice(-14, -7);
  const thisWeek = thisWeekDays.reduce((s, h) => s + (h.completed || 0), 0);
  const lastWeek = lastWeekDays.reduce((s, h) => s + (h.completed || 0), 0);
  if (lastWeekDays.length < 4 || lastWeek === 0) return "";

  const deltaPct = Math.round(((thisWeek - lastWeek) / lastWeek) * 100);
  const text =
    deltaPct > 0
      ? `📈 Tuần này hoàn thành <b>${thisWeek}</b> việc — <b>nhiều hơn ${deltaPct}%</b> so với tuần trước!`
      : deltaPct < 0
      ? `🌱 Tuần này ${thisWeek} việc — chậm hơn tuần trước một nhịp, tuần mới là cơ hội bứt phá.`
      : `💪 Giữ vững phong độ như tuần trước — đều đặn chính là siêu năng lực.`;
  return `<p style="margin:0 0 10px;padding:8px 12px;background:${deltaPct > 0 ? "#E8F5E9" : "#FFF8E1"};border-radius:10px;color:#333;font-size:13px;">${text}</p>`;
}

function childSection(name, state) {
  const fullHistory = Array.isArray(state.history) ? state.history : [];
  const history = fullHistory.slice(-7);
  const days = history.length;
  const done = history.reduce((s, h) => s + (h.completed || 0), 0);
  const total = history.reduce((s, h) => s + (h.total || 0), 0);
  const rate = total > 0 ? Math.round((done / total) * 100) : 0;
  const streak = state.streak ?? 0;
  const trust = state.trustScore ?? 0;
  const graduated = Array.isArray(state.graduatedHabits) ? state.graduatedHabits.length : 0;
  const journey = state.journey || null;

  const bars = history
    .map((h) => {
      const pct = h.total ? Math.round((h.completed / h.total) * 100) : 0;
      const height = Math.max(6, Math.round(pct * 0.5));
      return `<td style="vertical-align:bottom;text-align:center;padding:0 3px;">
        <div style="font-size:10px;color:#666;">${h.completed}</div>
        <div style="width:22px;height:${height}px;background:#4CAF50;border-radius:4px 4px 0 0;margin:0 auto;"></div>
        <div style="font-size:9px;color:#999;">${String(h.date || "").split("/").slice(0, 2).join("/")}</div>
      </td>`;
    })
    .join("");

  const journeyLine = journey?.title
    ? `<p style="margin:0 0 10px;color:#555;font-size:13px;">🛤️ Lộ trình <b>${journey.icon || ""} ${journey.title}</b> — tuần ${(journey.stage ?? 0) + 1}/3, đạt <b>${journey.stageSuccessDays ?? 0}/${journey.dayInStage ?? 0}</b> ngày tuần này.</p>`
    : "";

  return `
  <div style="background:#fff;border:1px solid #E4DCCF;border-radius:14px;padding:18px;margin:14px 0;">
    <h2 style="margin:0 0 6px;color:#1B5E20;font-size:17px;">🦸 ${name}</h2>
    ${compareLine(fullHistory)}
    <p style="margin:0 0 10px;color:#555;font-size:13px;">
      ${days} ngày ghi nhận · hoàn thành <b>${done}/${total}</b> nhiệm vụ (${rate}%) ·
      🔥 streak <b>${streak}</b> · 🤝 uy tín <b>${trust}/100</b>${graduated ? ` · 🎓 <b>${graduated}</b> thói quen đã thành bản năng` : ""}
    </p>
    ${journeyLine}
    ${history.length ? `<table style="border-collapse:collapse;"><tr>${bars}</tr></table>` : `<p style="color:#999;font-size:12px;">Chưa đủ dữ liệu tuần này.</p>`}
  </div>`;
}

export async function runWeeklyEmails(db, env, now = new Date()) {
  const resendKey = env?.RESEND_API_KEY;
  if (!resendKey) return { skipped: "no_resend_key", sent: 0 };

  const from = env.EMAIL_FROM || "Level Up Kids <onboarding@resend.dev>";
  const testOverride = env.EMAIL_TEST_OVERRIDE || "";
  const nowIso = now.toISOString();

  const { results: parents } = await db
    .prepare("SELECT id, email, display_name FROM profiles WHERE plan = 'premium' AND premium_until > ?")
    .bind(nowIso)
    .all();

  let sentCount = 0;
  const failures = [];

  for (const parent of parents || []) {
    const { results: kids } = await db
      .prepare("SELECT id, name FROM children WHERE parent_id = ?")
      .bind(parent.id)
      .all();
    if (!kids || kids.length === 0) continue;

    const sections = [];
    for (const k of kids) {
      const stRow = await db.prepare("SELECT state FROM game_states WHERE child_id = ?").bind(k.id).first();
      sections.push(childSection(k.name, safeJson(stRow?.state, {})));
    }

    const html = `
    <div style="font-family:system-ui,sans-serif;background:#FDFBF7;padding:24px;max-width:560px;margin:0 auto;">
      <h1 style="color:#2E7D32;font-size:20px;">🌳 Báo cáo tuần — Level Up Kids</h1>
      <p style="color:#555;font-size:14px;">Chào ${parent.display_name || "bố mẹ"}, đây là hành trình tuần qua của các anh hùng nhí nhà mình:</p>
      ${sections.join("")}
      <p style="color:#888;font-size:12px;">💡 Mẹo tuần này: một lời khen đúng lúc đáng giá hơn mọi điểm thưởng — mở app, tab Tuần, mục Sổ Vàng để gửi lời khen soạn sẵn cho con nhé.</p>
      <p style="color:#bbb;font-size:11px;">Level Up Kids · Email tự động hằng tuần</p>
    </div>`;

    const to = testOverride || parent.email;
    const res = await fetch("https://api.resend.com/emails", {
      method: "POST",
      headers: { Authorization: `Bearer ${resendKey}`, "Content-Type": "application/json" },
      body: JSON.stringify({
        from,
        to: [to],
        subject: `🌳 Tuần qua của ${kids.map((k) => k.name).join(", ")}`,
        html,
      }),
    });

    if (res.ok) sentCount++;
    else failures.push(`${to}: ${await res.text()}`);
  }

  return { sent: sentCount, failures };
}

export async function runEveningPush(db, env, now = new Date()) {
  if (isNotificationQuietTime(now)) {
    return { skipped: "quiet_hours", sent: 0 };
  }
  const pub = env?.NEXT_PUBLIC_VAPID_PUBLIC_KEY || env?.VAPID_PUBLIC_KEY;
  const priv = env?.VAPID_PRIVATE_KEY;
  if (!pub || !priv) return { skipped: "no_vapid_keys", sent: 0 };

  const webpushMod = await import("web-push");
  const webpush = webpushMod.default || webpushMod;
  webpush.setVapidDetails(env.VAPID_SUBJECT || "mailto:hello@levelupkids.vn", pub, priv);

  const { results: rows } = await db
    .prepare(
      `SELECT gs.child_id, gs.state, c.name AS child_name, c.parent_id
       FROM game_states gs
       JOIN children c ON c.id = gs.child_id`
    )
    .all();

  let sent = 0;
  const staleIds = [];

  for (const row of rows || []) {
    const st = safeJson(row.state, {});
    const tasks = Array.isArray(st.tasks) ? st.tasks : [];
    const pending = tasks.filter((t) => t?.approval === "pending").length;
    if (pending === 0) continue;

    const { results: subs } = await db
      .prepare("SELECT id, endpoint, p256dh, auth FROM push_subscriptions WHERE user_id = ? AND audience = 'parent'")
      .bind(row.parent_id)
      .all();

    const payload = JSON.stringify({
      title: `⏳ ${row.child_name} có ${pending} nhiệm vụ chờ duyệt`,
      body: "Chỉ 30 giây thôi — vào duyệt điểm cho con nhé! ✅",
      url: "/parent",
      tag: `approve_${row.child_id}`,
    });

    for (const sub of subs || []) {
      try {
        await webpush.sendNotification({ endpoint: sub.endpoint, keys: { p256dh: sub.p256dh, auth: sub.auth } }, payload);
        sent++;
      } catch (err) {
        if (err?.statusCode === 404 || err?.statusCode === 410) {
          staleIds.push(sub.id);
        }
      }
    }
  }

  for (const sid of staleIds) {
    await db.prepare("DELETE FROM push_subscriptions WHERE id = ?").bind(sid).run();
  }

  return { sent, cleaned: staleIds.length };
}

export async function runExpirePremium(db, now = new Date()) {
  const expired = await expirePremiumServer(db, now);
  return { expired };
}
