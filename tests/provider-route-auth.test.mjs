import test from 'node:test';
import assert from 'node:assert/strict';
import worker from '../src/index.ts';
import { AuthService } from '../src/services/auth.ts';

const secret='test-only-provider-route-signing-secret';
const serviceToken='test-only-scoped-token-with-more-than-thirty-two-characters';
const env={AUTH_SECRET:secret,AI_TOOLS_TOKEN:serviceToken,AI_GATEWAY_API_KEY:'test-environment-key',DB:{prepare(){return {first:async()=>null};}}};
const context={waitUntil(){}};
const base='https://store.example';

test('Provider settings reject unauthenticated, member, and scoped tool-token requests',async()=>{
  const member=await AuthService.createSessionToken({email:'member@example.invalid',role:'member'},secret);
  for(const [authorization,status]of [[null,401],['Bearer '+member,403],['Bearer '+serviceToken,401]]){
    const response=await worker.fetch(new Request(base+'/api/ai/providers',{headers:authorization?{Authorization:authorization}:{}}),env,context);
    assert.equal(response.status,status);
    assert.equal(response.headers.get('Cache-Control'),'private, no-store');
  }
});

test('Signed admin can read default provider order without receiving keys',async()=>{
  const token=await AuthService.createSessionToken({email:'admin@example.invalid',role:'admin'},secret);
  const response=await worker.fetch(new Request(base+'/api/ai/providers',{headers:{Authorization:'Bearer '+token}}),env,context);
  assert.equal(response.status,200);
  const text=await response.text();
  assert.ok(!text.includes('test-environment-key'));
  const data=JSON.parse(text);
  assert.equal(data.providers[0].type,'gemini');
  assert.equal(data.providers[1].type,'workers_ai');
  assert.equal(data.providers[0].hasApiKey,true);
});

test('Foreign-origin cookie writes to providers are blocked before parsing secrets',async()=>{
  const token=await AuthService.createSessionToken({email:'admin@example.invalid',role:'admin'},secret);
  const response=await worker.fetch(new Request(base+'/api/ai/providers',{method:'PUT',headers:{Cookie:'session='+token,Origin:'https://evil.workers.dev','Content-Type':'application/json'},body:'{}'}),env,context);
  assert.equal(response.status,403);
});
