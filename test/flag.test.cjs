"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const flag = require("../flag.cjs");

test("缺省：mode=off、snip=80、max_limit=30", () => {
	assert.deepEqual({ ...flag.parseFlag("") }, { mode: "off", snip: 80, max_limit: 30 });
	assert.ok(flag.FLAG_PATH.endsWith("/.dsh/flags/history-lookup"));
});

test("认 mode=on 与范围内的数；注释、空行跳过", () => {
	const f = flag.parseFlag("# 本窗回查\n\nmode=on\nsnip=120\nmax_limit=5\n");
	assert.equal(f.mode, "on");
	assert.equal(f.snip, 120);
	assert.equal(f.max_limit, 5);
});

test("坏值、越界、未知键、坏行都按缺省并报短键", () => {
	const warns = [];
	const f = flag.parseFlag("mode=yes\nsnip=10\nmax_limit=99\nfoo=1\n无等号\n=1\nsnip=8.5", (k) => warns.push(k));
	assert.equal(f.mode, "off");
	assert.equal(f.snip, 80);
	assert.equal(f.max_limit, 30);
	assert.deepEqual(warns, ["bad-value:mode", "bad-value:snip", "bad-value:max_limit", "unknown-key:foo", "bad-line", "bad-line", "bad-value:snip"]);
});

function fakeIo(files) {
	let reads = 0;
	return {
		get reads() {
			return reads;
		},
		statSync(file) {
			const f = files[file];
			if (f === undefined) throw Object.assign(new Error("ENOENT"), { code: "ENOENT" });
			return { ino: 1, size: f.text.length, mtimeMs: f.mtime, isFile: () => f.isFile !== false };
		},
		readFileSync(file) {
			reads++;
			return files[file].text;
		},
	};
}

test("读旗：没有旗按缺省；签名不变不重读；改了热生效", () => {
	const files = {};
	const io = fakeIo(files);
	const reader = flag.createReader({ file: "/x/flag", io });
	assert.equal(reader.read().mode, "off");
	files["/x/flag"] = { text: "mode=on\n", mtime: 1 };
	assert.equal(reader.read().mode, "on");
	assert.equal(reader.read().mode, "on");
	assert.equal(io.reads, 1);
	files["/x/flag"] = { text: "mode=off\n", mtime: 2 };
	assert.equal(reader.read().mode, "off");
	assert.equal(io.reads, 2);
	delete files["/x/flag"];
	assert.equal(reader.read().mode, "off");
});

test("读旗：过大或不是文件按缺省并报一次", () => {
	const warns = [];
	const files = { "/x/flag": { text: "mode=on\n".padEnd(5000, "#"), mtime: 1 } };
	const reader = flag.createReader({ file: "/x/flag", io: fakeIo(files), warn: (k) => warns.push(k) });
	assert.equal(reader.read().mode, "off");
	files["/x/flag"] = { text: "mode=on\n", mtime: 2, isFile: false };
	assert.equal(reader.read().mode, "off");
	assert.deepEqual(warns, ["not-file-or-too-big", "not-file-or-too-big"]);
});
