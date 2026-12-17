import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { LinuxProcessLedger } from '../runtime-memory/process-evidence.mjs';
import { sha256, waitForOwnedExit } from '../runtime-memory/runner-support.mjs';
import { preparePackedSlice } from './slice-packed-inputs.mjs';
import { makeEvidence } from './slice-packed-evidence.mjs';
import { nativeObservationCounter } from './slice-gate.mjs';
const [config,out,mode='rollback'] = process.argv.slice(2);
assert(['rollback','same-build-default-off'].includes(mode));
const sameBuild = mode === 'same-build-default-off';
const plan=preparePackedSlice(config,out);
assert(!plan.noise,'rollback requires a completed candidate comparison');
const read = name => JSON.parse(fs.readFileSync(path.join(out,name),'utf8'));
const registration=read('registration.json'), receipt=read('receipt.json');
assert.equal(receipt.registrationSha256,sha256(JSON.stringify(registration)));
assert.equal(receipt.status,'complete');
const selected=receipt.rows.findLast(row=>row.arm==='candidate');
assert(selected?.nativeBatches>=2);
const state=fs.realpathSync(selected.state);
assert.equal(path.dirname(state),out);
const { fixture, workspace, builds, commonEnv } = plan;
const install = sameBuild ? builds.candidate : builds.baseline;
const reader = makeEvidence({ install, workspace, fixture });
const before = reader.current(state);
const require = createRequire(install.sdkPackageJson);
const { Client }=require('@modelcontextprotocol/client');
const { StdioClientTransport }=require('@modelcontextprotocol/client/stdio');
const child=new StdioClientTransport({
  command:fs.realpathSync(process.execPath),args:[install.entry],cwd:workspace,stderr:'pipe',
  env:{...commonEnv,POTION_HELPER_PATH:install.potionHelper,SATORI_STATE_ROOT:state,
    SATORI_VECTOR_PATH:path.join(state,'vector','native'),SATORI_SESSION_ROOTS_JSON:JSON.stringify([workspace])},
});
const ledger=new LinuxProcessLedger(),original=child.start.bind(child), traces=nativeObservationCounter();
child.start=async(...args)=>{await original(...args);ledger.addRoot(child.pid,mode);};
child.stderr?.setEncoding('utf8').on('data',text=>traces.write(text));
const client=new Client({ name:'satori-slice-rollback',version:'1.0.0' });
async function call(name, args) {
  const result=await client.callTool({name,arguments:args},{timeout:60_000});
  assert(!result.isError);
  return JSON.parse(result.content.find(x=>x.type==='text').text);
}
let snap;
try{
  await client.connect(child);
  assert.equal(fs.realpathSync(fs.readFileSync('/proc/'+child.pid+'/cmdline','utf8').split('\0')[1]),install.entry);
  const status=await call('manage_index',{path:workspace,action:'status'});
  assert.equal(status.publication?.publicationId,before.id);
  assert(!status.hints?.activeMutation);
  const result=await call('search_codebase',{
    path:workspace,query:fixture.edited,scope:'runtime',format:'json',limit:8,resultMode:'grouped',groupBy:'symbol',debugMode:'summary',
  });
  assert.equal(result.status,'ok');
  const hit=result.results[0];
  assert.equal(hit.target.file,fixture.editPath);
  const definition=await call('read_file',{codebaseRoot:workspace,path:fixture.editPath,format:'json',
    open_symbol:{contractVersion:2,symbolId:hit.target.symbolId,context:{preset:'definition',include:{source:true}}}});
  const text=JSON.stringify(definition);
  assert(new RegExp('(?:func (?:\\(.*?\\)\\s+)?|function )'+fixture.edited+'\\s*\\(').test(text));
  assert(!new RegExp('\\b'+fixture.initial+'\\b').test(text));
  snap=await reader.inspect(state,before.id,fixture.edited);
  assert.deepEqual(snap.evidence,selected.observations.updatedProof.evidence);
  assert.equal(reader.current(state).pointerSha256,before.pointerSha256);
  assert.equal(traces.count(),0,'rollback used the opt-in');
} finally{
  await client.close();
  assert.equal((await waitForOwnedExit(ledger,5000)).length,0,'rollback left a detached worker');
}
const result={fixture:fixture.name,mode,readerPack:install.packed.manifest,publication:before.id,savedFormatOpened:true,
  currentPointerPreserved:true,expectedDefinition:fixture.edited,savedDataEqual:true,noNativeTreatment:true};
fs.writeFileSync(path.join(out, sameBuild ? 'default-off.json' : 'rollback.json'),JSON.stringify(result,null,2)+'\n',{flag:'wx',mode:0o600});
console.log(JSON.stringify(result));
