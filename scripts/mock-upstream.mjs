#!/usr/bin/env node
/**
 * 启动模拟上游（测试端口）。不调用任何真实模型。
 *   node scripts/mock-upstream.mjs --port 18090 --ttft 10 --tokens 48 --interval 4
 */
import '../src/mock-upstream.mjs';
