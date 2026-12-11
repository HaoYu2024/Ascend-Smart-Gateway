/**
 * SSE（Server-Sent Events）读取与写出。
 *
 * 网关必须逐事件转发而不是缓冲整段回答：一旦等到模型生成结束再统一返回，
 * TTFT 指标就失去意义，智能体客户端也会表现为"卡住"。
 */

/** 把上游 ReadableStream 解析为事件序列 */
export async function* readSse(stream) {
  if (!stream) return;
  const reader = stream.getReader();
  const decoder = new TextDecoder('utf-8');
  let buffer = '';
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      let match = nextSeparator(buffer);
      while (match) {
        const block = buffer.slice(0, match.index);
        buffer = buffer.slice(match.index + match.length);
        const event = parseEventBlock(block);
        if (event) yield event;
        match = nextSeparator(buffer);
      }
    }
    buffer += decoder.decode();
    if (buffer.trim().length > 0) {
      const event = parseEventBlock(buffer);
      if (event) yield event;
    }
  } finally {
    try {
      reader.releaseLock();
    } catch {
      /* ignore */
    }
  }
}

function nextSeparator(buffer) {
  const lf = buffer.indexOf('\n\n');
  const crlf = buffer.indexOf('\r\n\r\n');
  if (lf < 0 && crlf < 0) return null;
  if (lf < 0) return { index: crlf, length: 4 };
  if (crlf < 0) return { index: lf, length: 2 };
  return lf < crlf ? { index: lf, length: 2 } : { index: crlf, length: 4 };
}

export function parseEventBlock(block) {
  const raw = block;
  let event = null;
  let id = null;
  const dataLines = [];
  for (const line of block.split(/\r?\n/)) {
    if (!line || line.startsWith(':')) continue;
    const idx = line.indexOf(':');
    const field = idx < 0 ? line : line.slice(0, idx);
    let value = idx < 0 ? '' : line.slice(idx + 1);
    if (value.startsWith(' ')) value = value.slice(1);
    if (field === 'event') event = value;
    else if (field === 'data') dataLines.push(value);
    else if (field === 'id') id = value;
  }
  if (dataLines.length === 0 && !event) return null;
  const data = dataLines.join('\n');
  return { event, id, data, raw };
}

/** 序列化为一个 SSE 事件块 */
export function formatSse({ event = null, data, id = null }) {
  let out = '';
  if (event) out += `event: ${event}\n`;
  if (id) out += `id: ${id}\n`;
  const payload = typeof data === 'string' ? data : JSON.stringify(data);
  for (const line of String(payload).split('\n')) out += `data: ${line}\n`;
  return `${out}\n`;
}

export const SSE_HEADERS = {
  'content-type': 'text/event-stream; charset=utf-8',
  'cache-control': 'no-cache, no-transform',
  connection: 'keep-alive',
  'x-accel-buffering': 'no',
};

/** 断开时安全写出 */
export function writeSse(res, payload) {
  if (res.writableEnded || res.destroyed) return false;
  try {
    res.write(payload);
    return true;
  } catch {
    return false;
  }
}

/**
 * 带背压的写出：慢客户端会返回 false，此时等待 drain。
 * 超过 timeoutMs 仍未 drain，视为客户端不可用，返回 false 让上层中断上游请求。
 * 不处理背压会让慢客户端把内存堆高，长流场景尤其危险。
 */
export function writeSseAsync(res, payload, timeoutMs = 15_000) {
  if (res.writableEnded || res.destroyed) return Promise.resolve(false);
  let ok = false;
  try {
    ok = res.write(payload);
  } catch {
    return Promise.resolve(false);
  }
  if (ok) return Promise.resolve(true);
  return new Promise((resolve) => {
    let settled = false;
    const finish = (value) => {
      if (settled) return;
      settled = true;
      res.off('drain', onDrain);
      res.off('close', onClose);
      clearTimeout(timer);
      resolve(value);
    };
    const onDrain = () => finish(true);
    const onClose = () => finish(false);
    const timer = setTimeout(() => finish(false), timeoutMs);
    if (typeof timer.unref === 'function') timer.unref();
    res.on('drain', onDrain);
    res.on('close', onClose);
  });
}
