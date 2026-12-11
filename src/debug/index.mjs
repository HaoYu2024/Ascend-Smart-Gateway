/**
 * 调测沙盒的对外入口（代码调测用）。
 *
 * 三种用法：
 *   1. 进程内（推荐给智能体 / 回归脚本）：
 *        const { createSandbox } = await import('./src/debug/index.mjs');
 *        const sandbox = createSandbox({ store, config, registry });
 *        const result = await sandbox.run({ actor: { role: 'admin', scope: 'platform', ... },
 *                                           scenarioId: 'chat', params: { prompt: '你好' }, modelId: 'qwen-general' });
 *   2. 进程内只发一次请求：
 *        const { executeChat } = await import('./src/debug/executor.mjs');
 *   3. 走 HTTP（推荐给外部脚本 / CI）：
 *        const { createDebugClient } = await import('./src/debug/index.mjs');
 *        const client = createDebugClient({ baseUrl: 'http://127.0.0.1:3333', token });
 */
import { Sandbox } from './sandbox.mjs';
import { executeChat } from './executor.mjs';
import { createDebugClient } from './sdk.mjs';
import {
  coerceParams,
  ensureScenarios,
  getScenario,
  listScenarios,
  publicScenario,
  registerScenario,
  PARAM_TYPES,
  RESULT_KINDS,
} from './scenarios/index.mjs';
import { summarizeSamples } from './stats.mjs';

ensureScenarios();

/** 由网关上下文创建沙盒（main.mjs 与测试共用） */
export function createSandbox({ store, config, registry, metering = null, version = null }) {
  ensureScenarios();
  return new Sandbox({ store, config, registry, metering, version });
}

export {
  Sandbox,
  executeChat,
  createDebugClient,
  registerScenario,
  listScenarios,
  getScenario,
  publicScenario,
  coerceParams,
  summarizeSamples,
  PARAM_TYPES,
  RESULT_KINDS,
};
