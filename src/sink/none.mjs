/**
 * 默认 sink：什么都不做。
 *
 * 这是"零配置、解压即用"的默认值：不联网、不依赖、不引入新的失败面。
 * 只有客户把 `backfill.sink` 配成自己的模块时，出站链路才会真正启动。
 */
import { Sink } from './port.mjs';

export class NoneSink extends Sink {
  describe() {
    return { id: 'none', type: 'none', capabilities: { idempotentKeys: true, batch: true } };
  }

  async write() {
    return { accepted: 0 };
  }
}

export default new NoneSink();
