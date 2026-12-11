/**
 * 引导数据同步：把配置文件里的模型 / 端点 / 服务写入 SQLite。
 *
 * V0.11 起 merge 语义收紧：**只补充缺失记录，绝不覆盖已有记录**。
 * 原因：运维在管理端停用或修改的模型，不能因为一次重启就被配置文件"复活"，
 * 否则下线动作会在重启后失效，重新接收流量。
 *
 * 模式：
 *   merge   —— 缺失的模型/服务才创建（默认）。已存在的实体整体跳过，包括其端点。
 *   replace —— 清空后再按配置重建（显式选择，会丢失管理端修改）。
 *   skip    —— 完全不写引导数据。
 */
import { log } from './log.mjs';

export function applyBootstrap(config, store) {
  const summary = {
    mode: config.bootstrap.mode,
    modelsCreated: 0,
    modelsSkipped: 0,
    endpointsCreated: 0,
    servicesCreated: 0,
    servicesSkipped: 0,
    skipped: false,
  };

  if (config.bootstrap.mode === 'skip') {
    summary.skipped = true;
    return summary;
  }

  if (config.bootstrap.mode === 'replace') {
    for (const model of store.listModels()) store.deleteModel(model.id);
    for (const service of store.listServices()) store.deleteService(service.id);
  }

  for (const model of config.bootstrap.models) {
    const existing = store.getModel(model.id);
    if (existing) {
      // 已有实体一律跳过：管理端的启用状态、别名、描述、端点都以数据库为准
      summary.modelsSkipped += 1;
      continue;
    }
    store.upsertModel({
      id: model.id,
      backendModel: model.backendModel,
      protocol: model.protocol,
      engine: model.engine,
      hardware: model.hardware,
      description: model.description,
      aliases: model.aliases,
      enabled: model.enabled,
    });
    summary.modelsCreated += 1;
    for (const endpoint of model.endpoints) {
      store.upsertEndpoint({
        id: endpoint.id,
        modelId: model.id,
        baseUrl: endpoint.baseUrl,
        protocol: endpoint.protocol,
        apiKey: endpoint.apiKey || null,
        apiKeyEnv: endpoint.apiKeyEnv || null,
        weight: endpoint.weight,
        metricsEndpoint: endpoint.metricsEndpoint,
        engine: endpoint.engine || model.engine,
        hardware: endpoint.hardware || model.hardware,
        enabled: endpoint.enabled,
      });
      summary.endpointsCreated += 1;
    }
  }

  for (const service of config.bootstrap.services) {
    if (store.getService(service.id)) {
      summary.servicesSkipped += 1;
      continue;
    }
    store.upsertService({
      id: service.id,
      name: service.name,
      baseUrl: service.baseUrl,
      protocol: service.protocol,
      apiKey: service.apiKey || null,
      allowPaths: service.allowPaths,
      enabled: service.enabled,
    });
    summary.servicesCreated += 1;
  }

  if (summary.modelsCreated > 0 || summary.modelsSkipped > 0 || summary.servicesCreated > 0) {
    log.info('引导数据检查完成（merge 不覆盖已有记录）', summary);
  }
  return summary;
}
