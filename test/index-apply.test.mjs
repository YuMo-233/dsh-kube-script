/**
 * 插件入口 apply() 的冒烟测试。
 *
 * 面板 404 / 侧边栏入口消失这类「装上了但像没装」的问题，根因通常在 apply 抛了异常：
 * cordis 会把整个插件回滚，于是路由、槽位全没了，日志里只有一行。
 * 这里用一个 stub ctx 完整跑一遍 apply，断言：
 *   - 不抛异常
 *   - 注册了面板路由（路径固定为 /dsh-kube-script/panel）
 *   - 注册了随包技能 provider
 *   - 脚本根目录建好了
 */
import assert from 'node:assert';
import { existsSync, rmSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { EventEmitter } from 'node:events';

// 插件用 DSH_HOME 定位脚本目录，先指到临时目录，别碰真实的 ~/.dsh
const home = mkdtempSync(join(tmpdir(), 'dsh-kube-script-apply-'));
process.env.DSH_HOME = home;

const { apply, name } = await import('../index.js');

const routes = [];
const providers = [];
const logs = [];
const logger = {
	info: (...a) => logs.push(['info', a.map(String).join(' ')]),
	warn: (...a) => logs.push(['warn', a.map(String).join(' ')]),
	error: (...a) => logs.push(['error', a.map(String).join(' ')]),
	debug: () => {}
};

/** 最小 ctx：只需要 apply 真正碰到的那几个面。 */
const ctx = {
	logger,
	get(key) {
		if (key === 'profileContext') return { name: 'desktop', patchPath: join(home, 'patch.yml'), dir: join(home, 'profile') };
		if (key === 'notify') return undefined;
		if (key === 'skills') return undefined;
		return undefined;
	},
	// inject 只用于等服务和挂效果：这里立刻执行回调，effect 立刻执行副作用
	inject(names, cb) {
		const target = Array.isArray(names) ? names : [names];
		const scope = {
			webServer: {
				register(route) {
					routes.push(route);
					return () => {};
				}
			},
			skills: {
				registerProvider(create) {
					providers.push(create({ signal: null, invalidate() {} }));
					return () => {};
				}
			},
			effect(fn) { return fn(); },
			get: ctx.get
		};
		cb(scope);
		return { dispose() {} };
	},
	effect(fn) { return fn(); }
};

assert.strictEqual(name, 'dsh-kube-script');
apply(ctx, {});

// ---- 面板路由 ----
assert.strictEqual(routes.length, 1, 'apply 应注册一个 HTTP 路由');
assert.strictEqual(routes[0].kind, 'exact');
assert.strictEqual(routes[0].path, '/dsh-kube-script/panel');
assert.strictEqual(routes[0].auth, 'anonymous',
	'面板路由必须显式声明匿名：DSH 0.2.2-rc.2 起路由默认 auth: required，漏写会整条 401');
assert.strictEqual(typeof routes[0].handler, 'function');

// ---- 随包技能 ----
assert.strictEqual(providers.length, 1, 'apply 应挂上随包技能 provider');
assert.strictEqual(providers[0].name, 'dsh-kube-script');
const [candidate] = await providers[0].list();
assert.strictEqual(candidate.name, 'dsh-kube-script');

// ---- 脚本根目录（启动是异步的，等一拍）----
await new Promise((r) => setTimeout(r, 200));
assert(existsSync(join(home, 'dsh-kube-script', 'server_scripts')), '应创建 server_scripts');
assert(existsSync(join(home, 'dsh-kube-script', 'client_scripts')), '应创建 client_scripts');

/** 调一次面板 handler；body 会像宿主那样推进 req，模拟 0.2.2-rc.2 之后“handler 自己读流”的派发。 */
async function callPanel({ method, body }) {
	return new Promise((resolve, reject) => {
		const req = new EventEmitter();
		req.method = method;
		const res = {
			status: 0,
			payload: null,
			writeHead(status) { this.status = status; },
			end(text) {
				try { resolve({ status: this.status, body: JSON.parse(text) }); }
				catch (error) { reject(error); }
			}
		};
		routes[0].handler(req, res).catch(reject);
		if (body !== undefined) queueMicrotask(() => {
			req.emit('data', Buffer.from(body, 'utf8'));
			req.emit('end');
		});
	});
}

// ---- 面板 GET 能出 JSON，且带上脚本包状态 ----
const body = await callPanel({ method: 'GET' });
assert.strictEqual(body.status, 200);
assert.strictEqual(body.body.ok, true);
assert.strictEqual(typeof body.body.root, 'string');
assert(Array.isArray(body.body.state.packages), '面板数据应包含脚本包列表');

// ---- POST 读得到 JSON body：DSH 0.2.2-rc.2 起宿主不再预读请求体，这条是回归点 ----
{
	const res = await callPanel({ method: 'POST', body: JSON.stringify({ action: 'setDebug', value: true }) });
	assert.strictEqual(res.status, 200, `setDebug 应成功，实际返回 ${res.status}: ${JSON.stringify(res.body)}`);
	assert.strictEqual(res.body.ok, true);
	assert.strictEqual(res.body.debug, true);
}

// ---- 未知 action 回 400，不吹异常 ----
{
	const res = await callPanel({ method: 'POST', body: JSON.stringify({ action: 'nope' }) });
	assert.strictEqual(res.status, 400);
	assert.strictEqual(res.body.ok, false);
}

// ---- 不支持的 method 回 405 ----
{
	const res = await callPanel({ method: 'PUT' });
	assert.strictEqual(res.status, 405);
	assert.strictEqual(res.body.ok, false);
}

// ---- body 不是 JSON：handler 自己兕住，回 500 而不是漏给宿主弃发 ----
{
	const res = await callPanel({ method: 'POST', body: '{not json' });
	assert.strictEqual(res.status, 500, `坏 body 应被兕住，实际 ${res.status}`);
	assert.strictEqual(res.body.ok, false);
}
rmSync(home, { recursive: true, force: true });
console.log('index apply tests OK');
