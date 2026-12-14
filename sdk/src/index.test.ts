import { test } from "node:test";
import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { ZooApp, ZooError, verifySignature, type Delivery } from "./index.ts";

test("verifies raw HTTP signatures and rejects stale or modified payloads", async () => {
 const timestamp="1793059200",body='{"event":"hello"}',secret="test signing secret";
 const signature=`v1=${createHmac("sha256",secret).update(`v1:${timestamp}:${body}`).digest("hex")}`;
 const now=Number(timestamp)*1000;
 assert.equal(await verifySignature(secret,timestamp,body,signature,now),true);
 assert.equal(await verifySignature(secret,timestamp,`${body} `,signature,now),false);
 assert.equal(await verifySignature(secret,timestamp,body,signature,now+301000),false);
});
test("deduplicates concurrent deliveries and retries failed handlers", async () => {
 const client=new ZooApp({baseUrl:"https://zoo.example",credentials:{access_token:"access",refresh_token:"refresh"}});
 const delivery:Delivery={delivery_id:"delivery",ack_token:"ack",attempt:1,event:{id:"event",version:1,type:"message.created",actor_id:"user",data:{}}};
 let calls=0;
 const handler=async()=>{calls++;await Promise.resolve();};
 await Promise.all([client.dispatch(delivery,handler),client.dispatch(delivery,handler)]);
 await client.dispatch(delivery,handler);assert.equal(calls,1);
 const second={...delivery,event:{...delivery.event,id:"second"}};
 await assert.rejects(client.dispatch(second,async()=>{throw new Error("retry me");}));
 await client.dispatch(second,handler);assert.equal(calls,2);
});
test("refreshes credentials and retains the message id across a retry",async()=>{
 const messages:Record<string,unknown>[]=[];let saved=false;
 const fetcher:typeof fetch=async(input,init)=>{
  if(String(input).endsWith("/oauth/token"))return Response.json({access_token:"new",refresh_token:"rotated"});
  const body=JSON.parse(String(init?.body));messages.push(body);
  if(messages.length===1)return Response.json({error:"expired"},{status:401});
  assert.equal(new Headers(init?.headers).get("authorization"),"Bearer new");
  return Response.json({data:{id:body.id},txid:"42"});
 };
 const client=new ZooApp({baseUrl:"https://zoo.example",credentials:{access_token:"old",refresh_token:"refresh"},fetch:fetcher,saveCredentials:async()=>{saved=true;}});
 const message=await client.postMessage({channel_id:"channel",content:"hello"});
 assert.equal(messages[0].id,messages[1].id);assert.equal(message.id,messages[0].id);assert.equal(saved,true);
});

test("a cancelled write stops waiting for the shared refresh", { timeout: 5_000 }, async () => {
  const refreshStarted = Promise.withResolvers<void>();
  const finishRefresh = Promise.withResolvers<Response>();
  let refreshes = 0;
  const client = new ZooApp({
    baseUrl: "https://zoo.example",
    credentials: { access_token: "old", refresh_token: "refresh" },
    fetch: async (url, init) => {
      if (String(url).endsWith("/oauth/token")) {
        refreshes++;
        refreshStarted.resolve();
        return finishRefresh.promise;
      }
      if (new Headers(init?.headers).get("authorization") === "Bearer old") {
        return Response.json({ error: "expired" }, { status: 401 });
      }
      return Response.json({ data: { id: JSON.parse(String(init?.body)).id }, txid: "42" });
    },
  });
  const controller = new AbortController();
  const input = { channel_id: "channel", content: "test" };
  const first = client.postMessage({ ...input, id: "first" }, controller.signal);
  const rejected = assert.rejects(first, { name: "AbortError" });
  await refreshStarted.promise;
  const second = client.postMessage({ ...input, id: "second" });
  controller.abort();
  await rejected;
  finishRefresh.resolve(Response.json({ access_token: "new", refresh_token: "rotated" }));
  assert.deepEqual(await second, { id: "second" });
  assert.equal(refreshes, 1);
});

test("does not refresh a static access token on REST or Shape errors", async () => {
  const requests: string[] = [];
  const client = new ZooApp({
    baseUrl: "https://zoo.example",
    accessToken: "static",
    fetch: async (url, init) => {
      requests.push(new URL(String(url)).pathname);
      assert.equal(new Headers(init?.headers).get("authorization"), "Bearer static");
      return Response.json({ error: "expired" }, { status: 401 });
    },
  });
  const expired = (error: unknown) => error instanceof ZooError && error.status === 401;
  await assert.rejects(client.request("GET", "/auth"), expired);
  await assert.rejects(client.shape("channels", { offset: "now" }), expired);
  assert.deepEqual(requests, ["/api/apps/v1/auth", "/api/apps/v1/shapes/channels"]);
});

test("deduplicates deliveries when an EventStore read returns a delayed stale result", async () => {
 let reads=0,calls=0;
 let release!: (seen:boolean)=>void;
 const staleRead=new Promise<boolean>(resolve=>{release=resolve;});
 const client=new ZooApp({baseUrl:"https://zoo.example",credentials:{access_token:"a",refresh_token:"r"},eventStore:{has:async()=>++reads===1?false:staleRead,mark:async()=>{}}});
 const delivery:Delivery={delivery_id:"delivery",ack_token:"ack",attempt:1,event:{id:"async-event",version:1,type:"message.created",actor_id:"user",data:{}}};
 const handler=async()=>{calls++;};
 const first=client.dispatch(delivery,handler);
 const duplicate=client.dispatch(delivery,handler);
 await first;
 release(false);
 await duplicate;
 assert.equal(calls,1,"A delayed has() result must not run the same side effect twice");
 await client.dispatch(delivery,handler);
 assert.equal(calls,1);
});

test("shares a failing EventStore read and permits a later retry", async () => {
 let reads=0,calls=0;
 const client=new ZooApp({baseUrl:"https://zoo.example",credentials:{access_token:"a",refresh_token:"r"},eventStore:{has:async()=>{if(++reads===1)throw new Error("store unavailable");return false;},mark:async()=>{}}});
 const delivery:Delivery={delivery_id:"delivery",ack_token:"ack",attempt:1,event:{id:"retry-store",version:1,type:"message.created",actor_id:"user",data:{}}};
 const handler=async()=>{calls++;};
 const results=await Promise.allSettled([client.dispatch(delivery,handler),client.dispatch(delivery,handler)]);
 assert.ok(results.every(result=>result.status==="rejected"));
 assert.equal(calls,0);
 await client.dispatch(delivery,handler);
 assert.equal(calls,1);
});
