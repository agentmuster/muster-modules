import type {EvidenceReader} from '@agentmuster/module-sdk';
export const reader: EvidenceReader = {
  async inspect(ctx,{repository,number,target}) {
    if(!/^[\w.-]+\/[\w.-]+$/.test(repository)||repository.split('/').some(p=>/^\.+$/.test(p))
      ||!Number.isSafeInteger(number)||number<1||!/^[\w.-][\w./-]*$/.test(target)||target.includes('..'))throw Error('Invalid pull request');
    const token=ctx.secret('token');
    async function get(route:string) {
      const result=await ctx.fetch('https://api.github.com/repos/'+repository+route,{headers:{
        Accept:'application/vnd.github+json', ...(token?{Authorization:'Bearer '+token}:{})
      }});
      if(!result.ok) throw Error('GitHub returned '+result.status);
      return result.json();
    }
    const [pr,commit]=await Promise.all([get('/pulls/'+number),get('/commits/'+encodeURIComponent(target))]);
    if(pr.number!==number||pr.base.repo.full_name.toLowerCase()!==repository.toLowerCase()||!/^[0-9a-f]{40}$/.test(commit.sha))throw Error('Mismatched pull request');
    const merge=pr.merged && /^[0-9a-f]{40}$/.test(pr.merge_commit_sha)?pr.merge_commit_sha:undefined;
    const [relation,runs]=await Promise.all([
      merge? get('/compare/'+merge+'...'+commit.sha).catch(()=>null):null,
      get('/commits/'+commit.sha+'/check-runs').catch(()=>null)
    ]);
    return {repository,number,target,head:commit.sha,merge,state:pr.merged?'merged':pr.state==='open'?'open':'closed',
      included:relation?['identical','ahead'].includes(relation.status):null,
      checks:(runs?.check_runs??[]).filter((r:any)=>r.head_sha===commit.sha).map((r:any)=>({name:r.name,result:r.conclusion||r.status}))};
  }
};
export default {providers:{evidence:reader}};
