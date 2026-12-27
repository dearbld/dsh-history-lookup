"use strict";
// 本窗回查·排版与账行：纯函数，测题直测。
const { createHash } = require("node:crypto");

const SURFACE_ZH = Object.freeze({ current: "在上下文", shadowed: "已压出", "log-only": "只在日志" });
const TIME_FMT = new Intl.DateTimeFormat("en-CA", {
	timeZone: "Asia/Shanghai",
	month: "2-digit",
	day: "2-digit",
	hour: "2-digit",
	minute: "2-digit",
	second: "2-digit",
	hourCycle: "h23",
});
const QUERY_SHOW = 60;

/** 会话标签：会话号整串 sha256 前 8 位。 */
function sessionTag(session) {
	const id = session?.id;
	return typeof id === "string" && id.length > 0 ? createHash("sha256").update(id).digest("hex").slice(0, 8) : "-";
}

/**
 * 与宿主同口径（dsh-session-query src/filters.ts:105–117 compileSessionTextFilter）：
 * 去首尾空白、按空白切段、逐段转义、段间 \s+，不分大小写；全空白回 null。
 * 宿主拿它筛事件，本包拿它在命中事件里定位摘录。
 */
function compileMatcher(text) {
	const trimmed = typeof text === "string" ? text.trim() : "";
	if (trimmed.length === 0) return null;
	const pattern = trimmed
		.split(/\s+/u)
		.map((part) => part.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&"))
		.join("\\s+");
	return new RegExp(pattern, "iu");
}

/** 北京时间 MM-DD HH:mm:ss。 */
function fmtTime(ms) {
	if (typeof ms !== "number" || !Number.isFinite(ms)) return "?";
	const p = Object.fromEntries(TIME_FMT.formatToParts(new Date(ms)).map((x) => [x.type, x.value]));
	return `${p.month}-${p.day} ${p.hour}:${p.minute}:${p.second}`;
}

/** 摘录里把换行记成「⏎」、连续空白压成一个，免得一条摘录撑出多行。 */
function flat(s) {
	return s.replace(/\r?\n/gu, "⏎").replace(/\s{2,}/gu, " ");
}

/** 切点落在代理对中间时往外挪一位，不劈字。 */
function cutStart(s, i) {
	if (i > 0 && i < s.length) {
		const c = s.charCodeAt(i);
		if (c >= 0xdc00 && c <= 0xdfff) return i - 1;
	}
	return i;
}
function cutEnd(s, i) {
	if (i > 0 && i < s.length) {
		const c = s.charCodeAt(i - 1);
		if (c >= 0xd800 && c <= 0xdbff) return i + 1;
	}
	return i;
}

/** 命中处前后各 snip 字，命中段用【】标出；定位不到时给开头 2×snip 字。 */
function snippet(text, rx, snip) {
	const s = typeof text === "string" ? text : "";
	const m = rx ? rx.exec(s) : null;
	if (m === null) {
		const end = cutEnd(s, Math.min(s.length, snip * 2));
		return flat(s.slice(0, end)) + (end < s.length ? "…" : "");
	}
	const start = cutStart(s, Math.max(0, m.index - snip));
	const stop = m.index + m[0].length;
	const end = cutEnd(s, Math.min(s.length, stop + snip));
	return (start > 0 ? "…" : "") + flat(s.slice(start, m.index)) + "【" + flat(m[0]) + "】" + flat(s.slice(stop, end)) + (end < s.length ? "…" : "");
}

function showQuery(query) {
	const t = typeof query === "string" ? query.trim() : "";
	return t.length > QUERY_SHOW ? `${t.slice(0, QUERY_SHOW)}…` : t;
}

/**
 * 排版搜索结果。取舍由调用方做好：shown 是要列的几条（新的在前），total 是命中总数。
 * shown 各项是宿主 filterEvents 的文档（seq、time、type、surface、text）。
 */
function formatSearch({ query, total, shown, upto, onlyCompacted, rx, snip }) {
	const scope = [upto === undefined ? "全窗" : `seq ≤ ${upto}`, onlyCompacted ? "只查已压出" : null].filter(Boolean).join("，");
	const q = showQuery(query);
	if (total === 0) return `本窗回查「${q}」：没有命中（${scope}）。按连续字面查：换更短的词、编号或路径片段再试。`;
	const lines = [`本窗回查「${q}」：命中 ${total} 条（${scope}）；列最新 ${shown.length} 条，新的在前。`];
	for (const d of shown) lines.push(`- seq ${d.seq} | ${fmtTime(d.time)} | ${d.type} | ${SURFACE_ZH[d.surface] ?? d.surface} | ${snippet(d.text, rx, snip)}`);
	if (total > shown.length && shown.length > 0) lines.push(`另有 ${total - shown.length} 条更早的命中：带 seq_to=${shown[shown.length - 1].seq - 1} 再查。`);
	lines.push("读原文：history_read seq=<上面的 seq>（可带 before、after 各至多 5）。");
	return lines.join("\n");
}

/** 排版读到的原事件。window 是宿主 readEvent 的返回（target、events、startSeq、endSeq）。 */
function formatRead(window) {
	const target = window?.target;
	if (!target || typeof target !== "object") return "本窗回查：没读到这条事件。";
	const lines = [`本窗 seq ${target.seq} 原事件（${target.type}，${fmtTime(target.time)}）：`, "```json", JSON.stringify(target, null, 2), "```"];
	const near = Array.isArray(window.events) ? window.events.filter((e) => e && e.seq !== target.seq) : [];
	if (near.length > 0) {
		lines.push("", "前后（只列类型与时刻；要全文按 seq 再读）：");
		for (const e of near) lines.push(`- seq ${e.seq} | ${fmtTime(e.time)} | ${e.type}`);
	}
	return lines.join("\n");
}

/** 账行：`history-lookup: k=v …`；跳过 undefined，值里的空白换成「_」。不写查询原文。 */
function logLine(fields) {
	return `history-lookup: ${Object.entries(fields)
		.filter(([, v]) => v !== undefined)
		.map(([k, v]) => `${k}=${String(v).replace(/\s+/gu, "_")}`)
		.join(" ")}`;
}

module.exports = { SURFACE_ZH, sessionTag, compileMatcher, fmtTime, snippet, formatSearch, formatRead, logLine };
