/**
 * 内置场景注册表。
 *
 * 扩展方式：在 scenarios/ 下新增一个文件，导出场景对象，然后在下面 import + register。
 * 前端不需要改任何代码 —— 场景声明里的 params / resultKind 会驱动表单与结果面板。
 */
import { registerScenario, listScenarios, getScenario, publicScenario, coerceParams, PARAM_TYPES, RESULT_KINDS } from '../catalog.mjs';
import chat from './chat.mjs';
import routePreview from './route-preview.mjs';
import batch from './batch.mjs';
import protocolConvert from './protocol-convert.mjs';
import endpointProbe from './endpoint-probe.mjs';
import serviceProbe from './service-probe.mjs';

let registered = false;

/** 幂等注册：测试/嵌入式调用可能多次 import */
export function ensureScenarios() {
  if (registered) return;
  for (const scenario of [chat, routePreview, batch, protocolConvert, endpointProbe, serviceProbe]) {
    registerScenario(scenario);
  }
  registered = true;
}

ensureScenarios();

export {
  registerScenario,
  listScenarios,
  getScenario,
  publicScenario,
  coerceParams,
  PARAM_TYPES,
  RESULT_KINDS,
};
