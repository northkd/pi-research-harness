#!/usr/bin/env node
/**
 * Validate research-loop/model-policy.json against Pi's registered models.
 * Read-only. Exits non-zero when a referenced model is not callable, or when a
 * role's tier disagrees with the model it is bound to.
 */
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const policyPath = path.resolve(here, '..', 'model-policy.json');
const modelsPath = process.env.PI_MODELS_JSON ?? path.join(os.homedir(), '.pi', 'agent', 'models.json');

const policy = JSON.parse(fs.readFileSync(policyPath, 'utf8'));
let registry;
try {
  registry = JSON.parse(fs.readFileSync(modelsPath, 'utf8'))?.providers ?? {};
} catch {
  // JSON parse errors can contain a fragment of the credential file.
  console.error('Unable to read the Pi model registry');
  process.exit(1);
}
const available = new Set();
for (const [provider, value] of Object.entries(registry)) {
  for (const model of value?.models ?? []) available.add(`${provider}/${model.id}`);
}

const errors = [];
const routerModels = policy.router?.models;
if (policy.router?.schema !== 'pi-research-router-policy.v1' || !Array.isArray(routerModels) || !routerModels.length) {
  errors.push('router: missing or invalid model policy');
} else {
  for (const model of routerModels) {
    if (!available.has(model)) errors.push(`router: unregistered model ${model}`);
  }
}
const tierModels = (tier) => new Set([
  ...(policy.tiers[tier]?.models ?? []),
  ...(policy.tiers[tier]?.fallbackChain ?? []),
]);

for (const [name, tier] of Object.entries(policy.tiers ?? {})) {
  for (const model of [...(tier.models ?? []), ...(tier.fallbackChain ?? [])]) {
    if (!available.has(model)) errors.push(`tier ${name}: unregistered model ${model}`);
  }
}

for (const [role, config] of Object.entries(policy.roles ?? {})) {
  if (config.model && !available.has(config.model)) {
    errors.push(`role ${role}: unregistered model ${config.model}`);
  }
  if (config.model && config.tier) {
    const allowed = tierModels(config.tier);
    if (allowed.size && !allowed.has(config.model)) {
      errors.push(`role ${role}: model ${config.model} is not in tier ${config.tier}`);
    }
  }
}

const result = {
  schema: 'pi-research-loop.model-policy-check.v1',
  policyPath,
  modelsPath,
  availableCount: available.size,
  router: routerModels ?? [],
  heavy: policy.tiers?.heavy?.models ?? [],
  light: policy.tiers?.light?.models ?? [],
  ok: errors.length === 0,
  errors,
};
console.log(JSON.stringify(result, null, 2));
process.exit(errors.length ? 1 : 0);
