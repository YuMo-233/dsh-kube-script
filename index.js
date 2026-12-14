/**
 * dsh-kube-script — DSH 插件修改者主插件（server 平面）
 *
 * 职责：
 * 1. 创建 host（脚本加载器 + 故障隔离 + 原语 host 端）
 * 2. 注册管理面板 HTTP API（面板数据读写走同源路由）
 * 3. 启动时扫描 DSH_HOME/dsh-kube-script/ 并加载 server 脚本
 *
 * 命名血缘：灵感来自 Minecraft 的 KubeJS（用独立脚本定制别人的模组、不改模组源码），
 * 但与本插件无关——这里定制的是 DSH 插件。插件只提供「脚本包」这一层，
 * 不注册任何工具、不声明 agent 预设；AI 需要知道怎么用它时，读随包分发的
 * 同名技能（lib/skill.js 把它作为 skill provider 挂上 ctx.skills）。
 */
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { createHost } from './host.js';
import { createPluginResolver } from './lib/resolve.js';
import { scriptsRoot, dshHome } from './lib/shared.js';
import { readLedger } from './lib/patch-ledger.js';
import { registerSkill } from './lib/skill.js';

const PLUGIN_NAME = 'dsh-kube-script';
const PANEL_ROUTE = '/dsh-kube-script/panel';

/** 读 JSON body（webServer.register handler 用）。 */
function readJsonBody(req) {
	return new Promise((resolve, reject) => {
		const chunks = [];
		req.on('data', (chunk) => chunks.push(chunk));
		req.on('end', () => {
			if (chunks.length === 0) return resolve({});
			try {
				resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')));
			} catch (error) {
				reject(new Error(`JSON body 解析失败: ${error.message}`));
			}
		});
		req.on('error', reject);
	});
}

/** 统一 JSON 响应。 */
function sendJson(res, status, data) {
	res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' });
	res.end(JSON.stringify(data));
}

export const name = PLUGIN_NAME;

export function apply(ctx, config) {
	// ---- 基础依赖 ----
	// ctx.logger 是 cordis 内置服务，一定可用；不要写 ctx.console / ctx.config 这类
	// 未提供属性——cordis 的 ctx Proxy 会直接抛 `cannot get property "x" without inject`，
	// `??` / `?.` 都挡不住，apply 会当场失败。
	const logger = ctx.logger;

	// ---- 随包技能 ----
	// 技能是「AI 怎么用这个插件」的说明书。它能随插件分发（官方 dsh-badge 就是
	// 这么做的），不需要用户另外去 skills 目录里放一份。挂在 ctx.skills 上后，
	// 会话技能目录里就会出现 dsh-kube-script。
	registerSkill(ctx, logger);
	// 配置：行 config.debug（patch.yml 的 config 段），缺省 false
	let debug = Boolean(config?.debug ?? false);

	// ---- profile / patch.yml 定位 ----
	// 优先用 profileContext 服务（profile-boot 提供：{name, patchPath, dir, home, ...}）；
	// 否则回退 ~/.dsh/profiles/desktop
	let profileName = 'desktop';
	let patchPath = join(dshHome(), 'profiles', profileName, 'cordis.patch.yml');
	let profileDir = join(dshHome(), 'profiles', profileName);
	try {
		const profileContext = ctx.get('profileContext');
		if (typeof profileContext?.name === 'string' && profileContext.name !== '') profileName = profileContext.name;
		if (typeof profileContext?.patchPath === 'string') patchPath = profileContext.patchPath;
		if (typeof profileContext?.dir === 'string' && profileContext.dir !== '') profileDir = profileContext.dir;
		else profileDir = join(dshHome(), 'profiles', profileName);
	} catch { /* 尽力推断 */ }

	// 目标插件版本解析：先试 profile 的 node_modules，再退回 patch.yml 里的绝对路径线索
	const resolvePlugin = createPluginResolver({ profileDir, patchPath, logger });

	// ---- host 组装 ----
	const notify = {
		send(_name, message, level) {
			// 尽力而为：有 notify 服务就转发，否则只落日志
			try {
				const service = ctx.get('notify');
				if (service?.send) {
					service.send({ title: PLUGIN_NAME, message, level });
					return;
				}
			} catch { /* 忽略 */ }
			logger.info?.(`[${PLUGIN_NAME}] ${message}`);
		}
	};
	const host = createHost({ ctx, logger, profileName, patchPath, notify });

	// ---- 管理面板 HTTP API ----
	ctx.inject(['webServer'], (child) => {
		child.effect(() => child.webServer.register({
			kind: 'exact',
			path: PANEL_ROUTE,
			// DSH 0.2.2-rc.2 起 webServer 路由默认 auth: 'required'（无凭据一律 401）。
			// 面板契约是「本机 curl / AI 直连、不带 cookie」，所以显式声明匿名；
			// 调用来源仍由宿主的 Host/Origin 栅栏把关，监听地址本身也只有本机接口。
			// 漏写这一行，面板在 DSH ≥ 0.2.2-rc.2 上就整体 401、彻底失效。
			auth: 'anonymous',
			handler: async (req, res) => {
				try {
					if (req.method === 'GET') {
						sendJson(res, 200, {
							ok: true,
							root: scriptsRoot(),
							profile: profileName,
							debug,
							state: host.state,
							clientScripts: host.collectClientScripts({ resolvePlugin }),
							ledger: readLedger(patchPath)
						});
						return;
					}
					if (req.method === 'POST') {
						const body = await readJsonBody(req);
						if (body.action === 'reload') {
							host.unloadAll();
							const summary = await host.loadAll({ profile: profileName, resolvePlugin });
							sendJson(res, 200, { ok: true, summary, state: host.state });
							return;
						}
						// 启用/禁用脚本包：写回 manifest.json 的 disabled 字段后重载
						if (body.action === 'setEnabled') {
							const pkg = host.state.packages.find((p) => p.name === body.name);
							if (!pkg) {
								sendJson(res, 404, { ok: false, error: `脚本包不存在: ${String(body.name)}` });
								return;
							}
							const manifestPath = join(pkg.dir, 'manifest.json');
							const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'));
							manifest.disabled = body.enabled === false;
							writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`, 'utf8');
							host.unloadAll();
							const summary = await host.loadAll({ profile: profileName, resolvePlugin });
							logger.info?.(`[${PLUGIN_NAME}] 脚本包 ${pkg.name} 已${manifest.disabled ? '禁用' : '启用'}`);
							sendJson(res, 200, { ok: true, disabled: manifest.disabled, summary, state: host.state });
							return;
						}
						if (body.action === 'setDebug') {
							debug = Boolean(body.value);
							sendJson(res, 200, { ok: true, debug });
							return;
						}
						sendJson(res, 400, { ok: false, error: `未知 action: ${String(body.action)}` });
						return;
					}
					sendJson(res, 405, { ok: false, error: `method ${req.method} 不支持` });
				} catch (error) {
					sendJson(res, 500, { ok: false, error: String(error?.stack ?? error) });
				}
			}
		}), `${PLUGIN_NAME}: panel data API`);
	});

	// ---- 启动加载（异步执行，绝不阻塞/拖垮 DSH 启动） ----
	const start = async () => {
		try {
			mkdirSync(scriptsRoot(), { recursive: true });
			mkdirSync(join(scriptsRoot(), 'server_scripts'), { recursive: true });
			mkdirSync(join(scriptsRoot(), 'client_scripts'), { recursive: true });
			const summary = await host.loadAll({ profile: profileName, resolvePlugin });
			logger.info?.(`[${PLUGIN_NAME}] server 脚本加载完成: ${summary.loaded} loaded, ${summary.mismatch.length} mismatch, ${summary.disabled.length} disabled, ${summary.invalid.length} invalid, ${summary.failed.length} failed`);
			for (const pkg of summary.packages) {
				logger.info?.(`[${PLUGIN_NAME}]  ├ ${pkg.name} [${pkg.status}] target=${pkg.target}${pkg.targetVersion ? `@${pkg.targetVersion}` : ''} ${pkg.reasons.length ? `· ${pkg.reasons.join('; ')}` : ''}`);
			}
		} catch (error) {
			logger.error?.(`[${PLUGIN_NAME}] 启动加载失败（不影响 DSH 运行）:`, error?.stack ?? error);
		}
	};
	Promise.resolve().then(start);
}
