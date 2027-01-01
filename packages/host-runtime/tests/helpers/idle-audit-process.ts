/** Isolated process fixture: exercises the production cycle on an existing synthetic workspace. No provider/network. */
import {runIdleTurnAuditCycle} from '../../src/idle-turn-audit.js';
async function main():Promise<void>{
  const [workspaceDir,mode]=process.argv.slice(2);
  if(!workspaceDir||!mode)throw new Error('synthetic workspace and mode are required');
  const result=await runIdleTurnAuditCycle({workspaceDir,now:new Date('2026-12-03T11:00:00.000Z'),auditTimeoutMs:120000,
    auditor:async()=>{
      console.log('ACTUAL_RUN_STARTED');
      if(mode==='hold')await new Promise(resolve=>setTimeout(resolve,120000));
      return {judgments:[]};
    }});
  console.log(JSON.stringify(result));
}
void main().catch(error=>{console.error(error instanceof Error?error.name:'failure');process.exitCode=1;});
