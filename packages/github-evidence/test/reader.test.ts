import {test} from 'node:test';
import assert from 'node:assert/strict';
import {reader} from '../index.js';
test('read only, stacked merge and unavailable checks',async()=>{
 const sha='b'.repeat(40);
 const result=await reader.inspect({secret:()=>undefined,fetch:async(url:string,init:any)=>{
 assert.equal(init.method,undefined);
 return Response.json(url.includes('compare')?{status:'ahead'}:url.includes('check-runs')?{}:url.includes('/pulls/')?
 {number:1,merged:true,base:{repo:{full_name:'a/b'}},merge_commit_sha:'a'.repeat(40)}:{sha})
 }} as any,{repository:'a/b',number:1,target:'main'});
 assert.equal(result.included,true);assert.deepEqual(result.checks,[]);
})
