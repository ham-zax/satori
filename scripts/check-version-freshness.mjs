import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import process from 'node:process';

const DEFAULT_PACKAGE_JSON_PATHS = [
  'packages/core/package.json',
  'packages/mcp/package.json',
  'packages/cli/package.json',
];

const DEFAULT_SCAN_PATHS = [
  'README.md',
  'server.json',
  'packages/mcp/README.md',
  'packages/cli/README.md',
  'packages/mcp/src/config.ts',
];

const PUBLISHABLE_PACKAGE_NAMES = new Set([
  '@satori-code/core',
  '@satori-code/mcp',
  '@satori-code/cli',
]);

function readFiles(filePaths, cwd = process.cwd()) {
  const files = new Map();
  for (const filePath of filePaths) {
    files.set(filePath, fs.readFileSync(path.join(cwd, filePath), 'utf8'));
  }
  return files;
}

export function parsePackageVersions(packageFiles) {
  const versions = {};
  for (const content of packageFiles.values()) {
    const parsed = JSON.parse(content);
    if (
      parsed
      && PUBLISHABLE_PACKAGE_NAMES.has(parsed.name)
      && typeof parsed.version === 'string'
    ) {
      versions[parsed.name] = parsed.version;
    }
  }
  return versions;
}

function isIgnoredReferencePath(filePath) {
  return /(^|\/)(test|tests|__fixtures__)(\/|$)/.test(filePath)
    || /\.test\.[cm]?[jt]s$/.test(filePath)
    || filePath.includes('pnpm-lock.yaml')
    || filePath.includes('CHANGELOG.md');
}

export function findStalePackageVersionReferences(files, packageVersions) {
  const findings = [];
  for (const [filePath, content] of files.entries()) {
    if (isIgnoredReferencePath(filePath)) {
      continue;
    }
    for (const [packageName, expectedVersion] of Object.entries(packageVersions)) {
      const escapedName = packageName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      const regex = new RegExp(`${escapedName}@([0-9]+\\.[0-9]+\\.[0-9]+)`, 'g');
      for (const match of content.matchAll(regex)) {
        const foundVersion = match[1];
        if (foundVersion !== expectedVersion) {
          findings.push({
            filePath,
            packageName,
            foundVersion,
            expectedVersion,
          });
        }
      }
    }
  }
  return findings;
}

export function checkVersionFreshness(options = {}) {
  const cwd = options.cwd || process.cwd();
  const packageFiles = readFiles(options.packageJsonPaths || DEFAULT_PACKAGE_JSON_PATHS, cwd);
  const scanFiles = readFiles(options.scanPaths || DEFAULT_SCAN_PATHS, cwd);
  const packageVersions = parsePackageVersions(packageFiles);
  return findStalePackageVersionReferences(scanFiles, packageVersions);
}

const SHARED_RUNTIME_CONTRACT_NAMES = [
  'EMBEDDING_PROJECTION_VERSION',
  'LEXICAL_PROJECTION_VERSION',
  'SEARCH_RERANK_DOCUMENT_PROJECTION_VERSION',
  'POTION_MODEL_ID',
  'POTION_DIMENSION',
  'LATEON_PROFILE_ID',
  'LATEON_ACTIVATION_POLICY',
];

const SHARED_RUNTIME_CONTRACT_OWNED_LITERALS = [
  { name: 'SEARCH_RERANK_DOCUMENT_PROJECTION_VERSION', value: 'search_rerank_document_v6' },
  { name: 'LATEON_PROFILE_ID', value: 'lateon_offline_quality_projection_v7_d24' },
  { name: 'LATEON_ACTIVATION_POLICY', value: 'lateon_context_v7_d24_owner_default' },
];

const SHARED_RUNTIME_CONTRACT_CANONICAL_PATH = 'packages/core/src/runtime-contract.ts';

const SHARED_RUNTIME_CONTRACT_FORMER_OWNER_PATHS = [
  'packages/core/src/core/search-projections.ts',
  'packages/core/src/embedding/potion-embedding.ts',
  'packages/cli/src/local-runtime-contract.ts',
  'packages/cli/src/lateon-model-store.ts',
  'packages/cli/src/test-fixtures/lateon-fixture.ts',
  'packages/mcp/src/server/lateon-reranker-protocol.ts',
];

export function findSharedContractOwnershipViolations(files) {
  const requiredPaths = [
    SHARED_RUNTIME_CONTRACT_CANONICAL_PATH,
    ...SHARED_RUNTIME_CONTRACT_FORMER_OWNER_PATHS,
  ];
  for (const filePath of requiredPaths) {
    if (!files.has(filePath)) {
      throw new Error(`Missing expected source file for shared runtime contract ownership check: ${filePath}`);
    }
  }

  const findings = [];
  for (const filePath of SHARED_RUNTIME_CONTRACT_FORMER_OWNER_PATHS) {
    const content = files.get(filePath);
    const seenNames = new Set();
    for (const name of SHARED_RUNTIME_CONTRACT_NAMES) {
      const declaration = new RegExp(`\\b(?:export\\s+)?(?:const|let|var)\\s+${name}\\b`);
      if (declaration.test(content)) {
        seenNames.add(name);
        findings.push({ filePath, name });
      }
    }
    for (const entry of SHARED_RUNTIME_CONTRACT_OWNED_LITERALS) {
      if (seenNames.has(entry.name)) continue;
      const literal = new RegExp(`['"]${entry.value}['"]`);
      if (literal.test(content)) {
        findings.push({ filePath, name: entry.name });
      }
    }
  }
  return findings;
}

export function checkSharedContractOwnership(options = {}) {
  const cwd = options.cwd || process.cwd();
  const filePaths = [
    SHARED_RUNTIME_CONTRACT_CANONICAL_PATH,
    ...SHARED_RUNTIME_CONTRACT_FORMER_OWNER_PATHS,
  ];
  const files = new Map();
  for (const filePath of filePaths) {
    const absolutePath = path.join(cwd, filePath);
    if (!fs.existsSync(absolutePath)) {
      throw new Error(`Missing expected source file for shared runtime contract ownership check: ${filePath}`);
    }
    files.set(filePath, fs.readFileSync(absolutePath, 'utf8'));
  }
  return findSharedContractOwnershipViolations(files);
}

export const LATEON_PROJECTION_DEPENDENCY_PATHS = Object.freeze([
  'packages/mcp/src/core/bounded-source-selector.ts',
  'packages/mcp/src/core/search-candidate-role.ts',
  'packages/mcp/src/core/search-rerank-document.ts',
  'packages/mcp/src/core/search-rerank-projection-primitives.ts',
  'packages/mcp/src/core/search-rerank-projection.ts',
  'packages/mcp/src/core/search-rerank-source-references.ts',
  'packages/mcp/src/core/search-rerank-structural-context.ts',
]);

export function computeLateOnProjectionSha256(options = {}) {
  const cwd = options.cwd || process.cwd();
  const hash = crypto.createHash('sha256');
  for (const relPath of LATEON_PROJECTION_DEPENDENCY_PATHS) {
    const absPath = path.join(cwd, relPath);
    const fileSha = crypto.createHash('sha256').update(fs.readFileSync(absPath)).digest('hex');
    hash.update(`${relPath}\0${fileSha}\n`, 'utf8');
  }
  return hash.digest('hex');
}

export function checkLateOnProfileDigests(options = {}) {
  const cwd = options.cwd || process.cwd();
  const findings = [];
  const contractPath = path.join(cwd, SHARED_RUNTIME_CONTRACT_CANONICAL_PATH);
  const profilePath = path.join(cwd, 'packages/mcp/assets/lateon/runtime-profile-v7-d24.json');
  const acqPath = path.join(cwd, 'packages/mcp/assets/lateon/runtime-profile-v7-d24.acquisition.json');
  const actualProjectionSha = computeLateOnProjectionSha256({ cwd });
  const profileBytes = fs.readFileSync(profilePath);
  const acqBytes = fs.readFileSync(acqPath);
  const actualProfileSha = crypto.createHash('sha256').update(profileBytes).digest('hex');
  const profile = JSON.parse(profileBytes.toString('utf8'));
  const acq = JSON.parse(acqBytes.toString('utf8'));
  if (fs.existsSync(contractPath)) {
    const contractText = fs.readFileSync(contractPath, 'utf8');
    const versionMatch = contractText.match(/export const SEARCH_RERANK_DOCUMENT_PROJECTION_VERSION\s*=\s*['"]([^'"]+)['"]/);
    if (versionMatch && profile.identity?.projectionVersion !== versionMatch[1]) {
      findings.push({
        filePath: 'packages/mcp/assets/lateon/runtime-profile-v7-d24.json',
        field: 'identity.projectionVersion',
        found: profile.identity?.projectionVersion ?? null,
        expected: versionMatch[1],
      });
    }
  }
  if (profile.identity?.projectionSha256 !== actualProjectionSha) {
    findings.push({
      filePath: 'packages/mcp/assets/lateon/runtime-profile-v7-d24.json',
      field: 'identity.projectionSha256',
      found: profile.identity?.projectionSha256 ?? null,
      expected: actualProjectionSha,
    });
  }
  if (acq.runtimeProfileSha256 !== actualProfileSha) {
    findings.push({
      filePath: 'packages/mcp/assets/lateon/runtime-profile-v7-d24.acquisition.json',
      field: 'runtimeProfileSha256',
      found: acq.runtimeProfileSha256 ?? null,
      expected: actualProfileSha,
    });
  }
  return findings;
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const findings = checkVersionFreshness();
  const ownershipViolations = checkSharedContractOwnership();
  const digestFindings = checkLateOnProfileDigests();
  let failed = false;
  if (findings.length > 0) {
    console.error('Stale package version references found:');
    for (const finding of findings) {
      console.error(
        `- ${finding.filePath}: ${finding.packageName}@${finding.foundVersion} should be ${finding.packageName}@${finding.expectedVersion}`
      );
    }
    failed = true;
  }
  if (ownershipViolations.length > 0) {
    console.error('Duplicate shared runtime contract declarations found:');
    for (const violation of ownershipViolations) {
      console.error(
        `- ${violation.filePath}: remove local ${violation.name}; import it from ${SHARED_RUNTIME_CONTRACT_CANONICAL_PATH}`
      );
    }
    failed = true;
  }
  if (digestFindings.length > 0) {
    console.error('Stale LateOn profile/projection digests found:');
    for (const finding of digestFindings) {
      console.error(
        `- ${finding.filePath} (${finding.field}): found ${finding.found}, expected ${finding.expected}`
      );
    }
    failed = true;
  }
  if (failed) process.exit(1);
  console.log('Package version references are fresh.');
  console.log('Shared runtime contract ownership is canonical.');
  console.log('LateOn profile and projection digests match.');
}
