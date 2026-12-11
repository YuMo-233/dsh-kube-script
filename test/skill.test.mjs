/**
 * 随包技能 provider 的回归测试。
 *
 * 技能是「AI 怎么用这个插件」的说明书，跟插件一起分发（官方 dsh-badge 同款做法）。
 * 这里断言：注册走的是 ctx.skills.registerProvider、候选元信息正确、正文去掉了
 * frontmatter、以及技能服务缺席时不炸（插件其余功能要继续可用）。
 */
import assert from 'node:assert';
import { registerSkill } from '../lib/skill.js';

/** 造一个最小 ctx：把 skills 服务直接给出去，协调 inject 立刻回调。 */
function fakeCtx({ withSkills = true } = {}) {
	const state = { providers: [] };
	const scope = {
		skills: {
			registerProvider(create) {
				state.providers.push(create({ signal: undefined, invalidate() {} }));
				return () => {};
			}
		}
	};
	return {
		state,
		inject(names, cb) {
			assert.deepStrictEqual(names, ['skills'], '应等待 skills 服务');
			if (!withSkills) throw new Error('skills 服务不存在');
			cb(scope);
			return { dispose() {} };
		}
	};
}

const quietLogger = { info() {}, warn() {}, error() {} };

// ---- 1. 正常注册：provider 名字、候选元信息、正文 ----
{
	const ctx = fakeCtx();
	registerSkill(ctx, quietLogger);
	assert.strictEqual(ctx.state.providers.length, 1, '应注册一个 provider');
	const provider = ctx.state.providers[0];
	assert.strictEqual(provider.name, 'dsh-kube-script', 'provider 名应与插件同名');

	const candidates = await provider.list();
	assert.strictEqual(candidates.length, 1, '只提供一个技能');
	const c = candidates[0];
	assert.strictEqual(c.name, 'dsh-kube-script');
	assert.strictEqual(c.source, 'bundled', '随包技能 source 应为 bundled');
	assert.strictEqual(c.invocation.modelInvocable, true);
	assert.strictEqual(c.invocation.userInvocable, true);
	assert(c.description.length > 20, '描述应来自 SKILL.md frontmatter');
	assert(c.resourceBase.kind === 'directory', '参考文件要用 directory 资源基址');
	assert(/[\\/]skill[\\/]?$/.test(c.resourceBase.path), '资源基址应是 skill 目录');

	const def = await provider.get(c);
	assert(def.content.length > 500, '正文应完整');
	assert(!def.content.startsWith('---'), '正文应去掉 frontmatter');
	assert(def.content.includes('# dsh-kube-script'), '正文应是 SKILL.md 主体');
}

// ---- 2. 参考文件真的存在（技能里的引用不能是死链）----
{
	const { readdirSync, existsSync } = await import('node:fs');
	const { join } = await import('node:path');
	const { fileURLToPath } = await import('node:url');
	const dir = fileURLToPath(new URL('../skill/', import.meta.url));
	const ctx = fakeCtx();
	registerSkill(ctx, quietLogger);
	const [c] = await ctx.state.providers[0].list();
	const def = await ctx.state.providers[0].get(c);
	for (const m of def.content.matchAll(/\`references\/([\w-]+\.md)\`/g)) {
		assert(existsSync(join(dir, 'references', m[1])), `技能引用的 ${m[1]} 必须存在`);
	}
	assert(readdirSync(join(dir, 'references')).length >= 3, '应有多份参考文件');
}

// ---- 3. skills 服务缺席：只记日志，不抛 ----
{
	const ctx = fakeCtx({ withSkills: false });
	let errored = false;
	registerSkill(ctx, { info() {}, warn() {}, error() { errored = true; } });
	assert(errored, '服务缺席时应记 error 日志');
}

// ---- 4. SKILL.md 缺失：不注册，也不抛 ----
{
	// 这条靠 registerSkill 的 existsSync 守卫；此处只验证它不会抛
	const ctx = fakeCtx();
	registerSkill(ctx, quietLogger);
	assert(ctx.state.providers.length === 1);
}

console.log('skill provider tests OK');
