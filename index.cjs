"use strict";
// dsh-history-lookup：本窗回查。压缩后按字面在本窗早先事件里找回原话、路径、编号、数值，再按 seq 读原事件。
// 只查调用方自己这一窗（exec.agent.session），只用宿主 ctx.sessionQuery 的 filterEvents、readEvent：不建索引、不导入 node:sqlite。
// 缺省 off：旗 ~/.dsh/flags/history-lookup 写 mode=on 才办；off 时两个工具照样在册、回「未开」（不按旗增删工具，免得打断各窗缓存）。
const { performance } = require("node:perf_hooks");
const flag = require("./flag.cjs");
const present = require("./present.cjs");
const { version: VERSION } = require("./package.json");

const OFF_ENV = "DSH_HISTORY_LOOKUP_OFF";
const SECTION = "tool:dsh-history-lookup";
/** 官方 session-query 指引节序是 TOOL_SESSION_QUERY 2300（dsh-system-prompt lib/index.js:31）；本节紧随其后。 */
const FALLBACK_ORDER = 2301;
const PROMPT_TEXT = "压缩后要核原话、路径、编号、数值时，先用 history_search 按字面查本窗早先事件，再用 history_read 读原文；只查本窗。";
const OFF_TEXT = "本窗回查未开（旗 ~/.dsh/flags/history-lookup 未写 mode=on）。";
const DEFAULT_LIMIT = 10;
const MAX_QUERY_CHARS = 200;
const MAX_WINDOW = 5;

const SEARCH_DESC =
	"本窗回查·搜：按字面在本窗早先事件里找原话、路径、编号、数值，压缩掉的也查得到；中英文都行，不分大小写。"
	+ "只查本窗，范围总截到本步之前。命中按新到旧列 seq、时刻、类型与命中处摘录；要原文再用 history_read。";
const READ_DESC = "本窗回查·读：按 seq 读本窗一条原事件的完整内容（JSON），可带前后各至多 5 条的类型与时刻。只读本窗。";

const TEXT_OUTPUT = {
	schema: { type: "object", additionalProperties: true, properties: { ok: { type: "boolean" }, text: { type: "string" } }, required: ["ok", "text"] },
	render: (_args, value) => [{ type: "text", text: value && typeof value.text === "string" ? value.text : JSON.stringify(value) }],
};

const SEARCH_PARAMS = {
	type: "object",
	properties: {
		text: { type: "string", description: "要找的字面原文（中英文都行，不分大小写，空白宽松；至多 200 字）" },
		seq_from: { type: "number", description: "只查 seq 不小于此值的事件（整数，可省）" },
		seq_to: { type: "number", description: "只查 seq 不大于此值的事件（整数，可省；总会截到本步之前）" },
		only_compacted: { type: "boolean", description: "true＝只查已压出上下文的事件" },
		limit: { type: "number", description: "列几条，缺省 10、至多 30" },
	},
	required: ["text"],
};

const READ_PARAMS = {
	type: "object",
	properties: {
		seq: { type: "number", description: "要读的事件 seq（取自 history_search 的结果）" },
		before: { type: "number", description: "前面带几条（只列类型与时刻），0–5" },
		after: { type: "number", description: "后面带几条（只列类型与时刻），0–5" },
	},
	required: ["seq"],
};

class ArgError extends Error {}
/** 取不到本步边界：不查，不退成全窗（v0.1.1）。 */
class BoundError extends Error {}

/** 可省的整数参数：省略回 undefined；不是范围内整数就报参数错。 */
function intArg(name, value, { min = 0, max = Number.MAX_SAFE_INTEGER } = {}) {
	if (value === undefined || value === null) return undefined;
	if (typeof value !== "number" || !Number.isInteger(value) || value < min || value > max)
		throw new ArgError(`${name} 要 ${min} 到 ${max === Number.MAX_SAFE_INTEGER ? "任意大" : max} 的整数`);
	return value;
}

/** 宿主 filterEvents 的过滤条件：数组内 AND（dsh-session-query src/types.ts:212–221）。 */
function buildFilters(text, from, upto, onlyCompacted) {
	const filters = [{ kind: "text", text }];
	if (from !== undefined || upto !== undefined)
		filters.push({ kind: "seq", ...(from !== undefined ? { from } : {}), ...(upto !== undefined ? { to: upto } : {}) });
	if (onlyCompacted) filters.push({ kind: "surface", values: ["shadowed", "log-only"] });
	return filters;
}

function errText(error) {
	return String(error?.message ?? error).replace(/\s+/gu, " ").slice(0, 160);
}

async function setup(ctx, { flagFile = flag.FLAG_PATH, clock = () => performance.now(), emit = (line) => process.stderr.write(`${line}\n`) } = {}) {
	const logger = ctx.logger("history-lookup");
	if (process.env[OFF_ENV] === "1") {
		logger.info(`[history-lookup] ${OFF_ENV}=1：整包关，不注册工具也不注册节`);
		return;
	}
	if (process.env[OFF_ENV] !== undefined) logger.warn(`[history-lookup] ${OFF_ENV} 只认字符串 1，其余值按未设处理`);
	const warned = new Set();
	const warnOnce = (key, message) => {
		if (warned.has(key)) return;
		warned.add(key);
		logger.warn(`[history-lookup] ${message}`);
	};
	const flags = flag.createReader({ file: flagFile, warn: (key) => warnOnce(`flag:${key}`, `旗 ${flagFile}：${key}，该项按缺省`) });
	const readFlags = () => {
		try {
			return flags.read();
		} catch {
			return flag.DEFAULTS;
		}
	};

	let order = FALLBACK_ORDER;
	try {
		const base = ctx.systemPrompt.getSectionOrder?.("TOOL_SESSION_QUERY");
		if (Number.isFinite(base)) order = base + 1;
	} catch {
		order = FALLBACK_ORDER;
	}
	ctx.systemPrompt.section({ name: SECTION, order, interpolate: false, text: PROMPT_TEXT });

	/** 调用方＝本窗：会话号取 exec.agent.session.id（同官方 dsh-tool-session-query workspace-access.ts:55–68），不收 session_id 参数。 */
	const callerOf = (exec) => {
		const session = exec?.agent?.session;
		if (!session || typeof session.id !== "string" || session.id.length === 0) return null;
		let last = null;
		try {
			last = ctx.agents.turnBoundaryOf(session)?.lastStepStartSeq ?? null;
		} catch {
			last = null;
		}
		return { id: session.id, tag: present.sessionTag(session), lastStepStartSeq: Number.isInteger(last) ? last : null };
	};

	async function search(args, exec) {
		const t0 = clock();
		const f = readFlags();
		const caller = callerOf(exec);
		const base = { sess: caller?.tag ?? "-", op: "search", mode: f.mode };
		const done = (fields, result) => {
			emit(present.logLine({ ...base, ...fields, ms: Math.round(clock() - t0) }));
			return result;
		};
		if (f.mode !== "on") return done({}, { ok: false, text: OFF_TEXT });
		try {
			if (caller === null) throw new Error("本窗回查只在智能体会话里可用（缺 exec.agent.session）");
			const query = typeof args?.text === "string" ? args.text : "";
			const rx = present.compileMatcher(query);
			if (rx === null) throw new ArgError("text 必填，且不能全是空白");
			const qlen = query.trim().length;
			if (qlen > MAX_QUERY_CHARS) throw new ArgError(`text 至多 ${MAX_QUERY_CHARS} 字`);
			const from = intArg("seq_from", args?.seq_from);
			let upto = intArg("seq_to", args?.seq_to);
			const limit = intArg("limit", args?.limit, { min: 1, max: f.max_limit }) ?? Math.min(DEFAULT_LIMIT, f.max_limit);
			const onlyCompacted = args?.only_compacted === true;
			// 截到本步之前（同官方 operations.ts:128–132），免得查到本次调用自己的参数。
			// 取不到本步边界（turnBoundaryOf 抛错，或 lastStepStartSeq 为空、不是整数）就不查：官方抛错即报错、为空截成 -1，都不退成全窗。
			if (caller.lastStepStartSeq === null) throw new BoundError("取不到本步边界，本次不查（免得查到本次调用自己的参数）");
			upto = Math.min(upto ?? Number.MAX_SAFE_INTEGER, caller.lastStepStartSeq - 1);
			const fields = { qlen, upto: upto ?? "-", only: onlyCompacted ? 1 : 0 };
			const empty = (upto !== undefined && upto < 0) || (from !== undefined && upto !== undefined && from > upto);
			const docs = empty ? [] : await ctx.sessionQuery.filterEvents(caller.id, buildFilters(query, from, upto, onlyCompacted));
			const list = Array.isArray(docs) ? docs : [];
			// 宿主按 seq 升序返回全部命中（src/index.ts:288–297），不封顶；本包取最新 limit 条，新的在前
			const shown = list.slice(-limit).reverse();
			const text = present.formatSearch({ query, total: list.length, shown, upto, onlyCompacted, rx, snip: f.snip });
			return done({ ...fields, hits: list.length, shown: shown.length }, { ok: true, text, hits: list.length });
		} catch (error) {
			if (error instanceof ArgError) return done({ err: "arg" }, { ok: false, text: `❌ 参数不对：${error.message}` });
			if (error instanceof BoundError) return done({ err: "bound" }, { ok: false, text: `❌ 本窗回查出错：${error.message}` });
			return done({ err: 1 }, { ok: false, text: `❌ 本窗回查出错：${errText(error)}` });
		}
	}

	async function read(args, exec) {
		const t0 = clock();
		const f = readFlags();
		const caller = callerOf(exec);
		const base = { sess: caller?.tag ?? "-", op: "read", mode: f.mode };
		const done = (fields, result) => {
			emit(present.logLine({ ...base, ...fields, ms: Math.round(clock() - t0) }));
			return result;
		};
		if (f.mode !== "on") return done({}, { ok: false, text: OFF_TEXT });
		try {
			if (caller === null) throw new Error("本窗回查只在智能体会话里可用（缺 exec.agent.session）");
			const seq = intArg("seq", args?.seq);
			if (seq === undefined) throw new ArgError("seq 必填（取自 history_search 的结果）");
			const before = intArg("before", args?.before, { max: MAX_WINDOW }) ?? 0;
			const after = intArg("after", args?.after, { max: MAX_WINDOW }) ?? 0;
			const request = { sessionId: caller.id, seq, ...(before > 0 ? { before } : {}), ...(after > 0 ? { after } : {}) };
			const window = await ctx.sessionQuery.readEvent(request, exec?.signal);
			const text = present.formatRead(window);
			return done({ seq, chars: text.length }, { ok: true, text });
		} catch (error) {
			if (error instanceof ArgError) return done({ err: "arg" }, { ok: false, text: `❌ 参数不对：${error.message}` });
			return done({ err: 1 }, { ok: false, text: `❌ 本窗回查出错：${errText(error)}` });
		}
	}

	ctx.tools.register({ name: "history_search", description: SEARCH_DESC, parameters: SEARCH_PARAMS, output: TEXT_OUTPUT, execute: search });
	ctx.tools.register({ name: "history_read", description: READ_DESC, parameters: READ_PARAMS, output: TEXT_OUTPUT, execute: read });
	// 上线一行写 stderr：ctx.logger 的输出不落日志，以这行与工具在册为证
	emit(present.logLine({ op: "online", v: VERSION, mode: readFlags().mode, order }));
	logger.info(`[history-lookup] 已注册：history_search、history_read，节 ${SECTION} order ${order}；旗 ${flagFile}（缺省 off）；${OFF_ENV}=1 整包关`);
}

module.exports = {
	name: "dsh-history-lookup",
	inject: ["tools", "systemPrompt", "sessionQuery", "agents"],
	apply(ctx) {
		return setup(ctx, {});
	},
	_setup: setup, // 测题用：可换旗文件、时钟与账行出口
	_internal: { buildFilters, intArg, ArgError, BoundError, PROMPT_TEXT, OFF_TEXT, SECTION, FALLBACK_ORDER, VERSION },
};
