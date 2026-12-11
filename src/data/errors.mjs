/**
 * 数据源错误：区分"参数写错"（caller 的锅）与"取数失败"（数据源的锅）。
 *
 * 单独一个文件是为了让适配器（adapters/*）和编排层（source.mjs）都能引用它，
 * 又不产生 `source.mjs → adapters → source.mjs` 的循环依赖。
 */
export class SourceError extends Error {
  constructor(code, message, { sourceId = null, retryable = false } = {}) {
    super(message);
    this.name = 'SourceError';
    this.code = code;
    this.sourceId = sourceId;
    this.retryable = retryable;
  }
}
