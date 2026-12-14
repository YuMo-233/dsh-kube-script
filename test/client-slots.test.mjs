/**
 * client 平面槽位挂载的回归测试。
 *
 * 防的是真实发生过的故障：侧边栏「脚本」图标莫名消失。机制是
 *   cordis 的 ctx.inject(inject, cb) 是「以服务为门闩的子 fiber」，cb 里抛错会把
 *   整个 fiber 回滚，连 cb 里早先注册好的侧边栏图 effect 一起拆掉。
 * 旧写法把两处注册塞在同一个 ctx.inject 回调里，于是「main 未声明」这一条异常
 * 顺手把侧边栏也带走了。
 *
 * 这里用假的 window.__ModuleLoader__ / react / ctx 把 bundle 跑起来，断言：
 *   1. 两处槽位都声明好时，各自普通 register 一次，不碰 slots.inject
 *   2. main 注册抛 "is not declared" 时，侧边栏照样挂上（main 退回 slots.inject 等声明）
 *   3. 两处都抛时 apply 不炸（一个界面点挂不上不影响其余功能）
 */
import assert from 'node:assert';

const ROUTE_JSON = { ok: true, debug: false, profile: 'desktop', root: '/tmp', state: { packages: [] }, clientScripts: [], ledger: [] };

/** 造一个假的 react / primitives，只够 bundle 跑起来。 */
function fakeRequire(id) {
	if (id === 'react') {
		return {
			createElement: (type, props, ...children) => ({ type, props, children }),
			useState: (init) => [init, () => {}],
			useCallback: (fn) => fn,
			useEffect: () => {}
		};
	}
	const stub = new Proxy({}, { get: () => () => null });
	return stub;
}

/** 把 client bundle 装进假环境，返回它暴露的 { apply, inject } 和记录下的注册行为。 */
async function loadBundle({ declared, throwOn = [] }) {
	const calls = { register: [], inject: [] };
	const makeCtx = () => ({
		slots: {
			register(spec) {
				if (throwOn.includes(spec.name)) {
					throw new Error(`slot "${spec.name}" is not declared (a parent entry's children table must declare it)`);
				}
				calls.register.push(spec.name);
				return () => {};
			},
			inject(name, cb) {
				calls.inject.push(name);
				if (declared.includes(name)) cb();
				return () => {};
			}
		},
		inject(names, cb) {
			cb(makeCtx());
			return { dispose() {} };
		}
	});
	let bundle = null;
	// 记录注册 id：它必须是裸包名，不能带 '/client' 后缀（见下面第 0 条断言）
	let registeredId = null;
	globalThis.window = {
		__ModuleLoader__: {
			load({ id, factory }) {
				registeredId = id;
				bundle = factory(fakeRequire);
			}
		}
	};
	globalThis.fetch = async () => ({ json: async () => ROUTE_JSON });
	globalThis.document = undefined;
	const source = (await import('node:fs')).readFileSync(new URL('../client.js', import.meta.url), 'utf8');
	// eslint-disable-next-line no-new-func
	new Function('window', 'fetch', 'document', source)(globalThis.window, globalThis.fetch, undefined);
	assert(bundle !== null, 'bundle 应通过 __ModuleLoader__.load 注册');
	bundle.apply(makeCtx());
	await new Promise((r) => setTimeout(r, 0)); // 让 runClientScripts 的微任务落定
	return { calls, bundle, registeredId };
}

// ---- 0. 注册 id 必须是裸包名 ----
// 真实故障：写成 'dsh-kube-script/client' 时，宿主 register() 把它原样存进工厂表，
// 而 arriveScript() 用 boot 图行 id（裸包名）去查，查不到就报
// `loaded without registering "dsh-kube-script"`，侧边栏「脚本」页彻底不显示。
{
	const { registeredId } = await loadBundle({ declared: ['sidebar.panellist', 'main'] });
	assert.strictEqual(registeredId, 'dsh-kube-script', '注册 id 必须是裸包名');
	assert(!String(registeredId).endsWith('/client'), "注册 id 不得带 '/client' 后缀（'/client' 只是 require 的 specifier）");
}

// ---- 1. 两个槽位都在：普通 register，不需要等声明 ----
{
	const { calls } = await loadBundle({ declared: ['sidebar.panellist', 'main'] });
	assert.deepStrictEqual(calls.register.sort(), ['main', 'sidebar.panellist'], '两处都应普通 register');
	assert.deepStrictEqual(calls.inject, [], '槽位已声明时不该走 inject 等待');
}

// ---- 2. main 未声明：侧边栏不能被连带撤掉（真实故障的回归点）----
{
	const { calls } = await loadBundle({ declared: ['sidebar.panellist', 'main'], throwOn: ['main'] });
	assert(calls.register.includes('sidebar.panellist'), 'main 抛错也必须保住侧边栏注册');
	assert(calls.inject.includes('main'), 'main 抛 not declared 后应退回 slots.inject 等声明');
}

// ---- 3. 两处都炸：apply 不抛，只是记录 ----
{
	const { calls } = await loadBundle({ declared: [], throwOn: ['sidebar.panellist', 'main'] });
	assert(calls.register.length === 0, '都未声明时不该有直接注册');
	assert.deepStrictEqual(calls.inject.sort(), ['main', 'sidebar.panellist'], '两处都应退回 inject 等待');
}

// ---- 4. bundle 暴露的 apply/inject 形状 ----
{
	const { bundle } = await loadBundle({ declared: ['sidebar.panellist', 'main'] });
	assert(typeof bundle.apply === 'function', 'apply 必须是函数');
	assert.deepStrictEqual(bundle.inject, ['slots'], 'bundle 依赖 slots 服务');
}

console.log('client slot tests OK');
