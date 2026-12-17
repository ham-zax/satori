import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { execFileSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';

const hash = b => crypto.createHash('sha256').update(b).digest('hex');
export const digest = file => hash(fs.readFileSync(file));
const json = file => JSON.parse(fs.readFileSync(file,'utf8'));
const within = (real, root) => real.startsWith(root + '/');
const wanted = {
  x64:'nativeLinuxX64',arm64:'nativeLinuxArm64',
};
const budgets = {
  coldConnectMs:[.12,100],fullCreateMs:[.10,500],createToFirstCorrectMs:[.10,500],
  editToCorrectMs:[.08,200],reopenToCorrectMs:[.10,150],warmP50Ms:[.12,30],warmP95Ms:[.12,50],
  burstMs:[.12,70],burstP95Ms:[.12,70],peakPssMiB:[.06,40],
};
export const limits = {load:Math.max(1,os.availableParallelism()),metrics:Object.fromEntries(
  Object.entries(budgets).map(([k,[fraction,floor]])=>[k,{fraction,floor}]))};
const safeRelative = f => typeof f==='string' && f && !f.includes('\0') &&
  !f.split('/').some(w=>!w || w==='.'||w==='..');

function hashedTree(dir) {
  const files=[];
  function visit(at) {
    for(const e of fs.readdirSync(at,{withFileTypes:true}).toSorted((a,b)=>a.name.localeCompare(b.name))){
      const p=path.join(at,e.name);
      assert(!e.isSymbolicLink(),'model evidence cannot follow links');
      if(e.isDirectory())visit(p);
      else if (e.isFile()) files.push([path.relative(dir,p),digest(p)]);
      else assert.fail('non-regular model file');
    }
  }
  visit(dir);
  assert(files.length,'model receipt is empty');
  return hash(JSON.stringify(files));
}
function regularWithin(file, root){
  const p=fs.realpathSync(file);
  assert(within(p,root) && fs.statSync(p).isFile(),'runtime path escaped: '+file);
  return p;
}
function evaluatePack({ install, packs }, root) {
  const installPath=fs.realpathSync(install), packDir=fs.realpathSync(packs);
  assert(within(installPath,root) && within(packDir,root));
  const manifestPath=path.join(packDir,'satori-tarballs.json'), manifest=json(manifestPath);
  const runtimeRoot=fs.realpathSync(path.join(installPath,'runtime'));
  const cliRoot=fs.realpathSync(path.join(installPath,'cli'));
  const pkgDir=path.join(runtimeRoot,'node_modules/@satori-code');
  const mcp=path.join(pkgDir,'mcp'), core=path.join(pkgDir,'core');
  const sdkPackageJson=regularWithin(path.join(mcp,'package.json'),runtimeRoot);
  const entry=regularWithin(path.join(mcp,'dist/index.js'),runtimeRoot);
  const cli=path.join(cliRoot,'node_modules/@satori-code/cli');
  const cliEntry=regularWithin(path.join(cli,'dist/index.js'),cliRoot);
  const query=regularWithin(path.join(pkgDir,'native-linux-'+process.arch,'assets/local-query/query'),runtimeRoot);
  const potionHelper=regularWithin(path.join(mcp,'assets/potion/linux-'+process.arch,'satori-potion'),runtimeRoot);
  assert.equal(fs.realpathSync(path.join(runtimeRoot,'node_modules/.bin/satori')),entry);
  assert.equal(fs.realpathSync(path.join(cliRoot,'node_modules/.bin/satori')),cliEntry);
  assert.equal(createRequire(sdkPackageJson).resolve('@satori-code/core'),path.join(core,'dist/index.js'));
  const packed = {manifest:digest(manifestPath), files:{}};
  for(const k of ['cbmExtractors','languageRuntime',wanted[process.arch],'core','mcp','cli']){
    const d=manifest.files[k];
    assert(/^satori-code-[a-z0-9-]+-\d+\.\d+\.\d+\.tgz$/.test(d.file));
    assert.equal(digest(path.join(packDir,d.file)),d.sha256,'tarball mismatch: '+k);
    packed.files[k]=d;
  }
  const sampled = [
    ['mcp','dist/index.js',entry],['mcp','assets/potion/linux-'+process.arch+'/satori-potion',potionHelper],
    ['core','dist/index.js',path.join(core,'dist/index.js')],
    ['core','dist/sync/sync-scan.js',path.join(core,'dist/sync/sync-scan.js')],
    ['cli','dist/index.js',cliEntry],['cli','dist/managed-launcher-script.mjs',path.join(cli,'dist/managed-launcher-script.mjs')],
    [wanted[process.arch],'assets/local-query/query',query],
    [wanted[process.arch],'assets/semantic-engine/semantic',path.join(pkgDir,'native-linux-'+process.arch,'assets/semantic-engine/semantic')],
  ];
  const artifacts=sampled.map(([k,file,installed])=>{
    const r=regularWithin(installed,k==='cli'?cliRoot:runtimeRoot);
    const expected=hash(execFileSync('tar',['-xOzf',path.join(packDir,packed.files[k].file),'package/'+file],
      {timeout:30_000,maxBuffer:24*1024*1024}));
    assert.equal(digest(r),expected,'installed bytes differ from the exact pack: '+k+'/'+file);
    return {file:r,sha256:expected};
  });
  // The product does this after verification for query. Potion needs executable
  // mode in the disposable install, never on the user's existing runtime.
  if (!(fs.statSync(potionHelper).mode&0o111)) fs.chmodSync(potionHelper,0o755);
  return { runtimeRoot,cliRoot,entry,cliEntry,query,potionHelper,sdkPackageJson,packed,artifacts,manifestCommit:manifest.commit };
}
export function preparePackedSlice(configPath,out){
  const config=fs.realpathSync(configPath);
  const c=json(config), root=path.dirname(config), output=path.resolve(out);
  const fixture=json(c.fixture);
  assert(within(output,root) && path.dirname(output)===root && /^(noise|paired)-[a-z0-9-]+$/.test(path.basename(output)),
    'output must be a new direct child of the private plan directory');
  assert(fs.statSync(root).uid===process.getuid() && (fs.statSync(root).mode&0o077)===0);
  assert(['noise','paired'].includes(c.mode));
  assert(['none','lateon'].includes(c.reranker));
  assert(c.pairs === (c.mode==='noise' ? 2 : 3));
  assert(Object.values(os.networkInterfaces()).flat().every(record=>record.internal),'use a private offline network namespace');
  assert.equal(process.platform,'linux');
  assert(wanted[process.arch]);
  assert(safeRelative(fixture.editPath) && safeRelative(fixture.controlPath) && /^[0-9a-f]{40}$/.test(fixture.commit));
  for(const identifier of [fixture.initial,fixture.edited,fixture.stableSameFile,fixture.controlSymbol])assert(/^[A-Za-z_]\w*$/.test(identifier));
  assert.equal(digest(fixture.tar),fixture.sha256,'pinned source archive changed');
  const noise=c.mode==='noise';
  const baseline=evaluatePack(c.builds.baseline,root);
  const candidate=noise ? baseline : evaluatePack(c.builds.candidate,root);
  if(!noise)assert.notEqual(digest(baseline.query),digest(candidate.query),'native candidate is identical to the baseline');
  const builds={baseline,candidate};
  const workspace=path.join(output,'repo'), home=path.join(output,'home');
  const commonEnv = {
    PATH:'/usr/bin:/bin', LANG:'C.UTF-8', TZ:'UTC', HOME:home,
    XDG_CONFIG_HOME:path.join(home,'config'), XDG_CACHE_HOME:path.join(home,'cache'),
    SATORI_RUNTIME_PROFILE:'offline', VECTOR_STORE_PROVIDER:'Native', EMBEDDING_PROVIDER:'Potion',
    SATORI_RERANKER_PROVIDER:c.reranker, POTION_MODEL_PATH:fs.realpathSync(c.potionModel),
    SATORI_LATEON_MODEL_PATH:fs.realpathSync(c.lateonModel),
    SATORI_LATEON_PROFILE:'lateon_offline_quality_projection_v7_d24',
    SATORI_LATEON_ACTIVATION_POLICY:'lateon_context_v7_d24_owner_default',
    MCP_ENABLE_WATCHER:'false',SATORI_AUTO_INDEX_WORKSPACE:'false',
    SATORI_ALLOW_BROAD_ROOTS:'false',SATORI_CODEMODE:'0',SATORI_PERF_TRACE:'1',
    SATORI_STRICT_BACKGROUND:'1',SATORI_SHARED_RUNTIME_DISABLE:'1',
  };
  const contracts=[
    {id:'initial',expected:{file:fixture.editPath,name:fixture.initial,rank:1}},
    {id:'edited',expected:{file:fixture.editPath,name:fixture.edited,rank:1}},
    {id:'control',expected:{file:fixture.controlPath,name:fixture.controlSymbol}},
    {id:'oldGone',expected:true},
    {id:'cli',expected:{exitCode:0,settledPublication:true,realInstalledLauncher:true}},
  ];
  return {root,config,c,fixture,noise,pairs:c.pairs,output,workspace,home,commonEnv,builds,contracts};
}
export function frozenPackedInputs(plan,entry){
  for(const install of new Set(Object.values(plan.builds)))for(const a of install.artifacts)
    assert.equal(digest(a.file),a.sha256,'installed artifact changed');
  return {
    config:digest(plan.config),fixture:digest(plan.c.fixture),archive:digest(plan.fixture.tar),
    host:{platform:process.platform,arch:process.arch,cpus:os.availableParallelism(),ram:os.totalmem(),kernel:os.release(),
      boot:fs.readFileSync('/proc/sys/kernel/random/boot_id','utf8').trim(),node:process.version,nodeSha:digest(process.execPath)},
    models:[hashedTree(plan.commonEnv.POTION_MODEL_PATH),
      ...(plan.c.reranker==='lateon'?[hashedTree(plan.commonEnv.SATORI_LATEON_MODEL_PATH)]:[])],
    reranker:plan.c.reranker,
    harness:[digest(entry),...['slice-packed-evidence.mjs','slice-packed-inputs.mjs','slice-oracle.mjs','slice-gate.mjs']
      .map(p=>digest(path.join(path.dirname(entry),p)))],
    packs:Object.fromEntries(Object.entries(plan.builds).map(([k,v])=>[k,{manifest:v.packed,artifacts:v.artifacts}]))
  };
}
// The latest status operation is not the publication history. Never accept
// a different generation, or a matching status hint without durable evidence.
export function exactPublicationReady(observed, operationId, readSavedId){
  return !observed.hints?.activeMutation &&
    observed.publication?.publicationId === operationId &&
    readSavedId() === operationId;
}
export async function writeConfigLauncher(install,home){
  const { buildLauncherScript } = await import(pathToFileURL(path.join(path.dirname(install.cliEntry),'managed-launcher-script.mjs')));
  const launcher=path.join(home,'.satori/bin/satori-mcp.js');
  fs.mkdirSync(path.dirname(launcher),{recursive:true,mode:0o700});
  fs.writeFileSync(launcher,buildLauncherScript({command:fs.realpathSync(process.execPath),args:[install.entry]}),
    {flag:'wx',mode:0o700});
  return launcher;
}
