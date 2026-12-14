import path from 'node:path';
import { require as tsxRequire } from 'tsx/cjs/api';

/**
 * The production CBM module set is exactly `CBM_SYMBOL_LANGUAGE_IDS` from
 * Core's language capabilities: the published `@satori-code/cbm-extractors`
 * package ships only those modules, while the full maintainer corpus (the
 * audited qualification-only remainder) stays in `maintainer-assets/` for
 * parity and grammar tooling. Loading the capability list through tsx (an
 * existing devDependency) keeps one owner for the promoted set instead of a
 * second hand-maintained list or a fragile textual parse. `repoRoot` is the
 * checkout being built or qualified, so candidate trees in sync flows read
 * their own capabilities file.
 */
export function readPromotedCbmLanguageIds(repoRoot) {
  const capabilitiesPath = path.join(repoRoot, 'packages/core/src/languages/capabilities.ts');
  const capabilities = tsxRequire(capabilitiesPath, import.meta.url);
  const ids = capabilities?.CBM_SYMBOL_LANGUAGE_IDS;
  if (!Array.isArray(ids) || ids.some((id) => typeof id !== 'string' || id.length === 0)) {
    throw new Error(`CBM_SYMBOL_LANGUAGE_IDS could not be loaded from ${capabilitiesPath}`);
  }
  const promoted = new Set(ids);
  if (promoted.size !== ids.length) {
    throw new Error(`CBM_SYMBOL_LANGUAGE_IDS contains duplicate language ids in ${capabilitiesPath}`);
  }
  return promoted;
}

export function partitionCbmModules(modules, promoted) {
  const production = [];
  const maintainerOnly = [];
  for (const entry of modules) {
    if (promoted.has(entry.satoriLanguageId)) production.push(entry);
    else maintainerOnly.push(entry);
  }
  return { production, maintainerOnly };
}

/** Every promoted language must have a built module; a shortfall fails closed. */
export function assertPromotedModulesPresent(modules, promoted) {
  const present = new Set(modules.map((entry) => entry.satoriLanguageId));
  const missing = [...promoted].filter((languageId) => !present.has(languageId)).sort();
  if (missing.length > 0) {
    throw new Error(`Promoted CBM modules are missing: ${missing.join(', ')}`);
  }
}
