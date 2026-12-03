import { expect, test } from "@playwright/test";

test.use({locale:"zh-CN"});

test("welcome actions and pending SSH tabs remain responsive through queue, retry, background success and cancellation", async ({page})=>{
  await page.addInitScript(()=>{
    const hosts=["Alpha","Beta"].map((name,index)=>({
      id:name.toLowerCase(),name,address:"192.0.2."+(index+10),port:22,username:"test",group:"Fixture",
      authMethod:"agent",credentialStore:"builtin",privateKeyPath:null,proxy:null,jumpHostId:null,
      startupDirectory:null,keepAliveSeconds:30,connectTimeoutSeconds:15,favorite:false,color:"#69a9f8",notes:"",
    }));
    let callbacks=0,sequence=0;
    let snapshot={revision:1,sessions:[] as any[],activeId:null as string|null,windows:[{id:"main",title:"Shell EX"}],totalSessions:0,globalHostIds:[] as string[],split:"none"};
    const calls:{cmd:string;hostId?:string;sessionId?:string;activate?:boolean;blocked?:boolean}[]=[];
    const probes=new Map<string,{resolve:(v:any)=>void;reject:(e:Error)=>void}>();
    const connects=new Map<string,(v:any)=>void>();
    let holdUnblock=false;
    let releaseUnblock:(()=>void)|undefined;
    Object.defineProperty(window,"isTauri",{value:true});
    Object.defineProperty(window,"__TAURI_INTERNALS__",{value:{
      metadata:{currentWindow:{label:"main"},currentWebview:{label:"main",windowLabel:"main"}},
      transformCallback:()=>++callbacks,unregisterCallback:()=>{},
      invoke:async(cmd:string,args:any={})=>{
        calls.push({cmd,hostId:args.hostId??args.session?.hostId,sessionId:args.sessionId??args.session?.id,activate:args.activate,blocked:args.layout?.blocked});
        switch(cmd){
          case "workspace_enabled":return true;
          case "hosts_list":return hosts;
          case "host_groups_list":return ["Fixture"];
          case "settings_get":case "workspace_get":return {};
          case "workspace_native_snapshot":return snapshot;
          case "workspace_native_layout":
            if(holdUnblock && !args.layout.blocked && snapshot.activeId){
              await new Promise<void>(resolve=>{releaseUnblock=resolve;});
            }
            return null;
          case "workspace_native_activate":
            snapshot={...snapshot,revision:snapshot.revision+1,activeId:args.sessionId};return snapshot;
          case "workspace_native_register":{
            const session=args.session;
            const sessions=args.replacesSessionId?snapshot.sessions.map(s=>s.id===args.replacesSessionId?session:s):[...snapshot.sessions,session];
            snapshot={...snapshot,revision:snapshot.revision+1,sessions,
              activeId:args.activate!==false||!snapshot.activeId||snapshot.activeId===args.replacesSessionId?session.id:snapshot.activeId,
              totalSessions:sessions.length,globalHostIds:sessions.map(s=>s.hostId)};
            return snapshot;
          }
          case "ssh_probe":return new Promise((resolve,reject)=>probes.set(args.hostId,{resolve,reject}));
          case "ssh_connect":return new Promise(resolve=>connects.set(args.hostId,resolve));
          case "session_close":{
            const sessions=snapshot.sessions.filter(s=>s.id!==args.sessionId);
            snapshot={...snapshot,revision:snapshot.revision+1,sessions,
              activeId:snapshot.activeId===args.sessionId?sessions.at(-1)?.id??null:snapshot.activeId,
              totalSessions:sessions.length,globalHostIds:sessions.map(s=>s.hostId)};
            return null;
          }
          case "plugin:event|listen":return ++callbacks;
          default:return null;
        }
      },
    }});
    Object.defineProperty(window,"__pendingFixture",{value:{
      disconnect:(id:string)=>{snapshot={...snapshot,revision:snapshot.revision+1,sessions:snapshot.sessions.map(s=>s.id===id?{...s,status:"closed"}:s)};},
      holdHandoff:()=>{holdUnblock=true;},handoffPending:()=>!!releaseUnblock,
      releaseHandoff:()=>{holdUnblock=false;releaseUnblock?.();releaseUnblock=undefined;},
      calls:()=>calls,probePending:(id:string)=>probes.has(id),connectPending:(id:string)=>connects.has(id),
      probe:(id:string,ok:boolean)=>{const pending=probes.get(id);if(!pending)throw Error("Probe not pending");probes.delete(id);
        if(ok)pending.resolve({trusted:true,changed:false,algorithm:"ssh-ed25519",fingerprint:"SHA256:fixture"});
        else pending.reject(Error("Fixture network refused"));},
      connect:(id:string)=>{const resolve=connects.get(id);if(!resolve)throw Error("Connect not pending");connects.delete(id);resolve({sessionId:"live-"+(++sequence),credentialSaveFailed:false});},
    }});
  });
  await page.goto("/");
  await expect(page.locator(".welcome-screen")).toBeVisible();
  await expect(page.locator(".welcome-logo")).toHaveAttribute("src","/ex-brand.png");
  await expect(page.locator(".brand-mark")).toHaveAttribute("src","/ex-brand.png");
  await expect.poll(()=>page.locator(".brand-mark").evaluate((image:HTMLImageElement)=>image.complete&&image.naturalWidth>0)).toBe(true);
  await expect(page.locator(".welcome-logo")).toBeVisible();
  await expect(page.locator(".welcome-features>div")).toHaveCount(3);
  const dialog=page.getByRole("dialog",{name:"连接管理",exact:true});
  const tabs=page.locator("[data-session-tab-id]");
  const selected=page.locator("[data-session-tab-id].selected");
  const status=page.locator(".connection-status-card");
  const probePending=(host:string)=>page.evaluate(id=>(window as any).__pendingFixture.probePending(id),host);
  const connectPending=(host:string)=>page.evaluate(id=>(window as any).__pendingFixture.connectPending(id),host);
  const completeProbe=(host:string,ok:boolean)=>page.evaluate(({host,ok})=>(window as any).__pendingFixture.probe(host,ok),{host,ok});
  const completeConnect=(host:string)=>page.evaluate(id=>(window as any).__pendingFixture.connect(id),host);
  const calls=()=>page.evaluate(()=>(window as any).__pendingFixture.calls());
  const open=async(host:string)=>{
    await page.getByRole("button",{name:"连接管理",exact:true}).click();
    await dialog.locator(".manager-host-name").filter({hasText:host}).dblclick();
    await expect(dialog).toHaveCount(0);
  };
  await page.locator("[data-action=welcome-manage]").click();
  await dialog.locator(".manager-host-name").filter({hasText:"Alpha"}).dblclick();
  await expect(dialog).toHaveCount(0);
  await expect(selected).toContainText("连接中");
  await expect(status).toContainText("Alpha");
  await expect.poll(()=>probePending("alpha")).toBe(true);
  const original=await selected.getAttribute("data-session-tab-id");
  expect(original).toMatch(/^attempt-/);
  // A slow connection does not disable the manager or suppress other tabs.
  await open("Beta");
  await expect(tabs).toHaveCount(2);
  await expect(selected).toContainText("Beta");
  expect(await probePending("beta")).toBe(false);
  await page.locator("[data-action=cancel-connection]").click();
  await expect(tabs).toHaveCount(1);
  await expect(selected).toHaveAttribute("data-session-tab-id",original!);
  await completeProbe("alpha",false);
  await expect(status).toContainText("Fixture network refused");
  await expect(selected).toContainText("连接失败");
  await expect(selected).toHaveAttribute("data-session-tab-id",original!);
  await page.locator("[data-action=retry-connection]").click();
  await expect(selected).toHaveAttribute("data-session-tab-id",original!);
  await expect.poll(()=>probePending("alpha")).toBe(true);
  await completeProbe("alpha",true);
  await expect.poll(()=>connectPending("alpha")).toBe(true);
  await page.evaluate(()=>(window as any).__pendingFixture.holdHandoff());
  await completeConnect("alpha");
  await expect(selected).toHaveAttribute("data-session-tab-id","live-1");
  await expect.poll(()=>page.evaluate(()=>(window as any).__pendingFixture.handoffPending())).toBe(true);
  await expect(page.locator(".native-workbench-handoff .connection-status-card")).toBeVisible();
  await expect(page.locator(".native-workbench-handoff")).toHaveCSS("pointer-events","none");
  await page.evaluate(()=>(window as any).__pendingFixture.releaseHandoff());
  await expect(status).toHaveCount(0);
  await expect(tabs).toHaveCount(1);
  // A background connection must not change the user's live selection.
  await open("Beta");
  await expect.poll(()=>probePending("beta")).toBe(true);
  await expect(status).toContainText("Beta");
  await tabs.filter({hasText:"Alpha"}).click();
  await expect(selected).toHaveAttribute("data-session-tab-id","live-1");
  await expect(status).toHaveCount(0);
  await completeProbe("beta",true);
  await expect.poll(()=>connectPending("beta")).toBe(true);
  await completeConnect("beta");
  await expect(page.locator('[data-session-tab-id="live-2"]')).toBeVisible();
  await expect(selected).toHaveAttribute("data-session-tab-id","live-1");
  expect((await calls()).filter((r:any)=>r.cmd==="workspace_native_register").map((r:any)=>r.activate)).toEqual([true,false]);
  // A transport that completes after the user closes its pending tab is cleaned up.
  await open("Alpha");
  await expect.poll(()=>probePending("alpha")).toBe(true);
  await completeProbe("alpha",true);
  await expect.poll(()=>connectPending("alpha")).toBe(true);
  await page.locator("[data-action=cancel-connection]").click();
  await expect(tabs).toHaveCount(2);
  await completeConnect("alpha");
  await expect.poll(async()=>(await calls()).some((r:any)=>r.cmd==="session_close"&&r.sessionId==="live-3")).toBe(true);
  await expect(tabs).toHaveCount(2);
  expect((await calls()).filter((r:any)=>r.cmd==="workspace_native_register").length).toBe(2);
  // A disconnected live tab is replaced in place, including a failed retry.
  await page.evaluate(()=>(window as any).__pendingFixture.disconnect("live-1"));
  const oldTab=page.locator('[data-session-tab-id="live-1"]');
  await expect(oldTab.locator('[data-action=tab-reconnect]')).toBeVisible();
  await oldTab.click({button:"right"});
  await page.locator('[data-action=menu-reconnect]').click();
  await expect(selected).toHaveAttribute("data-session-tab-id","live-1");
  await expect(tabs).toHaveCount(2);
  await expect.poll(()=>probePending("alpha")).toBe(true);
  await completeProbe("alpha",false);
  await expect(status).toContainText("Fixture network refused");
  await expect(tabs).toHaveCount(2);
  await expect(selected).toHaveAttribute("data-session-tab-id","live-1");
  await oldTab.locator('[data-action=tab-reconnect]').click();
  await expect.poll(()=>probePending("alpha")).toBe(true);
  await completeProbe("alpha",true);
  await expect.poll(()=>connectPending("alpha")).toBe(true);
  await completeConnect("alpha");
  await expect(selected).toHaveAttribute("data-session-tab-id","live-4");
  await expect(tabs).toHaveCount(2);
  await expect(tabs.first()).toHaveAttribute("data-session-tab-id","live-4");
  await expect(tabs.last()).toHaveAttribute("data-session-tab-id","live-2");
  await expect(status).toHaveCount(0);
  await expect(oldTab).toHaveCount(0);
});
