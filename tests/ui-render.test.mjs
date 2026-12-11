/**
 * 看板渲染冒烟：用无浏览器 DOM 桩跑真实 app.js 的渲染与点击路径。
 *
 * 为什么要有这一条：看板是纯前端手写渲染，模板里写错字段名不会让服务端报错，
 * 只会在浏览器里表现为"点了按钮没反应"。这里把每个页面的渲染函数真实跑一遍，
 * 并模拟点击维度标签 / 数据源故障，确保：
 *   1. 页面能渲染出关键区块；
 *   2. 点击后确实重新取数并重绘；
 *   3. 数据源不可用时展示原因与重试，而不是空白。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import path from 'node:path';

const ROOT = process.cwd();

test('看板渲染：体验/用量/降级/点击重绘 冒烟', () => {
  const output = execFileSync(process.execPath, [path.join(ROOT, '_probe', 'ui-smoke.mjs')], {
    cwd: ROOT,
    encoding: 'utf8',
    timeout: 90_000,
  });
  assert.match(output, /UI 冒烟通过/, output);
  assert.doesNotMatch(output, /^FAIL /m, output);
});
