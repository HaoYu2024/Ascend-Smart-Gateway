/**
 * 结构化日志。默认输出到 stdout，可选写入文件。
 * 采用单行 JSON 便于采集，同时提供人类可读的紧凑模式（LOG_FORMAT=pretty）。
 */
const LEVELS = { debug: 10, info: 20, warn: 30, error: 40, silent: 99 };

let currentLevel = LEVELS[process.env.SMART_GATE_LOG_LEVEL || 'info'] ?? LEVELS.info;
let pretty = process.env.SMART_GATE_LOG_FORMAT === 'pretty';

export function configureLogging({ level, format } = {}) {
  if (level && LEVELS[level]) currentLevel = LEVELS[level];
  if (format) pretty = format === 'pretty';
}

function emit(level, message, fields) {
  if (LEVELS[level] < currentLevel) return;
  const ts = new Date().toISOString();
  if (pretty) {
    const suffix = fields && Object.keys(fields).length > 0 ? ` ${JSON.stringify(fields)}` : '';
    const line = `${ts.slice(11, 23)} ${level.toUpperCase().padEnd(5)} ${message}${suffix}`;
    (level === 'error' ? process.stderr : process.stdout).write(`${line}\n`);
    return;
  }
  const record = { ts, level, msg: message, ...fields };
  (level === 'error' ? process.stderr : process.stdout).write(`${JSON.stringify(record)}\n`);
}

export const log = {
  debug: (msg, fields) => emit('debug', msg, fields),
  info: (msg, fields) => emit('info', msg, fields),
  warn: (msg, fields) => emit('warn', msg, fields),
  error: (msg, fields) => emit('error', msg, fields),
  child(base) {
    return {
      debug: (msg, fields) => emit('debug', msg, { ...base, ...fields }),
      info: (msg, fields) => emit('info', msg, { ...base, ...fields }),
      warn: (msg, fields) => emit('warn', msg, { ...base, ...fields }),
      error: (msg, fields) => emit('error', msg, { ...base, ...fields }),
    };
  },
};
