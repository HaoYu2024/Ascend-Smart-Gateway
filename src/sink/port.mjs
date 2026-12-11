/**
 * 出站端口（Sink）：把本地已落库的请求流水推送到客户的主库 / 数仓 / 平台接口。
 *
 * ## 为什么单独一个端口
 *
 * 网关里有两类数据访问，失败语义正好相反：
 *
 *   * `StorePort`（配置与身份：租户/用户/业务/密钥/模型/端点）
 *     在请求热路径上同步读取，不可用就只能拒服务，且本地必须常驻一份投影。
 *   * `SinkPort`（遥测出站：请求流水）
 *     在请求之外异步批量推送，允许积压、允许丢弃、允许重试。
 *
 * 用一条 "Database" 接口同时描述两者，实现方只能靠猜"这个 insert 失败了我该抛还是不抛"。
 * 所以这里只定义"推出去"这一件事。
 *
 * ## 契约（实现方必须满足）
 *
 * 1. **至少一次**：`write(batch)` 返回成功之前，框架不会丢弃该批次，也不会推进游标；
 *    因此同一条流水可能被投递多次。
 * 2. **目标库必须按 requestId 幂等去重**：batch 里每条都有 `requestId`（本地表里唯一），
 *    实现方必须在目标库用唯一键/事务做原子去重（`insert ... on conflict (request_id) do nothing` 之类）。
 *    超时或进程停止时，目标端可能已提交但确认未到；框架会重投，所以仅靠框架无法避免重复写入。
 * 3. **不阻塞**：框架已经在独立任务里调用 `write`，实现方可以放心做慢 IO；
 *    但**必须**遵守传入的 `signal`，否则只会撞上框架的 timeout 并被判失败；abort 不保证目标端回滚，
 *    幂等去重仍是目标库的责任。
 * 4. **批次是"整批或整批不投"**：`write` 抛错 = 整批未接受，框架会整批重投
 *    （已接受过的条目因此可能重复，这正是第 1、2 条存在的原因）。
 *    若只接受了一部分，返回 `{ accepted, rejected: [{ requestId, retryable }] }`：
 *      * 只要还有 `retryable !== false` 的条目，框架仍按"整批失败"重投；
 *      * 全部 `retryable === false` 时，框架记为已投递并计入 `rejected`。
 * 5. **不要吞异常**：把错误信息放在 `Error.message` 里，它会出现在 `/metrics` 与日志中。
 *
 * ## 实现方最小骨架
 *
 * ```js
 * import { Sink } from './port.mjs';
 *
 * export default class MySink extends Sink {
 *   describe() {
 *     return { id: 'my-pg', type: 'postgres', capabilities: { idempotentKeys: true, batch: true } };
 *   }
 *   async ensure() { /* 建连、校验表结构；失败直接抛 *\/ }
 *   async write(batch, { signal, timeoutMs }) { /* 插入，重复 requestId 跳过 *\/ }
 *   async close() { /* 关连接 *\/ }
 * }
 * ```
 *
 * 完整示例见 `example.mjs`，一致性验收见 `scripts/conformance.mjs`。
 */

/** 端口版本：实现方可以在 describe() 里回报自己适配的版本 */
export const SINK_PORT_VERSION = 1;

/** 允许的失败策略与溢出策略（配置校验与文档共用一份枚举） */
export const FAILURE_POLICIES = Object.freeze(['retry', 'drop', 'dead_letter', 'stop']);
export const OVERFLOW_POLICIES = Object.freeze(['drop_oldest', 'drop_newest', 'stop_accepting']);

/**
 * Sink 基类。所有方法都可以被覆盖；未覆盖的方法给出安全的默认行为，
 * 这样"只想先跑通一条通路"的二次开发可以先只实现 write()。
 */
export class Sink {
  /** @returns {{id:string, type:string, capabilities?:object}} */
  describe() {
    return { id: 'unnamed', type: 'custom', capabilities: { idempotentKeys: false, batch: true } };
  }

  /** 建立连接、校验目标表结构。失败即抛。 */
  async ensure() {}

  /**
   * 投递一批流水。
   * @param {Array<object>} batch 每条至少含 requestId / modelId / createdAt / status
   * @param {{signal?: AbortSignal, timeoutMs?: number}} ctx
   * @returns {Promise<void|{accepted?:number, rejected?:Array<{requestId:string, retryable?:boolean, reason?:string}>}>}
   */
  async write(batch, ctx) {
    throw new Error('Sink.write() 未实现：请在二次开发中覆盖它');
  }

  /** 进程退出前调用；用于冲刷缓冲、关闭连接。 */
  async close() {}
}

/** 校验一个对象是否满足端口要求（加载客户实现时立刻失败，而不是运行时才炸） */
export function assertSink(sink, source = 'sink') {
  const problems = [];
  if (!sink || typeof sink !== 'object') {
    throw new TypeError(`${source}: 模块必须默认导出一个 Sink 实例或类`);
  }
  for (const method of ['describe', 'write']) {
    if (typeof sink[method] !== 'function') problems.push(`缺少方法 ${method}()`);
  }
  if (problems.length > 0) {
    throw new TypeError(`${source}: 不满足 SinkPort v${SINK_PORT_VERSION} —— ${problems.join('；')}`);
  }
  const info = sink.describe();
  if (!info || typeof info !== 'object' || !info.id) {
    throw new TypeError(`${source}: describe() 必须返回带 id 的对象`);
  }
  return sink;
}
