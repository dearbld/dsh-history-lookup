"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const plugin = require("../index.cjs");
const present = require("../present.cjs");

const SESSION = { id: "session-e559d9b5-b9c8-40fa-be4d-2d95a49902fb" };
const EXEC = { agent: { session: SESSION }, signal: new AbortController().signal };

function tmpFlag(text) {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "history-lookup-"));
	const file = path.join(dir, "history-lookup");
	if (typeof text === "string") fs.writeFileSync(file, text); // null＝不写旗（undefined 会被 load 的缺省值顶成 on）
	return { file, dir };
}

function fakeCtx({ docs = [], window = null, last = 100, boundaryThrows = false, sqError = null } = {}) {
	const calls = { filter: [], read: [], sections: [], tools: new Map(), logs: [] };
	const ctx = {
		logger: () => ({ info: (m) => calls.logs.push(["info", m]), warn: (m) => calls.logs.push(["warn", m]) }),
		systemPrompt: {
			section: (s) => calls.sections.push(s),
			getSectionOrder: (n) => (n === "TOOL_SESSION_QUERY" ? 2300 : 0),
		},
		agents: {
			turnBoundaryOf: () => {
				if (boundaryThrows) throw new Error("no boundary");
				return { lastStepStartSeq: last };
			},
		},
		sessionQuery: {
			filterEvents: async (id, filters) => {
				calls.filter.push({ id, filters });
				if (sqError) throw sqError;
				return docs;
			},
			readEvent: async (req, signal) => {
				calls.read.push({ req, signal });
				if (sqError) throw sqError;
				return window;
			},
		},
		tools: { register: (t) => calls.tools.set(t.name, t) },
	};
	return { ctx, calls };
}

async function load(opts = {}, flagText = "mode=on\n") {
	const { ctx, calls } = fakeCtx(opts);
	const { file, dir } = tmpFlag(flagText);
	const lines = [];
	let now = 0;
	await plugin._setup(ctx, { flagFile: file, clock: () => (now += 5), emit: (l) => lines.push(l) });
	return { ctx, calls, lines, file, dir };
}

function docsOf(n) {
	return Array.from({ length: n }, (_, i) => ({ sessionId: SESSION.id, seq: i + 1, type: "user/message", time: Date.UTC(2026, 10, 30, 0, 0, i), surface: "shadowed", text: `第 ${i + 1} 条：路径 ~/a/b 在这` }));
}

test("载入：注册两个工具与一节（不插值、紧随 TOOL_SESSION_QUERY），出上线行", async () => {
	const { calls, lines, dir } = await load({}, null);
	assert.deepEqual([...calls.tools.keys()], ["history_search", "history_read"]);
	assert.deepEqual(calls.sections, [{ name: plugin._internal.SECTION, order: 2301, interpolate: false, text: plugin._internal.PROMPT_TEXT }]);
	assert.deepEqual(lines, [`history-lookup: op=online v=${plugin._internal.VERSION} mode=off order=2301`]);
	assert.deepEqual(calls.tools.get("history_search").parameters.required, ["text"]);
	assert.deepEqual(calls.tools.get("history_read").parameters.required, ["seq"]);
	assert.equal(plugin.inject.join(","), "tools,systemPrompt,sessionQuery,agents");
	fs.rmSync(dir, { recursive: true, force: true });
});

test("载入：节序取不到时用 2301", async () => {
	const { ctx, calls } = fakeCtx();
	delete ctx.systemPrompt.getSectionOrder;
	const { file, dir } = tmpFlag();
	await plugin._setup(ctx, { flagFile: file, emit: () => {} });
	assert.equal(calls.sections[0].order, 2301);
	fs.rmSync(dir, { recursive: true, force: true });
});

test("整包关：DSH_HISTORY_LOOKUP_OFF=1 不注册工具也不注册节", async () => {
	process.env.DSH_HISTORY_LOOKUP_OFF = "1";
	try {
		const { calls, lines, dir } = await load();
		assert.equal(calls.tools.size, 0);
		assert.equal(calls.sections.length, 0);
		assert.deepEqual(lines, []);
		fs.rmSync(dir, { recursive: true, force: true });
	} finally {
		delete process.env.DSH_HISTORY_LOOKUP_OFF;
	}
});

test("旗 off：两个工具都回「未开」、不调宿主、出账行 mode=off", async () => {
	const { calls, lines, dir } = await load({ docs: docsOf(3) }, "mode=off\n");
	const s = await calls.tools.get("history_search").execute({ text: "路径" }, EXEC);
	const r = await calls.tools.get("history_read").execute({ seq: 1 }, EXEC);
	assert.deepEqual(s, { ok: false, text: plugin._internal.OFF_TEXT });
	assert.deepEqual(r, { ok: false, text: plugin._internal.OFF_TEXT });
	assert.equal(calls.filter.length + calls.read.length, 0);
	assert.deepEqual(lines.slice(1), ["history-lookup: sess=1272e429 op=search mode=off ms=5", "history-lookup: sess=1272e429 op=read mode=off ms=5"]);
	fs.rmSync(dir, { recursive: true, force: true });
});

test("旗热生效：先 off 后写 on，下一次调用就办", async () => {
	const { calls, file, dir } = await load({ docs: docsOf(1) }, null);
	assert.equal((await calls.tools.get("history_search").execute({ text: "路径" }, EXEC)).ok, false);
	fs.writeFileSync(file, "mode=on\n");
	assert.equal((await calls.tools.get("history_search").execute({ text: "路径" }, EXEC)).ok, true);
	fs.rmSync(dir, { recursive: true, force: true });
});

test("搜：本窗会话号、字面条件、截到本步之前；新的在前，缺省列 10 条，给续查提示", async () => {
	const { calls, lines, dir } = await load({ docs: docsOf(25), last: 100 });
	const res = await calls.tools.get("history_search").execute({ text: " 路径  ~/a/b " }, EXEC);
	assert.equal(res.ok, true);
	assert.equal(res.hits, 25);
	assert.deepEqual(calls.filter, [{ id: SESSION.id, filters: [{ kind: "text", text: " 路径  ~/a/b " }, { kind: "seq", to: 99 }] }]);
	const rows = res.text.split("\n");
	assert.equal(rows[0], "本窗回查「路径  ~/a/b」：命中 25 条（seq ≤ 99）；列最新 10 条，新的在前。");
	assert.equal(rows[1], "- seq 25 | 11-30 08:00:24 | user/message | 已压出 | 第 25 条：【路径 ~/a/b】 在这");
	assert.ok(rows[10].startsWith("- seq 16 |"));
	assert.equal(rows[11], "另有 15 条更早的命中：带 seq_to=15 再查。");
	assert.equal(lines[1], "history-lookup: sess=1272e429 op=search mode=on qlen=9 upto=99 only=0 hits=25 shown=10 ms=5");
	fs.rmSync(dir, { recursive: true, force: true });
});

test("搜：only_compacted 加表层条件；seq_from、seq_to 照给，seq_to 超过本步截回", async () => {
	const { calls, dir } = await load({ docs: docsOf(2), last: 50 });
	await calls.tools.get("history_search").execute({ text: "x", seq_from: 3, seq_to: 80, only_compacted: true, limit: 2 }, EXEC);
	assert.deepEqual(calls.filter[0].filters, [{ kind: "text", text: "x" }, { kind: "seq", from: 3, to: 49 }, { kind: "surface", values: ["shadowed", "log-only"] }]);
	await calls.tools.get("history_search").execute({ text: "x", seq_to: 20 }, EXEC);
	assert.deepEqual(calls.filter[1].filters, [{ kind: "text", text: "x" }, { kind: "seq", to: 20 }]);
	fs.rmSync(dir, { recursive: true, force: true });
});

test("搜：seq_from 大于上界、或上界小于 0 时不调宿主，回没有命中", async () => {
	const { calls, dir } = await load({ docs: docsOf(2), last: 10 });
	const a = await calls.tools.get("history_search").execute({ text: "x", seq_from: 20 }, EXEC);
	assert.ok(a.text.includes("没有命中（seq ≤ 9）"));
	const b = await load({ docs: docsOf(2), last: 0 });
	const c = await b.calls.tools.get("history_search").execute({ text: "x" }, EXEC);
	assert.ok(c.text.includes("没有命中（seq ≤ -1）"));
	assert.equal(calls.filter.length + b.calls.filter.length, 0);
	fs.rmSync(dir, { recursive: true, force: true });
	fs.rmSync(b.dir, { recursive: true, force: true });
});

test("搜：取不到本步边界（抛错、为空、不是整数）就回出错、不调宿主，不退成全窗；账行 err=bound", async () => {
	for (const opts of [{ boundaryThrows: true }, { last: null }, { last: 1.5 }, { last: "12" }]) {
		const { calls, lines, dir } = await load({ docs: docsOf(1), ...opts });
		const res = await calls.tools.get("history_search").execute({ text: "x" }, EXEC);
		assert.equal(res.ok, false, JSON.stringify(opts));
		assert.equal(res.text, "❌ 本窗回查出错：取不到本步边界，本次不查（免得查到本次调用自己的参数）");
		assert.equal(calls.filter.length, 0, JSON.stringify(opts));
		assert.equal(lines[1], "history-lookup: sess=1272e429 op=search mode=on err=bound ms=5");
		fs.rmSync(dir, { recursive: true, force: true });
	}
});

test("读：不靠本步边界，边界取不到照读", async () => {
	const target = { seq: 3, type: "user/message", time: Date.UTC(2026, 10, 30, 1, 0, 4), data: { text: "原话" } };
	const { calls, dir } = await load({ window: { target, events: [target] }, boundaryThrows: true });
	const res = await calls.tools.get("history_read").execute({ seq: 3 }, EXEC);
	assert.equal(res.ok, true);
	assert.deepEqual(calls.read[0].req, { sessionId: SESSION.id, seq: 3 });
	fs.rmSync(dir, { recursive: true, force: true });
});

test("搜：参数不对一律回参数错、出账行 err=arg、不调宿主", async () => {
	const { calls, lines, dir } = await load({ docs: docsOf(1) }, "mode=on\nmax_limit=5\n");
	const search = calls.tools.get("history_search");
	const bad = [{}, { text: "  " }, { text: "字".repeat(201) }, { text: "x", limit: 0 }, { text: "x", limit: 6 }, { text: "x", seq_from: -1 }, { text: "x", seq_to: 1.5 }, { text: "x", seq_from: "3" }];
	for (const args of bad) {
		const res = await search.execute(args, EXEC);
		assert.equal(res.ok, false, JSON.stringify(args));
		assert.ok(res.text.startsWith("❌ 参数不对："), res.text);
	}
	assert.equal(calls.filter.length, 0);
	assert.ok(lines.slice(1).every((l) => l.includes(" err=arg ")));
	assert.equal((await search.execute({ text: "x", limit: 5 }, EXEC)).ok, true);
	fs.rmSync(dir, { recursive: true, force: true });
});

test("搜：缺 exec.agent 或宿主报错时回出错、出账行 err=1", async () => {
	const { calls, lines, dir } = await load({ sqError: new Error("SESSION_QUERY_SESSION_NOT_FOUND\n细节") });
	const a = await calls.tools.get("history_search").execute({ text: "x" }, {});
	assert.ok(a.text.startsWith("❌ 本窗回查出错：本窗回查只在智能体会话里可用"));
	const b = await calls.tools.get("history_search").execute({ text: "x" }, EXEC);
	assert.equal(b.text, "❌ 本窗回查出错：SESSION_QUERY_SESSION_NOT_FOUND 细节");
	assert.deepEqual(lines.slice(1), ["history-lookup: sess=- op=search mode=on err=1 ms=5", "history-lookup: sess=1272e429 op=search mode=on err=1 ms=5"]);
	fs.rmSync(dir, { recursive: true, force: true });
});

test("读：本窗会话号与 seq，前后各至多 5；排版原事件", async () => {
	const target = { seq: 7, type: "user/message", time: Date.UTC(2026, 10, 30, 1, 0, 4), data: { text: "原话" } };
	const { calls, lines, dir } = await load({ window: { target, events: [target], startSeq: 7, endSeq: 7 } });
	const res = await calls.tools.get("history_read").execute({ seq: 7, before: 2, after: 0 }, EXEC);
	assert.equal(res.ok, true);
	assert.deepEqual(calls.read[0].req, { sessionId: SESSION.id, seq: 7, before: 2 });
	assert.equal(calls.read[0].signal, EXEC.signal);
	assert.equal(res.text, present.formatRead({ target, events: [target] }));
	assert.equal(lines[1], `history-lookup: sess=1272e429 op=read mode=on seq=7 chars=${res.text.length} ms=5`);
	fs.rmSync(dir, { recursive: true, force: true });
});

test("读：参数不对回参数错；宿主报错回出错", async () => {
	const { calls, dir } = await load({ sqError: new Error("SESSION_QUERY_INVALID_FILTER") });
	const read = calls.tools.get("history_read");
	for (const args of [{}, { seq: -1 }, { seq: 2.5 }, { seq: 1, before: 6 }, { seq: 1, after: -1 }]) {
		const res = await read.execute(args, EXEC);
		assert.ok(res.text.startsWith("❌ 参数不对："), JSON.stringify(args));
	}
	assert.equal(calls.read.length, 0);
	const res = await read.execute({ seq: 1 }, EXEC);
	assert.equal(res.text, "❌ 本窗回查出错：SESSION_QUERY_INVALID_FILTER");
	fs.rmSync(dir, { recursive: true, force: true });
});
