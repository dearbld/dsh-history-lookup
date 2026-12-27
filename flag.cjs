"use strict";
// 本窗回查旗：~/.dsh/flags/history-lookup，一行一个 key=value，至多 4 KB。
// 每次调用先 stat，签名（ino、size、mtime）变了才重读：热生效、不重启。缺失、过大、读败一律按缺省（mode=off）。
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const FLAG_PATH = path.join(os.homedir(), ".dsh", "flags", "history-lookup");
const MAX_BYTES = 4096;
/** snip：摘录在命中处前后各取多少字；max_limit：history_search 一次至多列几条。 */
const DEFAULTS = Object.freeze({ mode: "off", snip: 80, max_limit: 30 });
const ENUMS = Object.freeze({ mode: ["off", "on"] });
const RANGES = Object.freeze({ snip: [20, 300], max_limit: [1, 50] });

/** 解析旗文本；坏行、坏值、未知键都按缺省，并经 warn 报一个短键。 */
function parseFlag(text, warn = () => {}) {
	const out = { ...DEFAULTS };
	for (const raw of text.split(/\r?\n/)) {
		const line = raw.trim();
		if (line === "" || line.startsWith("#")) continue;
		const eq = line.indexOf("=");
		if (eq <= 0) {
			warn("bad-line");
			continue;
		}
		const key = line.slice(0, eq).trim();
		const value = line.slice(eq + 1).trim();
		if (Object.hasOwn(ENUMS, key)) {
			if (ENUMS[key].includes(value)) out[key] = value;
			else warn(`bad-value:${key}`);
		} else if (Object.hasOwn(RANGES, key)) {
			const [lo, hi] = RANGES[key];
			const n = Number(value);
			if (/^\d+$/.test(value) && n >= lo && n <= hi) out[key] = n;
			else warn(`bad-value:${key}`);
		} else warn(`unknown-key:${key.slice(0, 24)}`);
	}
	return Object.freeze(out);
}

/** 每个实例自带签名缓存；io、file 可换，供测题用。 */
function createReader({ file = FLAG_PATH, io = fs, warn = () => {} } = {}) {
	let signature = null;
	let data = DEFAULTS;
	return {
		read() {
			let st;
			try {
				st = io.statSync(file);
			} catch {
				signature = null;
				data = DEFAULTS;
				return data;
			}
			const next = `${st.ino}:${st.size}:${st.mtimeMs}`;
			if (next === signature) return data;
			signature = next;
			if (!st.isFile() || st.size > MAX_BYTES) {
				warn("not-file-or-too-big");
				data = DEFAULTS;
				return data;
			}
			try {
				data = parseFlag(io.readFileSync(file, "utf8"), warn);
			} catch {
				warn("read-failed");
				data = DEFAULTS;
			}
			return data;
		},
	};
}

module.exports = { FLAG_PATH, DEFAULTS, parseFlag, createReader };
