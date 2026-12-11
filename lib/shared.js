/**
 * dsh-kube-script 共享常量与工具（host/client 通用，无依赖）。
 */

/** 脚本根目录：DSH_HOME/dsh-kube-script/（DSH_HOME 注入或默认 ~/.dsh）。 */
export function dshHome() {
	return process.env.DSH_HOME
	?? joinPath(process.env.USERPROFILE ?? process.env.HOME ?? '', '.dsh');
}

export const SCRIPTS_DIR_NAME = 'dsh-kube-script';

/** 脚本目录：DSH_HOME/dsh-kube-script */
export function scriptsRoot(home = dshHome()) {
	return joinPath(home, SCRIPTS_DIR_NAME);
}

/**
 * patch.yml 中 dsh-kube-script 管理区块的标记行（标记正文，不含注释前缀）。
 * 写入时必须经 markerLine() 加上 `# ` —— 裸 `---` 开头会被 YAML 当成文档分隔符，
 * 导致整个 patch.yml 解析失败、桌面端无法启动。
 */
export const PATCH_BLOCK_BEGIN = '--- dsh-kube-script managed BEGIN ---';
export const PATCH_BLOCK_END = '--- dsh-kube-script managed END ---';
/** 区块内每条目头的脚本归属注释。 */
export const PATCH_ENTRY_COMMENT = '# script:';

/** 把标记正文渲染成可安全写入 YAML 的注释行。 */
export function markerLine(marker) {
	return `# ${marker}`;
}

/**
 * 定位标记所在的整行，兼容历史遗留的裸标记行与注释形式。
 * @returns {{start: number, end: number} | null} start/end 为整行（不含行尾换行）的字符区间
 */
export function findMarkerLine(text, marker, fromIndex = 0) {
	const target = marker.trim();
	let offset = 0;
	for (const line of text.split('\n')) {
		const lineEnd = offset + line.length;
		if (lineEnd > fromIndex) {
			const trimmed = line.trim();
			const bare = trimmed.startsWith('#') ? trimmed.slice(1).trim() : trimmed;
			if (bare === target) return { start: offset, end: lineEnd };
		}
		offset = lineEnd + 1;
	}
	return null;
}

/**
 * 写盘闸门：检查 patch.yml 全文有没有裸 YAML 文档分隔符（`---` 或 `...` 顶格/缩进行）。
 * 命中即拒绝写盘 —— 这类行会把文件劈成多个 YAML 文档，导致 DSH 解析失败、起不来。
 * 零依赖纯函数（client 也可复用），只做检查不改文本。
 *
 * @param {string} text patch.yml 全文
 * @returns {{line: number, text: string} | null} 首个违规行的行号（1-based）与原文，无违规返回 null
 */
export function findBareYamlSeparator(text) {
	const lines = String(text ?? '').split('\n');
	for (let i = 0; i < lines.length; i++) {
		const trimmed = lines[i].trim();
		if (trimmed === '---' || trimmed === '...') return { line: i + 1, text: lines[i] };
		if (/^---\s/.test(trimmed) || /^\.\.\.\s/.test(trimmed)) return { line: i + 1, text: lines[i] };
	}
	return null;
}

/** 简易路径拼接（避免依赖 node:path 以便 client 复用纯逻辑部分）。 */
export function joinPath(...parts) {
	const joined = parts.filter((p) => p !== '' && p !== undefined && p !== null).join('/')
		.replace(/\\/g, '/');
	// 折叠 a/./b 与 a//b（不处理 ..，本代码库不需要）
	return joined.replace(/\/{2,}/g, '/');
}

/**
 * 极简 semver 范围匹配（支持 ^ ~ >= > < <= = 精确版本 与 空格连接的 AND 组合）。
 * 仅覆盖 dsh-kube-script manifest 的实际用法，不追求完整 semver 规范。
 */
export function satisfiesRange(version, range) {
	if (!range || range === '*' || range.trim() === '') return true;
	const clean = String(version).trim().replace(/^v/i, '');
	const parts = range.split(/\s+/).filter(Boolean);
	return parts.every((clause) => satisfiesClause(clean, clause));
}

function satisfiesClause(version, clause) {
	if (clause === '*') return true;
	const m = clause.match(/^(>=|<=|>|<|=|\^|~)?(.+)$/);
	if (!m) return false;
	const op = m[1] ?? '=';
	const target = normalize(m[2]);
	const v = normalize(version);
	if (!v || !target) return false;
	const cmp = compareTuple(v, target);
	switch (op) {
		case '>=': return cmp >= 0;
		case '<=': return cmp <= 0;
		case '>': return cmp > 0;
		case '<': return cmp < 0;
		case '=': return cmp === 0;
		case '^': return cmp >= 0 && compareTuple(v, bumpMinor(target)) < 0;
		case '~': return cmp >= 0 && compareTuple(v, bumpPatch(target)) < 0;
		default: return cmp === 0;
	}
}

/** "1.2.3-rc.7" -> [1,2,3]（prerelease 忽略，仅比较主版本元组）。 */
function normalize(version) {
	const m = String(version).match(/^(\d+)\.(\d+)\.(\d+)/);
	return m ? [Number(m[1]), Number(m[2]), Number(m[3])] : null;
}

function compareTuple(a, b) {
	for (let i = 0; i < 3; i++) {
		if (a[i] !== b[i]) return a[i] > b[i] ? 1 : -1;
	}
	return 0;
}

function bumpMinor(t) { return [t[0], t[1] + 1, 0]; }
function bumpPatch(t) { return [t[0], t[1], t[2] + 1]; }

/**
 * 扫出「ESM 里用了 CommonJS 记号」的痕迹。
 *
 * 为什么需要：脚本包按 ESM 动态 import 加载，`node --check` 只查语法，查不出
 * `require is not defined in ES module scope`——这行代码语法完全合法，只有真跑到
 * 那一步才炸。真实踩过一次：包里的 pending-fix.js 顶格写 const fs = require('node:fs')，
 * 语法检查全绿、加载时静默变成「脚本已隔离」，没人知道为什么。
 *
 * 实现：先按状态机跳过注释与字符串/模板字面量，再在剩下的代码里找四个记号，
 * 避免把 `log('require(...)')` 这类字符串误报。
 *
 * @param {string} code 脚本源码
 * @returns {{token: string, index: number}[]} 命中的记号（按出现顺序）
 */
export function findCommonJsTokens(code) {
	const text = String(code ?? '');
	const bare = stripCommentsAndStrings(text);
	const hits = [];
	const patterns = [
		[/\brequire\s*\(/, 'require(...)'],
		[/\bmodule\s*\.\s*exports\b/, 'module.exports'],
		[/\bexports\s*\.\s*[A-Za-z_$]/, 'exports.xxx'],
		[/\b__dirname\b/, '__dirname'],
		[/\b__filename\b/, '__filename']
	];
	for (const [re, token] of patterns) {
		const m = re.exec(bare);
		if (m) hits.push({ token, index: m.index });
	}
	return hits.sort((a, b) => a.index - b.index);
}

/** 把注释与字符串/模板字面量替换成等长空白，保留偏移（只用于记号扫描）。 */
function stripCommentsAndStrings(text) {
	let out = '';
	let i = 0;
	const n = text.length;
	const blank = (from, to) => text.slice(from, to).replace(/[^\n]/g, ' ');
	while (i < n) {
		const ch = text[i];
		const next = text[i + 1];
		if (ch === '/' && next === '/') {
			const end = text.indexOf('\n', i);
			const stop = end < 0 ? n : end;
			out += blank(i, stop);
			i = stop;
			continue;
		}
		if (ch === '/' && next === '*') {
			const end = text.indexOf('*/', i + 2);
			const stop = end < 0 ? n : end + 2;
			out += blank(i, stop);
			i = stop;
			continue;
		}
		if (ch === '"' || ch === "'" || ch === '`') {
			const quote = ch;
			let j = i + 1;
			while (j < n) {
				if (text[j] === '\\') { j += 2; continue; }
				if (text[j] === quote) { j += 1; break; }
				// 单双引号字符串不跨行；模板字符串可以
				if (quote !== '`' && text[j] === '\n') break;
				j += 1;
			}
			out += blank(i, j);
			i = j;
			continue;
		}
		out += ch;
		i += 1;
	}
	return out;
}
