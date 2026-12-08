function normalizeCodeBuddyModels(rawModels) {
  if (!Array.isArray(rawModels)) {
    return [];
  }
  const models = [];
  const seen = new Set();
  for (const rawModel of rawModels) {
    if (!rawModel || typeof rawModel !== "object") {
      continue;
    }
    const modelId = normalizeText(rawModel.id || rawModel.model || rawModel.slug);
    if (!modelId) {
      continue;
    }
    const dedupeKey = normalizeModelKey(modelId);
    if (!dedupeKey || seen.has(dedupeKey)) {
      continue;
    }
    seen.add(dedupeKey);
    const contextWindow = normalizePositiveInteger(
      rawModel.contextWindow?.defaultLength
      ?? rawModel.contextWindow?.default_length
      ?? rawModel.maxInputTokens
      ?? rawModel.max_input_tokens
    );
    const multimodalDisabled = Boolean(rawModel.disabledMultimodal || rawModel.disabled_multimodal);
    models.push({
      id: modelId,
      model: modelId,
      displayName: normalizeText(rawModel.name || rawModel.displayName),
      contextWindow,
      inputModalities: rawModel.supportsImages && !multimodalDisabled ? ["text", "image"] : ["text"],
      isDefault: Boolean(rawModel.isDefault || rawModel.is_default),
    });
  }
  return models;
}

function resolveCodeBuddyCatalogModel(models, value) {
  const normalizedValue = normalizeText(value);
  if (!normalizedValue || !Array.isArray(models) || !models.length) {
    return null;
  }
  const exact = models.find((model) => (
    normalizeText(model?.model).toLowerCase() === normalizedValue.toLowerCase()
    || normalizeText(model?.id).toLowerCase() === normalizedValue.toLowerCase()
  ));
  if (exact) {
    return exact;
  }
  const looseValue = normalizeModelKey(normalizedValue);
  if (!looseValue) {
    return null;
  }
  return models.find((model) => (
    normalizeModelKey(model?.model) === looseValue
    || normalizeModelKey(model?.id) === looseValue
  )) || null;
}

function normalizeModelKey(value) {
  return normalizeText(value).toLowerCase().replace(/[^a-z0-9]+/g, "");
}

function normalizeText(value) {
  return typeof value === "string" ? value.trim() : "";
}

function normalizePositiveInteger(value) {
  const parsed = Number(value);
  return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : undefined;
}

module.exports = {
  normalizeCodeBuddyModels,
  resolveCodeBuddyCatalogModel,
  normalizeModelKey,
};
