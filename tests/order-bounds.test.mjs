import test from 'node:test';
import assert from 'node:assert/strict';
import { OrderProcessor } from '../src/services/order-processor.ts';

test('Oversized batches retain every source and atomically notify customer and admin', async () => {
  let committed=[];
  const db={prepare(sql){return {sql,args:[],bind(...args){this.args=args;return this;},async first(){return null;}};},async batch(statements){committed=statements;return statements.map(()=>({success:true}));}};
  const ids=Array.from({length:16},(_,i)=>'source-'+i);
  const result=await OrderProcessor.processBatch(db,{AUTH_SECRET:'test-only-secret',PUBLIC_APP_URL:'https://store.example'},'bounded-batch','customer',ids);
  assert.equal(result.status,'review_required');
  assert.equal(committed.filter(s=>s.sql.includes('INTO order_messages')).length,16);
  const outgoing=committed.find(s=>s.sql.includes('INTO outbox'));
  assert.ok(outgoing);
  assert.match(JSON.parse(outgoing.args[3]).text,/not been placed/);
  assert.ok(committed.some(s=>s.sql.includes('INTO admin_events')));
});

test('Downloader failure sentinel is terminal review, not pending or a caption-only order', async () => {
  let committed=[];
  const message={id:'image-failed',customer_wa_id:'customer',type:'image',body:'Order two packs\n[MEDIA_DOWNLOAD_FAILED: rejected]',media_r2_key:null,media_mime:'image/png',error_code:null,created_at:Math.floor(Date.now()/1000)};
  const db={prepare(sql){return {sql,args:[],bind(...args){this.args=args;return this;},async first(){return null;},async all(){return {results:sql.includes('SELECT * FROM messages WHERE id')?[message]:[]};}};},async batch(statements){committed=statements;return statements.map(()=>({success:true}));}};
  const result=await OrderProcessor.processBatch(db,{AUTH_SECRET:'test-only-secret',PUBLIC_APP_URL:'https://store.example'},'failed-media','customer',['image-failed']);
  assert.equal(result.status,'review_required');
  assert.ok(committed.some(s=>s.sql.includes('INTO outbox')));
  assert.ok(committed.some(s=>s.sql.includes('INTO admin_events')));
  assert.ok(!committed.some(s=>s.sql.includes('INTO private_bills')));
});
