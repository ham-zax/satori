import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { ACCEPTANCE, NATIVE_WORKER_SINGLE_SESSION_TREATMENT, validateInferencePlanTreatment } from './contracts.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const digest = (bytes) => crypto.createHash('sha256').update(bytes).digest('hex');

function validateSeedCondition(value) {
  if (!['valid', 'moved', 'corrupt'].includes(value)) throw new Error('Invalid navigation seed condition');
}

export function createRegistration({
  casesPath = path.join(HERE, '../reranker-benchmark/cases.json'),
  singleRepoName = 'trufflehog',
  seedCondition = 'valid',
  inferencePlanTreatment = null,
} = {}) {
  validateInferencePlanTreatment(inferencePlanTreatment);
  validateSeedCondition(seedCondition);
  const bytes = fs.readFileSync(casesPath);
  const cases = JSON.parse(bytes.toString('utf8'));
  if (cases.schemaVersion !== 1 || cases.topK !== 10 || !Array.isArray(cases.repos) || cases.repos.length !== 3) {
    throw new Error('Runtime qualification requires the unchanged three-repository case contract');
  }
  const repos = cases.repos.map(({ name, language, queries }) => {
    if (typeof name !== 'string' || !Array.isArray(queries) || queries.length < 9
        || queries.some((query) => typeof query.id !== 'string' || typeof query.query !== 'string' || !query.query)) {
      throw new Error('Invalid registered repository cases');
    }
    return { name, language, queries };
  });
  const single = repos.find((repo) => repo.name === singleRepoName);
  if (!single) throw new Error('Single-root repository is not in the frozen case file');
  const key = (repo, query) => repo.name + '/' + query.id;
  const workload = {
    topK: cases.topK, repos, singleRepoName, casesSha256: digest(bytes),
    stages: ['setup-and-warmup', 'clean-all-cases', 'full-debug-all-cases', 'nine-concurrent-waves-for-three', '130-second-connected-idle', 'ranked-wake'],
    cleanCaseIds: {
      single: single.queries.map((query) => key(single, query)),
      three: repos.flatMap((repo) => repo.queries.map((query) => key(repo, query))),
    },
    // Nine unchanged, ordered, three-client waves. No query is chosen from a
    // measured latency or quality outcome.
    concurrency: Array.from({ length: 9 }, (_, index) => ({
      id: 'wave-' + (index + 1),
      cases: repos.map((repo) => key(repo, repo.queries[index])),
    })),
    wakeCases: {
      single: [key(single, single.queries[0])],
      three: repos.map((repo) => key(repo, repo.queries[0])),
    },
  };
  const instrumentationPath = path.join(HERE, 'instrumentation/lateon-plan-observer-v3.json');
  const instrumentation = fs.readFileSync(instrumentationPath);
  return {
    schemaVersion: 1, seedCondition,
    acceptanceSha256: digest(JSON.stringify(ACCEPTANCE)),
    commonInstrumentationSha256: digest(instrumentation),
    createdAt: new Date().toISOString(),
    workloadDigest: digest(JSON.stringify(workload)),
    workload, cleanCaseIds: workload.cleanCaseIds,
    concurrentWaves: workload.concurrency.length,
    wakesPerTrial: 1, wakeModes: { single: ['single'], three: ['simultaneous'] },
    idleObservationMs: 130_000,
    inferencePlanTreatment,
    measurement: 'Three fresh paired repetitions per scenario. Normal installed launcher, same copied indexes and model inputs, default modern SDK negotiation, 200ms buffered PSS, no cache flushing or load-conditioned retries. Setup/index verification is excluded from warm-query latency but included in active peak PSS.',
  };
}

export function validateRegistration(registration) {
  // Archived registrations predate preparation and retain their original copied state.
  if (registration.seedCondition !== undefined) validateSeedCondition(registration.seedCondition);
  validateInferencePlanTreatment(registration.inferencePlanTreatment);
  if (registration.schemaVersion !== 1
      || registration.acceptanceSha256 !== digest(JSON.stringify(ACCEPTANCE))
      || registration.workloadDigest !== digest(JSON.stringify(registration.workload))
      || JSON.stringify(registration.cleanCaseIds) !== JSON.stringify(registration.workload.cleanCaseIds)
      || registration.concurrentWaves !== 9 || registration.wakesPerTrial !== 1
      || JSON.stringify(registration.wakeModes) !== JSON.stringify({ single: ['single'], three: ['simultaneous'] })
      || registration.idleObservationMs !== 130_000) {
    throw new Error('Registered workload, timing, or acceptance contract changed');
  }
  const instrumentation = fs.readFileSync(path.join(HERE, 'instrumentation/lateon-plan-observer-v3.json'));
  if (registration.commonInstrumentationSha256 !== digest(instrumentation)) {
    throw new Error('Common instrumentation registration changed');
  }
  return registration;
}

export function registerToFile(destination, options) {
  const registration = createRegistration(options);
  fs.writeFileSync(destination, JSON.stringify(registration, null, 2) + '\n', { flag: 'wx', mode: 0o600 });
  return { path: destination, sha256: digest(fs.readFileSync(destination)), workloadDigest: registration.workloadDigest };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const [outFlag, destination, ...options] = process.argv.slice(2);
  const treatment = NATIVE_WORKER_SINGLE_SESSION_TREATMENT;
  const flags = new Map();
  for (let index = 0; index < options.length; index += 2) {
    const [flag, value] = options.slice(index, index + 2);
    if (flags.has(flag) || !(flag === '--seed-condition' && value
        || flag === '--inference-plan-treatment' && value === treatment.kind)) break;
    flags.set(flag, value);
  }
  if (outFlag !== '--out' || !destination || flags.size * 2 !== options.length) {
    process.stderr.write('Usage: node evals/runtime-memory/workload.mjs --out /absolute/new-registration.json'
      + ' [--seed-condition valid|moved|corrupt] [--inference-plan-treatment ' + treatment.kind + ']\n');
    process.exitCode = 1;
  } else {
    const registration = registerToFile(path.resolve(destination), {
      seedCondition: flags.get('--seed-condition'),
      inferencePlanTreatment: flags.has('--inference-plan-treatment') ? treatment : null,
    });
    process.stdout.write(JSON.stringify(registration) + '\n');
  }
}
