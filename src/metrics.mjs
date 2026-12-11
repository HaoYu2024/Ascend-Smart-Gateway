/**
 * 网关自身的 Prometheus 指标（与业务计量分开：这里是运维视角的暴露面）。
 */
const counters = new Map();
const gauges = new Map();

function key(name, labels) {
  const labelText = labels
    ? Object.entries(labels).map(([k, v]) => `${k}="${String(v).replace(/"/g, '\\"')}"`).join(',')
    : '';
  return labelText ? `${name}{${labelText}}` : name;
}

export const metrics = {
  inc(name, labels, value = 1) {
    const k = key(name, labels);
    counters.set(k, (counters.get(k) || 0) + value);
  },
  set(name, labels, value) {
    gauges.set(key(name, labels), value);
  },
  render() {
    const lines = [];
    const seen = new Set();
    const help = {
      smart_gate_up: 'gateway process is up',
      smart_gate_requests_total: 'client API requests by protocol and status',
      smart_gate_inflight_requests: 'requests currently being proxied',
      smart_gate_upstream_requests_total: 'upstream calls by endpoint and result',
      smart_gate_tokens_total: 'tokens observed by model and direction',
      smart_gate_request_duration_ms_total: 'cumulative observed latency in milliseconds',
      smart_gate_models_configured: 'number of registered logical models',
      smart_gate_requests_logged: 'number of request log rows',
    };
    const emit = (line) => lines.push(line);
    for (const [k, v] of gauges) {
      const name = k.split('{')[0];
      if (help[name] && !seen.has(name)) {
        emit(`# HELP ${name} ${help[name]}`);
        emit(`# TYPE ${name} gauge`);
        seen.add(name);
      }
      emit(`${k} ${v}`);
    }
    for (const [k, v] of counters) {
      const name = k.split('{')[0];
      if (help[name] && !seen.has(name)) {
        emit(`# HELP ${name} ${help[name]}`);
        emit(`# TYPE ${name} counter`);
        seen.add(name);
      }
      emit(`${k} ${v}`);
    }
    return `${lines.join('\n')}\n`;
  },
  snapshot() {
    return {
      counters: Object.fromEntries(counters),
      gauges: Object.fromEntries(gauges),
    };
  },
};
