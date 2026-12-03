import { expect, test } from "@playwright/test";

test.use({ locale: "zh-CN" });

test("native shell exposes full tab groups, split controls and explicit window targets", async ({ page }) => {
  await page.addInitScript(() => {
    const sessions = ["a", "b"].map(id => ({
      id, hostId: null, name: "Fixture " + id, local: true, status: "connected", connectedAt: 1,
    }));
    let snapshot = {revision:1, sessions, activeId:"b", windows:[{id:"main",title:"Shell EX"},{id:"workbench-two",title:"Shell EX · 2"}], totalSessions:2, globalHostIds:[], split:"none"};
    const requests: Array<{command:string;args:any}> = [];
    let callbacks = 0;
    Object.defineProperty(window, "isTauri", {value:true});
    Object.defineProperty(window, "__TAURI_INTERNALS__", {value:{
      metadata:{currentWindow:{label:"main"},currentWebview:{label:"main",windowLabel:"main"}},
      transformCallback:()=>++callbacks, unregisterCallback:()=>{},
      invoke:async (command:string,args:any={})=>{
        requests.push({command,args});
        if(command==="workspace_enabled") return true;
        if(command==="workspace_native_snapshot") return snapshot;
        if(command==="workspace_native_split"){
          snapshot={...snapshot,revision:snapshot.revision+1,split:args.split};return snapshot;
        }
        if(command==="workspace_native_move"){
          snapshot={...snapshot,revision:snapshot.revision+1,sessions:snapshot.sessions.filter(s=>s.id!==args.sessionId),activeId:"a",split:"none"};return null;
        }
        if(command==="hosts_list"||command==="host_groups_list") return [];
        if(command==="workspace_get"||command==="settings_get") return {};
        if(command==="plugin:event|listen") return ++callbacks;
        return null;
      }
    }});
    Object.defineProperty(window,"__nativeShellFixture",{value:{requests:()=>requests}});
  });
  await page.goto("/");
  await expect(page.locator(".native-workbench-shell")).toBeVisible();
  await expect(page.locator("[data-session-tab-id]")).toHaveCount(2);
  await page.getByRole("button",{name:"左右分屏",exact:true}).click();
  await expect.poll(()=>page.evaluate(()=>(window as any).__nativeShellFixture.requests().some((r:any)=>r.command==="workspace_native_split"&&r.args.split==="horizontal"))).toBe(true);
  await page.getByRole("button",{name:"连接管理",exact:true}).click();
  await expect(page.getByRole("dialog",{name:"连接管理",exact:true})).toBeVisible();
  await expect.poll(()=>page.evaluate(()=>(window as any).__nativeShellFixture.requests().filter((r:any)=>r.command==="workspace_native_layout").at(-1)?.args.layout.blocked)).toBe(true);
  await page.keyboard.press("Escape");
  await page.locator('[data-session-tab-id="b"]').click({button:"right"});
  await expect(page.locator(".session-tab-menu")).toBeVisible();
  await page.locator('[data-window-target="workbench-two"]').click();
  await expect(page.locator("[data-session-tab-id]")).toHaveCount(1);
  await expect.poll(()=>page.evaluate(()=>(window as any).__nativeShellFixture.requests().some((r:any)=>r.command==="workspace_native_move"&&r.args.sessionId==="b"&&r.args.target==="workbench-two"))).toBe(true);
  const bounds=(await page.locator('[data-session-tab-id="a"]').boundingBox())!;
  const x=Math.round(bounds.x+bounds.width/2), y=Math.round(bounds.y+bounds.height+85);
  await page.mouse.move(x,Math.round(bounds.y+bounds.height/2));
  await page.mouse.down();
  await page.mouse.move(x,y,{steps:10});
  await expect(page.locator(".session-tab-drag-preview")).toBeVisible();
  await page.mouse.up();
  await expect.poll(()=>page.evaluate(()=>(window as any).__nativeShellFixture.requests().find((r:any)=>r.command==="workspace_native_move"&&r.args.sessionId==="a")?.args)).toMatchObject({sessionId:"a",target:null,dropPoint:{x,y}});
});

test("native session renderer keeps ordinary file state and one terminal subscription across parent moves", async ({ page }) => {
  await page.addInitScript(()=>{
    const session={id:"fixture-remote",hostId:"host",name:"Remote fixture",local:false,status:"connected",connectedAt:1};
    let context:any={session,active:true,visible:true,terminalOnly:false,split:"none",secondaryId:null,monitorDetached:false,windowId:"main",settings:{theme:"gray",monitorInterval:3,fontSize:13,fontFamily:"monospace",scrollback:10000},workspace:{}};
    let callbacks=0,subscriptions=0,files=0;
    let changed=false;
    let savePending: (()=>void)|undefined;
    let sudoVersion="root1", sudoText="root original";
    let denySave=false;
    const handlers=new Map<number,(event:any)=>void>();
    let directoryHandler:number|undefined;
    let releaseHome: (()=>void) | undefined;
    const requests:Array<{command:string;args:any}>=[];
    Object.defineProperty(window,"isTauri",{value:true});
    Object.defineProperty(window,"__TAURI_INTERNALS__",{value:{
      metadata:{currentWindow:{label:"main"},currentWebview:{label:"workspace-view-fixture-remote",windowLabel:"main"}},
      transformCallback:(handler:(event:any)=>void)=>{const id=++callbacks;handlers.set(id,handler);return id;},unregisterCallback:(id:number)=>{handlers.delete(id);},
      invoke:async(command:string,args:any={})=>{
        requests.push({command,args});
        switch(command){
          case "workspace_native_context": return context;
          case "workspace_native_subscribe": subscriptions++;return null;
          case "editor_window_enabled":return true;
          case "editor_window_open":return null;
          case "plugin:dialog|ask":return true;
          case "plugin:dialog|message":return "确认";
          case "sftp_sudo_enable":return "sudo-fixture";
          case "sftp_sudo_disable":return null;
          case "file_read":return {path:args.path,text:sudoText,version:sudoVersion,size:sudoText.length};
          case "file_save":{
            if(args.sessionId!=="sudo-fixture")throw {message:"Wrong sudo context"};
            if(args.expectedVersion!==sudoVersion)throw {message:"Wrong sudo version"};
            await new Promise<void>(resolve=>{savePending=resolve;});
            if(denySave)throw {message:"Fixture save conflict"};
            sudoText=args.text;sudoVersion+="x";
            return {path:args.path,text:sudoText,version:sudoVersion,size:sudoText.length};
          }
          case "sftp_realpath":
            files++;
            if(args.path===".") return new Promise<string>(resolve=>{releaseHome=()=>resolve("/app");});
            return args.path;
          case "sftp_list": {
            files++;
            const entry={name:"logs",path:"/app/logs",isDir:true,isSymlink:false,size:0,modified:100,permissions:493};
            if(args.path==="/")return [{...entry,name:"app",path:"/app"}];
            if(args.path==="/app")return [entry];
            return [{...entry,name:"example.log",path:"/app/logs/example.log",isDir:false,size:changed?200:100},...(changed?[{...entry,name:"example.copy",path:"/app/logs/example.copy",isDir:false,size:200}]:[])];
          }
          case "monitor_snapshot": return {hostname:"Remote fixture",os:"Linux",kernel:"6.1",cpuCores:4,uptime:120,load:[0.1,0.2,0.3],cpuPercent:12,memoryTotal:8192,memoryUsed:2048,swapTotal:0,swapUsed:0,diskTotal:16384,diskUsed:8192,networkRx:100,networkTx:200,networkInterfaces:[],diskMounts:[],processes:[]};
          case "plugin:event|listen":
            if(args.event==="remote-editor-directory-changed")directoryHandler=args.handler;
            return ++callbacks;
          case "transfers_list":case "snippets_list":case "tunnels_list":return [];
          default:return null;
        }
      }
    }});
    Object.defineProperty(window,"__nativeViewFixture",{value:{change:(patch:any)=>{context={...context,...patch};},files:()=>files,subscriptions:()=>subscriptions,requests:()=>requests,homePending:()=>!!releaseHome,releaseHome:()=>{releaseHome?.();releaseHome=undefined;},directoryReady:()=>directoryHandler!==undefined,savePending:()=>!!savePending,releaseSave:(fail:boolean)=>{denySave=fail;savePending?.();savePending=undefined;},editorChange:(sessionId:string,directory:string)=>{changed=true;if(directoryHandler!==undefined)handlers.get(directoryHandler)?.({event:"remote-editor-directory-changed",id:directoryHandler,payload:{sessionId,directory}});}}});
  });
  await page.setViewportSize({width:1500,height:930});
  await page.goto("/");
  const root=page.locator(".native-session-view");
  await expect(root).toHaveAttribute("data-window-id","main");
  const path=page.getByRole("textbox",{name:"远程目录"});
  await expect.poll(()=>page.evaluate(()=>(window as any).__nativeViewFixture.homePending())).toBe(true);
  // An old home-directory canonicalization is still in flight. Submitting a
  // new directory must not let its delayed response override the navigation.
  await path.fill("/app/logs");await path.press("Enter");
  await expect(page.locator(".file-panel")).toHaveAttribute("data-loaded-path","/app/logs");
  await expect(page.locator(".file-list tbody")).toContainText("example.log");
  await page.evaluate(()=>(window as any).__nativeViewFixture.releaseHome());
  await expect(path).toHaveValue("/app/logs");
  await expect(page.locator(".file-panel")).toHaveAttribute("data-loaded-path","/app/logs");
  await expect(page.locator(".folder-tree-loading")).toHaveCount(0);
  await expect(page.locator(".monitor-panel")).toContainText("12.0%");
  await expect.poll(()=>page.evaluate(()=>(window as any).__nativeViewFixture.requests().filter((r:any)=>r.command==="workspace_native_ready").length)).toBe(1);
  const monitor=page.locator(".monitor-panel");
  const terminal=page.locator(".terminal-canvas");
  const monitorBox=(await monitor.boundingBox())!;
  const terminalBox=(await terminal.boundingBox())!;
  await page.evaluate(()=>(window as any).__nativeViewFixture.change({active:false,visible:false,terminalOnly:false}));
  await expect(root).toHaveAttribute("data-session-active","false");
  await expect(monitor).toBeVisible();
  await expect(monitor).toContainText("12.0%");
  expect((await monitor.boundingBox())!.width).toBe(monitorBox.width);
  expect((await terminal.boundingBox())!.x).toBe(terminalBox.x);
  expect((await terminal.boundingBox())!.width).toBe(terminalBox.width);
  await page.evaluate(()=>(window as any).__nativeViewFixture.change({active:true,visible:true}));
  await expect(root).toHaveAttribute("data-session-active","true");
  expect((await monitor.boundingBox())!.width).toBe(monitorBox.width);
  expect((await terminal.boundingBox())!.x).toBe(terminalBox.x);
  await page.locator(".monitor-panel").getByRole("button",{name:"暂停监控",exact:true}).click();
  const curve=await page.locator('[data-chart="cpu"] polyline').getAttribute("points");
  expect(curve).toBeTruthy();
  await page.locator(".terminal-canvas").evaluate(el=>el.setAttribute("data-fixture-mounted","yes"));
  const before=await page.evaluate(()=>(window as any).__nativeViewFixture.files());
  await page.evaluate(()=>(window as any).__nativeViewFixture.change({windowId:"workbench-two"}));
  await expect(root).toHaveAttribute("data-window-id","workbench-two");
  await expect(path).toHaveValue("/app/logs");
  await expect(page.locator(".terminal-canvas")).toHaveAttribute("data-fixture-mounted","yes");
  await expect(page.locator('[data-chart="cpu"] polyline')).toHaveAttribute("points",curve!);
  await page.evaluate(()=>(window as any).__nativeViewFixture.change({split:"horizontal",secondaryId:"other"}));
  await expect(page.locator(".native-split-gap")).toBeVisible();
  await expect.poll(()=>page.evaluate(()=>(window as any).__nativeViewFixture.requests().some((r:any)=>r.command==="workspace_native_split_geometry"&&r.args.secondaryId==="other"&&r.args.area?.width>0))).toBe(true);
  await page.evaluate(()=>(window as any).__nativeViewFixture.change({split:"none",secondaryId:null,active:false,terminalOnly:true}));
  await expect(root).toHaveClass(/terminal-only/);
  await expect(page.locator(".bottom-panel")).toBeHidden();
  await expect(page.locator(".terminal-canvas")).toHaveAttribute("data-fixture-mounted","yes");
  await page.evaluate(()=>(window as any).__nativeViewFixture.change({windowId:"main",active:true,terminalOnly:false}));
  await expect(root).toHaveAttribute("data-window-id","main");
  await expect(path).toHaveValue("/app/logs");
  await expect(page.locator(".file-list tbody")).toContainText("example.log");
  expect(await page.evaluate(()=>(window as any).__nativeViewFixture.subscriptions())).toBe(1);
  expect(await page.evaluate(()=>(window as any).__nativeViewFixture.files())).toBe(before);
  await page.locator(".file-list tbody tr").filter({hasText:"example.log"}).dblclick();
  await expect.poll(()=>page.evaluate(()=>(window as any).__nativeViewFixture.requests().find((r:any)=>r.command==="editor_window_open")?.args)).toMatchObject({sessionId:"fixture-remote",path:"/app/logs/example.log",hostName:"Remote fixture"});
  await expect(page.locator(".modal-scrim")).toHaveCount(0);
  await expect.poll(()=>page.evaluate(()=>(window as any).__nativeViewFixture.directoryReady())).toBe(true);
  const selectedRow=page.locator(".file-list tbody tr").filter({hasText:"example.log"});
  await selectedRow.click();
  const beforeChange=await page.evaluate(()=>(window as any).__nativeViewFixture.files());
  await page.evaluate(()=>{
    const f=(window as any).__nativeViewFixture;
    f.editorChange("other-session","/app/logs");
    f.editorChange("fixture-remote","/another");
  });
  expect(await page.evaluate(()=>(window as any).__nativeViewFixture.files())).toBe(beforeChange);
  await expect(page.locator(".file-list tbody")).not.toContainText("example.copy");
  await page.evaluate(()=>(window as any).__nativeViewFixture.editorChange("fixture-remote","/app/logs"));
  await expect(page.locator(".file-list tbody")).toContainText("example.copy");
  await expect(path).toHaveValue("/app/logs");
  await expect(page.locator(".terminal-canvas")).toHaveAttribute("data-fixture-mounted","yes");
  expect(await page.evaluate(()=>(window as any).__nativeViewFixture.files())).toBe(beforeChange+2);

  // Elevated edits use the existing revocable SFTP context, not the shared editor.
  await page.locator(".sudo-mode-button").click();
  await expect(page.locator(".sudo-mode-button")).toHaveAttribute("aria-pressed","true");
  await expect(page.locator(".file-panel")).toHaveAttribute("data-loaded-path","/app/logs");
  await selectedRow.dblclick();
  const sudoEditor=page.getByRole("dialog",{name:/\[sudo\]/});
  const code=sudoEditor.locator(".monaco-editor .view-lines");
  await expect(code).toContainText("root original");
  await code.click({position:{x:15,y:10}});
  await page.keyboard.press("Control+a");
  await page.keyboard.insertText("root edited");
  await expect(code).toContainText("root edited");
  await sudoEditor.getByRole("button",{name:/^保存/}).click();
  await expect.poll(()=>page.evaluate(()=>(window as any).__nativeViewFixture.savePending())).toBe(true);
  const saveCalls=()=>page.evaluate(()=>(window as any).__nativeViewFixture.requests().filter((r:any)=>r.command==="file_save"));
  expect(await saveCalls()).toHaveLength(1);
  await page.keyboard.press("Control+s");
  await sudoEditor.getByRole("button",{name:"关闭",exact:true}).click();
  await expect(sudoEditor).toBeVisible();
  expect(await saveCalls()).toHaveLength(1);
  await page.evaluate(()=>(window as any).__nativeViewFixture.releaseSave(true));
  await expect(sudoEditor).toContainText("Fixture save conflict");
  await expect(code).toContainText("root edited");
  await sudoEditor.getByRole("button",{name:/^保存/}).click();
  await expect.poll(()=>page.evaluate(()=>(window as any).__nativeViewFixture.savePending())).toBe(true);
  await page.evaluate(()=>(window as any).__nativeViewFixture.releaseSave(false));
  await expect(sudoEditor.getByRole("button",{name:/^保存/})).toBeDisabled();
  expect((await saveCalls()).map((r:any)=>r.args)).toEqual([
    {sessionId:"sudo-fixture",path:"/app/logs/example.log",text:"root edited",expectedVersion:"root1"},
    {sessionId:"sudo-fixture",path:"/app/logs/example.log",text:"root edited",expectedVersion:"root1"},
  ]);
  await sudoEditor.getByRole("button",{name:"关闭",exact:true}).click();
  await expect(sudoEditor).toHaveCount(0);
  await page.locator(".sudo-mode-button").click();
  await expect(page.locator(".sudo-mode-button")).toHaveAttribute("aria-pressed","false");
  await expect.poll(()=>page.evaluate(()=>(window as any).__nativeViewFixture.requests().some((r:any)=>r.command==="sftp_sudo_disable"&&r.args.contextId==="sudo-fixture"))).toBe(true);
});
