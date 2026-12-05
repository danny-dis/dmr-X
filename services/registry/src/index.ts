export { RegistryService, registryService } from './registry.service.js';
export { createProviderRoutingPolicy, type ProviderRoutingIntent } from './provider-routing-policy.js';
export { HealthChecker } from './health-checker.js';
export { PROVIDER_CATALOG, getProviderTemplate, getProvidersByCategory, getProvidersByModality, searchProviders, type ProviderTemplate, type ModelTemplate, type OAuthProviderConfig, type PricingTier } from './provider-catalog.js';
export { autoRegisterProviders, discoverMissingModels, enrichExistingModels, repairModelProfiles } from './auto-register.js';
export { discoveryWorker, DiscoveryWorker } from './discovery-worker.js';
export { discoverOpenAIModels, type DiscoveredModel, type ModelDiscoveryOptions } from './model-discovery.js';
export { classifyModelTier, computeCost, lookupCatalogModel, getCatalogModelsByModality, type ModelTier } from './model-catalog.js';
export { lookupModelPricing, resolveCrossProviderPrices, modelsDevCostToPerToken, fetchModelsDevData, clearModelsDevCache, type CrossProviderPrices, type ModelsDevApiResponse } from './cross-provider-pricing.js';
export {
  classifyPricingTier,
  classifyAllModels,
  classifyModel,
  verifyModelFree,
  saveClassification,
  loadClassification,
  syncClassifications,
  getFreeModels,
  getModelsByTier,
  isModelFree,
  batchVerifyFree,
  classifyFreeProviderModels,
  type ModelClassification,
  type VerificationResult,
  type BatchVerificationResult,
} from './model-classification.js';
