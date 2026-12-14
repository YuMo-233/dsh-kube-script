/**
 * 清单（package.json）回归锁。
 *
 * 防两件事：
 *  1. 版本号 / engines.dsh 漂移：面板路由在 DSH 0.2.2-rc.2 起默认要鉴权，
 *     而 engines.dsh 决定这个插件还能不能被加载。声明写低了 0.3.0 会被 engines
 *     门挡在门外，插件整个消失，比 401 更彻底；写高了会把老版本 DSH 误拒。
 *  2. @deepseek-ai/cordis 之类宿主自带的公共包被写进 dependencies：
 *     pnpm 会按硬依赖再装一份覆盖宿主的，市场插件卡上常驻告警，
 *     宿主永远提供 cordis，插件运行时也不 import 它（只有一行 JSDoc 类型注解）。
 */
import assert from 'node:assert';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const pkg = JSON.parse(readFileSync(fileURLToPath(new URL('../package.json', import.meta.url)), 'utf8'));

assert.strictEqual(pkg.name, 'dsh-kube-script');
assert.strictEqual(pkg.version, '0.2.1', '发版时必须同步版本号，tarball 安装 URL 也按 tag 走');

assert.ok(pkg.engines && typeof pkg.engines.dsh === 'string' && pkg.engines.dsh !== '',
	'必须声明 engines.dsh：它决定宿主认不认这个插件，缺声明时版本门只能靠猜');
assert.ok(/^>=/.test(pkg.engines.dsh), `engines.dsh 写下限即可，别收窄成某个具体版本：${pkg.engines.dsh}`);
assert.ok(pkg.engines.node, 'node 引擎下限保留');
const deps = pkg.dependencies ?? {};
const leaked = Object.keys(deps).filter((name) => name.startsWith('@deepseek-ai/'));
assert.deepStrictEqual(leaked, [],
	`dependencies 里出现宿主公共包会导致重复安装与告警：${leaked.join(', ')}。宿主提供，插件也不用`);
const peers = Object.keys(pkg.peerDependencies ?? {});
assert.ok(!peers.includes('@deepseek-ai/cordis'),
	'cordis 不需要声明成 peer：运行时零 import，声明了反而让人以为有硬依赖');

console.log('manifest tests OK');
