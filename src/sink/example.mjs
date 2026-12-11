/**
 * 参考实现：把流水追加成 NDJSON 文件（一行一条）。
 *
 * 这个文件是给二次开发当模板用的，刻意只用了 node 内置模块，逻辑保持最短：
 *
 *   * `ensure()`  创建目录、打开文件句柄 —— 失败立刻抛，框架会把 sink 标成 down；
 *   * `write()`   按行追加，`requestId` 写进每一行；这个示例文件本身不去重，重复行可能出现；
 *   * `close()`   冲刷并关闭句柄。
 *
 * 重试、超时和停止期间可能重复投递。真正对接主库时，必须换成目标库原子唯一约束，
 * 例如一次批量 `insert ... on conflict (request_id) do nothing`
 * 即可，其余部分（积压、重试、超时、游标）都由框架负责，不需要在这里实现。
 *
 * 输出路径：`SMART_GATE_BACKFILL_FILE` 环境变量，默认 `./data/backfill.ndjson`。
 * 想写死自己的配置，就复制这个文件改成读 config 的写法。
 */
import { createWriteStream, mkdirSync } from 'node:fs';
import path from 'node:path';
import { Sink } from './port.mjs';

export class NdjsonFileSink extends Sink {
  constructor({ file = './data/backfill.ndjson', id = 'ndjson-file' } = {}) {
    super();
    this.file = path.resolve(file);
    this.id = id;
    this.stream = null;
  }

  describe() {
    return {
      id: this.id,
      type: 'ndjson-file',
      capabilities: { idempotentKeys: false, batch: true },
    };
  }

  async ensure() {
    mkdirSync(path.dirname(this.file), { recursive: true });
    this.stream = createWriteStream(this.file, { flags: 'a', encoding: 'utf8' });
    await new Promise((resolve, reject) => {
      this.stream.once('open', resolve);
      this.stream.once('error', reject);
    });
  }

  async write(batch, { signal } = {}) {
    if (signal?.aborted) throw new Error('aborted before write');
    if (!this.stream) throw new Error('sink 未 ensure()：文件句柄不存在');
    const text = `${batch.map((entry) => JSON.stringify(entry)).join('\n')}\n`;
    await new Promise((resolve, reject) => {
      this.stream.write(text, (err) => (err ? reject(err) : resolve()));
    });
    return { accepted: batch.length };
  }

  async close() {
    if (!this.stream) return;
    const stream = this.stream;
    this.stream = null;
    await new Promise((resolve) => stream.end(resolve));
  }
}

export default new NdjsonFileSink({
  file: process.env.SMART_GATE_BACKFILL_FILE || './data/backfill.ndjson',
  id: 'ndjson-file',
});
