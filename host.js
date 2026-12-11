/**
 * dsh-kube-script host（server 平面）：脚本包扫描、加载执行、故障隔离、原语 host 端实现。
 */
import { existsSync, mkdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { scanPackages, PLANES } from './lib/scanner.js';
import { createScriptApi } from './lib/api.js';
import { writeScriptOverrides, removeScriptEntries } from './lib/patch-ledger.js';
import { normalizeRequest, matchRequest } from './lib/fetch-match.js';
import { createIdleSignal, wrapResponseBody } from './lib/idle-signal.js';
import { findCommonJsTokens } from './lib/shared.js';

/** 注入给 fetch handler 的内置 helper（脚本无需 import 插件内路径即可获得看门狗能力）。 */
const FETCH_HELPERS = Object.freeze({ createIdleSignal, wrapResponseBody });

/**
 * 创建 dsh-kube-script host。
 * @param {object} deps
 * @param {object} deps.ctx         cordis 上下文（插件 apply 收到的 ctx）
 * @param {object} deps.logger      宿主日志对象（info/warn/error/debug）
 * @param {string} deps.profileName 当前激活 profile 名
 * @param {string} deps.patchPath   当前激活 profile 的 cordis.patch.yml 绝对路径
 * @param {object} [deps.notify]    通知渠道 { send(name, message, level) }
 * @param {string} [deps.root]      脚本根目录覆写（默认 DSH_HOME/dsh-kube-script；测试注入用）
 */
export function createHost({ ctx, logger, profileName, patchPath, notify, root }) {
	const hooks = new Map();          // scriptName -> [{event, handler}]
	// 服务补丁：serviceName -> { live, entries: [{script, cleanup, dispose}] }
	// 记住活实例是为了「服务被重新提供（实例换了）」时能识别并重打，而不是对着死对象改。
	const servicePatches = new Map();
	const failed = new Set();         // 已触发故障隔离的脚本
	const loadedScripts = new Map();  // scriptName -> {pkg, api}
	const bridges = new Map();        // event -> 宿主 cordis 注销函数（undefined = 离线/桩环境）
	let packagesSnapshot = [];        // 最近一次 loadAll 的包列表（面板展示用）
	// fetch 拦截：全局 patch 引用计数 + 规则注册表（洋葱式，按注册顺序派发）。
	const fetchRules = [];            // [{ scriptName, matcher, handler }]
	let nativeFetch = null;           // 安装时捕获的原 globalThis.fetch（可能是别的插件的 patch，链式保留）
	let fetchPatched = false;

	const log = {
		info: (...a) => logger?.info?.(...a),
		warn: (...a) => logger?.warn?.(...a),
		error: (...a) => logger?.error?.(...a),
		debug: (...a) => {
			if (host.debug) logger?.info?.('[debug]', ...a);
		}
	};

	const host = {
		ctx,
		get debug() {
			return debugEnabled;
		},
		set debug(value) {
			debugEnabled = Boolean(value);
		},
		addHook,
		patchService,
		wrapFetch,
		writeOverride,
		log,
		notify(name, message, level = 'info') {
			try {
				notify?.send?.(name, message, level);
			} catch (error) {
				log.warn('notify 渠道异常:', error?.message ?? error);
			}
		},
		/** 摘除某脚本的 patch.yml 条目（脚本删除/失配时调用）。 */
		removeLedgerEntries(scriptName) {
			try {
				removeScriptEntries(patchPath, scriptName);
			} catch (error) {
				log.warn(`摘除 ${scriptName} 账本条目失败:`, error?.message ?? error);
			}
		}
	};

	let debugEnabled = false;

	/** 故障隔离：把脚本标记为 failed，摘除其 patch 条目，并报警。 */
	function quarantine(scriptName, reason) {
		if (failed.has(scriptName)) return;
		failed.add(scriptName);
		const hooksOf = hooks.get(scriptName);
		if (hooksOf) {
			hooksOf.length = 0; // 保留 Map 键使事件分发快速跳过
		}
		dropServicePatches(scriptName);
		dropFetchRules(scriptName);
		host.removeLedgerEntries(scriptName);
		log.warn(`脚本 ${scriptName} 已被隔离: ${reason}`);
		host.notify(scriptName, `脚本异常被隔离: ${reason}`, 'warning');
	}

	/**
	 * 事件钩子注册。返回注销函数。
	 * 首次注册某事件时在宿主 cordis 上挂一个桥，把宿主事件转发给全部脚本 handler。
	 * waterfall 语义：handler 返回 undefined = 透传（转调宿主 next()）；返回其它值 = 替换该次决策。
	 * 想让内建逻辑先跑再改（推荐），handler 用 async 签名 (payload, next)：const decision = await next();
	 */
	function addHook(scriptName, event, handler) {
		let list = hooks.get(scriptName);
		if (!list) {
			list = [];
			hooks.set(scriptName, list);
		}
		const entry = { event, handler };
		list.push(entry);
		ensureBridge(event);
		return () => {
			const idx = list.indexOf(entry);
			if (idx >= 0) list.splice(idx, 1);
		};
	}

	/** 宿主事件桥：同一事件只挂一个 cordis 监听器（归属本插件 fiber，卸载/热重载自动摘除）。 */
	function ensureBridge(event) {
		if (bridges.has(event)) return;
		if (typeof ctx?.on !== 'function') {
			bridges.set(event, undefined); // 离线/桩环境：只走本地 emit
			return;
		}
		const bridge = async (...args) => {
			const last = args[args.length - 1];
			const next = typeof last === 'function' ? args.pop() : undefined;
			const { result, replaced } = await emitAsync(event, args.length === 1 ? args[0] : args, next);
			if (typeof next !== 'function') return result; // emit 语义：宿主不消费返回值
			return replaced ? result : next(); // waterfall：没人改写就放行
		};
		try {
			bridges.set(event, ctx.on(event, bridge));
			log.debug(`宿主事件桥已挂载: ${event}`);
		} catch (error) {
			bridges.set(event, undefined);
			log.warn(`宿主事件桥挂载失败（${event}）: ${error?.message ?? error}`);
		}
	}

	/** 摘除全部宿主事件桥（重载/卸载时调用）。 */
	function disposeBridges() {
		for (const dispose of bridges.values()) {
			if (typeof dispose !== 'function') continue;
			try {
				dispose();
			} catch (error) {
				log.warn(`宿主事件桥摘除失败: ${error?.message ?? error}`);
			}
		}
		bridges.clear();
	}

	/**
	 * 事件分发：按注册顺序跑一遍所有脚本 handler，返回最终负载与是否被替换。
	 * handler 可为 async，签名 (payload, next)：返回 undefined 视为透传；对 waterfall 事件，
	 * 需要保住内建决策时必须显式 await next() 再 spread 它的返回值。
	 * 异常只记日志，不影响其他脚本与 DSH。
	 */
	async function emitAsync(event, payload, next) {
		let result = payload;
		let replaced = false;
		for (const [scriptName, list] of hooks) {
			if (failed.has(scriptName) || list.length === 0) continue;
			for (const { event: e, handler } of list) {
				if (e !== event) continue;
				try {
					const out = await handler(result, next);
					if (out !== undefined) {
						result = out;
						replaced = true;
					}
				} catch (error) {
					log.error(`事件 ${event} 处理异常（脚本 ${scriptName}）:`, error?.stack ?? error);
				}
			}
		}
		return { result, replaced };
	}

	/**
	 * 事件分发（离线/外部驱动入口，等价于宿主 waterfall/emit）。
	 * 无宿主内建逻辑时 next 是恒等函数：决策即当前负载，脚本用推荐形态仍能拿到原负载。
	 */
	function emit(event, payload) {
		return emitAsync(event, payload, () => payload).then(({ result }) => result);
	}

	/**
 * 服务打补丁（原语④）。
 *
 * 叫 patch 不叫 wrap：cordis 的服务是只读属性，没法「包装」成新对象再塞回去
 * （ctx.set 只能改自己提供的服务），所以这里做的是拿到活实例、由 mutator 原地改它。
 * 三个必须处理好的点：
 *   1. 服务可能还没提供（本插件激活早于目标服务）→ 用 ctx.inject 等服务门闩打开再打。
 *   2. 同一脚本对同一服务重复调用必须幂等（重载/热更新会重跑 activate）。
 *   3. mutator 可以返回一个 cleanup，用于隔离或卸载时还原。
 *
 * @param {string} scriptName
 * @param {string} serviceName cordis 服务名
 * @param {(live: any, ctx: any) => (void | (() => void))} mutator 拿到活实例原地改
 * @returns {() => void} 撤销函数（幂等）
 */
function patchService(scriptName, serviceName, mutator) {
	if (typeof serviceName !== 'string' || serviceName === '') {
		throw new Error('api.service.patch: serviceName 必须是非空字符串');
	}
	if (typeof mutator !== 'function') {
		throw new Error('api.service.patch: mutator 必须是函数');
	}
	if (failed.has(scriptName)) return () => {};

	const live = serviceValue(serviceName);
	if (live !== undefined) return applyServicePatch(scriptName, serviceName, mutator, live);

	// 服务还没到位：起一个以该服务为门闩的子 fiber，到位后再打补丁。
	let dispose = null;
	let child = null;
	try {
		child = ctx.inject([serviceName], (scope) => {
			const value = serviceValue(serviceName, scope);
			if (value === undefined) return;
			dispose = applyServicePatch(scriptName, serviceName, mutator, value);
		});
	} catch (error) {
		log.warn(`服务补丁 ${serviceName} 等待失败（脚本 ${scriptName}）: ${error?.message ?? error}`);
		return () => {};
	}
	log.debug(`服务补丁登记: ${serviceName}（等待服务提供；脚本 ${scriptName}）`);
	return () => {
		try {
			dispose?.();
		} catch { /* 尽力 */ }
		dispose = null;
		try {
			child?.dispose?.();
		} catch { /* 尽力 */ }
	};
}

/** 读服务活实例（读不到就 undefined，绝不抛）。 */
function serviceValue(serviceName, scope = ctx) {
	try {
		const value = scope.get?.(serviceName);
		return value === null ? undefined : value;
	} catch {
		return undefined;
	}
}

/**
 * 对已就绪的活实例打补丁（幂等；失败即隔离该脚本）。
 *
 * 叠加与摘除的顺序规则：同一服务上的多个脚本补丁按应用顺序叠加；摘除中间某一层时，
 * 先把叠在它上面的几层还原、摘掉目标层、再把上面几层按顺序重打一遍。
 * 所以 mutator 必须写成「根据当前实例算出该变成什么样」的纯应用（可以重跑），
 * cleanup 必须能把它那一层抹掉——这样任意顺序摘除都不会把别人的补丁一起带走。
 */
function applyServicePatch(scriptName, serviceName, mutator, live) {
	let record = servicePatches.get(serviceName);
	// 活实例换了（提供者重载）：旧补丁打在死对象上，整体作废重来。
	if (record && record.live !== live) {
		for (const entry of [...record.entries]) entry.dispose();
		record = undefined;
	}
	if (!record) {
		record = { live, entries: [] };
		servicePatches.set(serviceName, record);
	}
	const existing = record.entries.find((e) => e.script === scriptName);
	if (existing) return existing.dispose; // 幂等：重跑 activate 不会叠第二层

	const entry = { script: scriptName, mutator, cleanup: null, dispose: null, apply: null };
	entry.apply = () => {
		const cleanup = mutator(record.live, ctx);
		entry.cleanup = typeof cleanup === 'function' ? cleanup : null;
	};
	entry.dispose = () => {
		const idx = record.entries.indexOf(entry);
		if (idx < 0) return;
		// 先按后进先出摘掉叠在它上面的层（并记住，稍后重打）
		const above = record.entries.slice(idx + 1);
		for (const upper of [...above].reverse()) {
			record.entries.splice(record.entries.indexOf(upper), 1);
			try {
				upper.cleanup?.();
			} catch (error) {
				log.warn(`服务补丁还原失败（${serviceName}，脚本 ${upper.script}）: ${error?.message ?? error}`);
			}
		}
		record.entries.splice(record.entries.indexOf(entry), 1);
		try {
			entry.cleanup?.();
		} catch (error) {
			log.warn(`服务补丁还原失败（${serviceName}，脚本 ${scriptName}）: ${error?.message ?? error}`);
		}
		// 把上面几层重新打回去，顺序不变
		for (const upper of above) {
			record.entries.push(upper);
			try {
				upper.apply();
			} catch (error) {
				record.entries.splice(record.entries.indexOf(upper), 1);
				quarantine(upper.script, `服务补丁 ${serviceName} 重打失败: ${error?.stack ?? error}`);
			}
		}
		if (record.entries.length === 0) servicePatches.delete(serviceName);
	};
	record.entries.push(entry);
	try {
		entry.apply();
	} catch (error) {
		record.entries.splice(record.entries.indexOf(entry), 1);
		if (record.entries.length === 0) servicePatches.delete(serviceName);
		quarantine(scriptName, `服务补丁 ${serviceName} 应用失败: ${error?.stack ?? error}`);
		return () => {};
	}
	log.info(`服务补丁已应用: ${serviceName}（脚本 ${scriptName}）`);
	return entry.dispose;
}

/** 摘除某脚本的全部服务补丁（隔离/卸载用）。 */
function dropServicePatches(scriptName) {
	for (const record of [...servicePatches.values()]) {
		for (const entry of [...record.entries]) {
			if (entry.script === scriptName) entry.dispose();
		}
	}
}

/** 配置覆写落盘（写当前激活 profile 的 patch.yml 管理区块）。 */
	function writeOverride(scriptName, path, value) {
		writeScriptOverrides(patchPath, scriptName, [{ path, value }]);
	}

	// ---- fetch 拦截内核（原语⑤）----
	// 洋葱式：脚本 handler(request, next)。request 由 normalizeRequest 归一，携带可改写的
	// init（脚本 mutate request.init.signal/method/headers 即可改请求）；await next() 拿到
	// Response 后可用 idle-signal.wrapResponseBody 包 body。handler 返回 undefined = 框架代发。
	// 首次注册装 globalThis.fetch 补丁（捕获 patch 前的 native 以便卸载还原）；最后一条规则
	// 移除时还原，卸载即净。规则按注册顺序派发。

	/** 注册一条 fetch 拦截规则。matcher 见 lib/fetch-match，handler(request,next)。返回撤销函数。 */
	function wrapFetch(scriptName, matcher, handler) {
		if (typeof handler !== 'function') throw new Error('api.fetch.wrap: handler 必须是函数');
		installFetchPatch();
		const entry = { scriptName, matcher, handler };
		fetchRules.push(entry);
		log.debug(`fetch 拦截登记: ${scriptName}`);
		return () => {
			const idx = fetchRules.indexOf(entry);
			if (idx >= 0) fetchRules.splice(idx, 1);
			if (fetchRules.length === 0) uninstallFetchPatch();
		};
	}

	/** 摘除某脚本的全部 fetch 规则（隔离/重载用）。 */
	function dropFetchRules(scriptName) {
		for (let i = fetchRules.length - 1; i >= 0; i--) {
			if (fetchRules[i].scriptName === scriptName) fetchRules.splice(i, 1);
		}
		if (fetchRules.length === 0) uninstallFetchPatch();
	}

	function installFetchPatch() {
		if (fetchPatched) return;
		if (typeof globalThis.fetch !== 'function') {
			log.warn('全局 fetch 不可用，fetch 拦截未安装（脚本将无法拦截网络请求）');
			return;
		}
		nativeFetch = globalThis.fetch;
		globalThis.fetch = patchedFetch;
		fetchPatched = true;
		log.debug('全局 fetch 拦截补丁已安装');
	}

	function uninstallFetchPatch() {
		if (!fetchPatched) return;
		// 仅当当前 fetch 仍是本补丁时还原，避免覆盖更晚安装的其他 patch。
		if (globalThis.fetch === patchedFetch) globalThis.fetch = nativeFetch;
		else log.warn('全局 fetch 已被其他补丁接管，保留现状不还原');
		fetchPatched = false;
		nativeFetch = null;
		log.debug('全局 fetch 拦截补丁已卸载');
	}

	/** 实际替换 globalThis.fetch 的函数。 */
	async function patchedFetch(input, init) {
		const request = normalizeRequest(input, init);
		const relevant = fetchRules.filter((rule) => !failed.has(rule.scriptName) && matchRequest(rule.matcher, request));
		if (relevant.length === 0) {
			return nativeFetch.call(globalThis, input, init);
		}
		let cursor = 0;
		// 洋葱 next：脚本调用 next() 时框架用「脚本当前 request」代发一次 fetch（经真实 fetch，
		// 不再递归进本补丁）。多个规则时按注册顺序串成链：外层脚本的 next 调进内层脚本。
		const run = async (depth) => {
			if (depth >= relevant.length) {
				return nativeFetch.call(globalThis, request.input, request.init);
			}
			const rule = relevant[depth];
			const next = () => run(depth + 1);
			let out;
			try {
				out = await rule.handler(request, next, FETCH_HELPERS);
			} catch (error) {
				log.error(`fetch 拦截异常（脚本 ${rule.scriptName}），降级为放行原请求:`, error?.message ?? error);
				// 脚本已炸：用当前 request（可能被前置脚本改过）继续整链，不让它阻断网络
				return run(depth + 1);
			}
			// 脚本返回 undefined = 它没代发、希望框架代发；返回 Response = 它已代发或自行构造。
			return out === undefined ? next() : out;
		};
		return run(0);
	}

	/**
	 * 加载所有脚本包。
	 * @param {object} opts
	 * @param {(name: string) => {installed: boolean, version?: string}} [opts.resolvePlugin]
	 */
	async function loadAll({ resolvePlugin } = {}) {
		const { packages, errors, root: scanRoot } = scanPackages({ profile: profileName, resolvePlugin, root });
		for (const error of errors) {
			log.warn(`脚本目录扫描异常: ${error.error}`);
		}
		const summary = { loaded: 0, mismatch: [], disabled: [], invalid: [], failed: [], total: packages.length, root, packages: [] };

		packagesSnapshot = packages;

		for (const pkg of packages) {
			// 双平面：server 包现在加载；client 包记录后交给 client bundle
			summary.packages.push(pkg);
			if (pkg.plane !== 'server_scripts') continue;
			switch (pkg.status) {
				case 'mismatch':
					summary.mismatch.push(pkg);
					log.warn(`脚本包 ${pkg.name} 失配: ${pkg.reasons.join('; ')}`);
					host.notify(pkg.name, `脚本包失配: ${pkg.reasons.join('; ')}`, 'warning');
					// 失配时摘除其历史账本条目，避免残留 patch 污染
					host.removeLedgerEntries(pkg.name);
					continue;
				case 'disabled':
					summary.disabled.push(pkg);
					log.info(`脚本包 ${pkg.name} 已禁用: ${pkg.reasons.join('; ')}`);
					continue;
				case 'invalid':
					summary.invalid.push(pkg);
					log.error(`脚本包 ${pkg.name} 非法: ${pkg.reasons.join('; ')}`);
					host.notify(pkg.name, `脚本包非法: ${pkg.reasons.join('; ')}`, 'error');
					continue;
				case 'empty':
					summary.disabled.push(pkg);
					continue;
			}
			// status === 'ok'
			for (const script of pkg.scripts) {
				try {
					await loadServerScript(pkg, script.file);
					summary.loaded++;
				} catch (error) {
					// 故障隔离：脚本异常只禁用自己，绝不拖垮 DSH 启动
					quarantine(script.name, error?.stack ?? String(error));
					summary.failed.push({ pkg: pkg.name, script: script.name, reason: String(error?.message ?? error) });
				}
			}
		}
		return summary;
	}

	/** 加载单个 server 脚本（ESM 动态导入）。 */
	async function loadServerScript(pkg, file) {
		const scriptName = file.replace(/\.js$/, '');
		const scriptPath = join(pkg.dir, file);
		// ?v=mtime：文件改过就必须拿到新代码（ESM 按 URL 缓存），否则「改脚本 → 重载」会静默无效
		const stamp = statSync(scriptPath).mtimeMs;
		// ESM 加载前先查 CommonJS 记号：`require is not defined in ES module scope`
		// 是运行期错误，node --check 查不出来，真跑起来只会变成一句「脚本已隔离」。
		const source = readFileSync(scriptPath, 'utf8');
		const cjsHits = findCommonJsTokens(source);
		if (cjsHits.length > 0) {
			throw new Error(`脚本用了 CommonJS 记号（${cjsHits.map((h) => h.token).join('、')}），但脚本包按 ES module 加载：请改用 import / export`);
		}
		const mod = await import(`${pathToFileURL(scriptPath).href}?v=${stamp}`);
		const exporter = mod.default ?? mod;
		// api 实例绑定脚本身份
		const api = createScriptApi({
			name: scriptName,
			plane: 'server',
			target: pkg.target,
			host: {
				ctx,
				get debug() {
					return debugEnabled;
				},
				addHook: (n, e, h) => addHook(n, e, h),
				patchService: (n, s, m) => patchService(n, s, m),
				wrapFetch: (n, m, h) => wrapFetch(n, m, h),
				createIdleSignal,
				wrapResponseBody,
				writeOverride: (n, p, v) => writeOverride(n, p, v),
				log,
				notify: host.notify
			}
		});
		// 脚本导出 activate(api) 或默认导出函数
		const activate = typeof exporter === 'function' ? exporter : exporter?.activate;
		if (typeof activate !== 'function') {
			throw new Error('脚本必须导出 activate(api) 函数（或默认导出函数）');
		}
		await activate(api);
		loadedScripts.set(scriptName, { pkg, api });
		log.info(`脚本加载成功: ${pkg.name}/${scriptName} → ${pkg.target}`);
	}

	/** 卸载全部钩子（重载用）。 */
	function unloadAll() {
		disposeBridges();
		hooks.clear();
		// 服务补丁：先还原再清表（顺序反了 cleanup 就找不到 record 了）。
		for (const record of [...servicePatches.values()]) {
			for (const entry of [...record.entries]) entry.dispose();
		}
		servicePatches.clear();
		// fetch 规则全清 + 还原全局 fetch（卸载即净，不留补丁）。
		fetchRules.length = 0;
		uninstallFetchPatch();
		loadedScripts.clear();
	}

	/**
	 * 收集 client 平面脚本源码（下发浏览器执行用）。
	 * 只返回状态 ok 的 client 包；每项 { name, target, files: [{file, code}] }。
	 */
	function collectClientScripts({ resolvePlugin } = {}) {
		const { packages } = scanPackages({ profile: profileName, root, resolvePlugin });
		const out = [];
		for (const pkg of packages) {
			if (pkg.plane !== 'client_scripts' || pkg.status !== 'ok') continue;
			const files = [];
			for (const script of pkg.scripts) {
				try {
					files.push({ file: script.file, code: readFileSync(join(pkg.dir, script.file), 'utf8') });
				} catch (error) {
					log.warn(`读取 client 脚本 ${pkg.name}/${script.file} 失败: ${error?.message ?? error}`);
				}
			}
			out.push({ name: pkg.name, target: pkg.target, manifest: pkg.manifest, files });
		}
		return out;
	}

	return {
		loadAll,
		unloadAll,
		emit,
		quarantine,
		patchService,
		collectClientScripts,
		get state() {
			return {
				loadedScripts: [...loadedScripts.keys()],
				failed: [...failed],
				hooks: hooks.size,
				servicePatches: [...servicePatches.entries()].map(([name, record]) => ({ name, scripts: record.entries.map((e) => e.script) })),
				fetchRules: fetchRules.map((r) => r.scriptName),
				fetchPatched,
				bridges: [...bridges.keys()],
				packages: packagesSnapshot
			};
		}
	};
}
