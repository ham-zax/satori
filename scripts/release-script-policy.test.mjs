import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { RELEASE_QUALIFICATION_COMMANDS } from './qualify-release-candidate.mjs';
import { PRODUCTION_NPM_REGISTRY, PRODUCTION_NPM_TAG } from './release-registry.mjs';

const packageJson = JSON.parse(
  fs.readFileSync(path.resolve(process.cwd(), 'package.json'), 'utf8'),
);

test('release package scripts use the graph publisher with an explicit package', () => {
  for (const key of ['core', 'mcp', 'cli']) {
    assert.equal(packageJson.scripts[`release:${key}`], `node scripts/publish-release-graph.mjs ${key}`);
  }
});

test('no root script directly invokes a package publication command', () => {
  for (const [key, command] of Object.entries(packageJson.scripts)) {
    assert.doesNotMatch(
      command,
      /\b(?:npm|pnpm)\b[^\n]*\bpublish\b/,
      `script '${key}' must not directly publish packages`,
    );
  }
});

test('public release commands delegate to their authoritative owners', () => {
  assert.equal(packageJson.scripts['release:check:packed'], 'node scripts/check-release-graph.mjs');
  assert.equal(packageJson.scripts['release:check'], 'node scripts/qualify-release-candidate.mjs');
  assert.equal(packageJson.scripts['release:all'], 'node scripts/publish-release-graph.mjs');
  assert.equal(packageJson.scripts['release:verify'], 'node scripts/release-registry.mjs');
});

test('tag releases use the graph publisher and guard the tagged source', () => {
  const workflow = fs.readFileSync(path.resolve(process.cwd(), '.github/workflows/release.yml'), 'utf8');
  assert.match(workflow, /run: pnpm run release:all/);
  assert.doesNotMatch(workflow, /run:.*\b(?:npm|pnpm)\b.*\bpublish\b/);
  assert.match(workflow, /ref: master/);
  assert.match(workflow, /fetch-depth: 0/);
  assert.match(workflow, /git rev-parse HEAD/);
  assert.match(workflow, /git rev-parse "\$GITHUB_SHA\^\{commit\}"/);
  assert.match(workflow, /group: npm-release\n  cancel-in-progress: false/);
  assert.match(workflow, /NPM_CONFIG_PROVENANCE: 'true'/);
  assert.match(workflow, /id-token: write/);
  assert.match(workflow, /package-manager-cache: false/);
  assert.doesNotMatch(workflow, /NPM_TOKEN|NODE_AUTH_TOKEN|npm login/);
});

test('the release command and workflow bind dispatch to the requested master commit', () => {
  assert.equal(packageJson.scripts.release, 'node scripts/release.mjs');
  const workflow = fs.readFileSync(path.resolve(process.cwd(), '.github/workflows/release.yml'), 'utf8');
  assert.match(workflow, /workflow_dispatch:\s+inputs:\s+expected_sha:\s+required: true/);
  assert.match(workflow, /EXPECTED_SHA: \$\{\{ inputs\.expected_sha \}\}/);
  assert.match(workflow, /"\$EXPECTED_SHA" != "\$GITHUB_SHA"/);
  assert.match(workflow, /"\$GITHUB_REF" != "refs\/heads\/master"/);
});

test('release workflow fans out qualification and binds publish to the pack job digest', () => {
  const workflow = fs.readFileSync(path.resolve(process.cwd(), '.github/workflows/release.yml'), 'utf8');
  for (const job of ['workspace-tests', 'script-checks', 'native-rebuild', 'pack-and-smoke', 'publish']) {
    assert.match(workflow, new RegExp(`^  ${job}:`, 'm'), `missing job ${job}`);
  }
  assert.match(workflow, /needs: \[workspace-tests, script-checks, native-rebuild, pack-and-smoke\]/);
  assert.match(workflow, /actions\/upload-artifact@ea165f8d65b6e75b540449e92b4886f43607fa02 # v4\.6\.2/);
  assert.match(workflow, /actions\/download-artifact@d3f86a106a0bac45b974a628896c90dbdf5c8093 # v4\.3\.0/);
  assert.match(workflow, /candidate_digest: \$\{\{ steps\.pack\.outputs\.candidate_digest \}\}/);
  assert.match(workflow, /SATORI_TRUSTED_FANOUT_DIGEST: \$\{\{ needs\.pack-and-smoke\.outputs\.candidate_digest \}\}/);
  assert.match(workflow, /packReleaseCandidates/);
  for (const script of ['build-local-query', 'build-native-semantic']) {
    assert.match(workflow, new RegExp(`node scripts/${script}\\.mjs --reproduce`), `missing rebuild ${script}`);
  }
  assert.match(workflow, /cache: 'pnpm'/);
  assert.doesNotMatch(workflow, /actions\/cache@/);
  assert.doesNotMatch(workflow, /qualified\.json/);
  // runner context is unavailable in job-level env; it may appear only in steps.
  const lines = workflow.split('\n');
  const packJobStart = lines.findIndex((line) => line === '  pack-and-smoke:');
  const packJobEnd = lines.findIndex((line, index) => index > packJobStart && line === '  publish:');
  const packJobEnv = lines.slice(packJobStart, packJobEnd).join('\n').split('env:')[1]?.split('steps:')[0] ?? '';
  assert.doesNotMatch(packJobEnv, /runner\.temp/);
});

test('release qualification owns the complete production gate', () => {
  const commands = RELEASE_QUALIFICATION_COMMANDS.map((entry) => `${entry.command} ${entry.args.join(' ')}`);
  for (const expected of [
    'pnpm install --frozen-lockfile --ignore-scripts',
    'pnpm run check:fast',
    'pnpm run build',
    'pnpm test --no-cache',
    'pnpm run test:scripts',
    'pnpm -C packages/mcp docs:check',
    'pnpm -C packages/mcp manifest:check',
    'pnpm run release:smoke:mcp',
    'pnpm run release:smoke:cli',
  ]) {
    assert.equal(commands.includes(expected), true, `missing release qualification command: ${expected}`);
  }
});

test('publishConfig pins production registry, tag, and access for every release package', () => {
  for (const directory of ['core', 'mcp', 'cli']) {
    const manifest = JSON.parse(
      fs.readFileSync(path.resolve(process.cwd(), 'packages', directory, 'package.json'), 'utf8'),
    );
    assert.deepEqual(manifest.publishConfig, {
      access: 'public',
      registry: PRODUCTION_NPM_REGISTRY,
      tag: PRODUCTION_NPM_TAG,
    });
  }
});
