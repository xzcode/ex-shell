import { expect, test } from "@playwright/test";

test.use({locale:"zh-CN"});

test("standalone remote editor retains independent drafts, saves by version, and confirms native close",async({page})=>{
  await page.addInitScript(()=>{
    const documents=[{id:"one",sessionId:"a",hostName:"Server A",path:"/app/example.txt",plainText:true},{id:"two",sessionId:"b",hostName:"Server B",path:"/app/example.txt",plainText:false}];
    const files:Record<string,{path:string;text:string;version:string;size:number}>={one:{path:documents[0].path,text:"alpha",version:"a1",size:5},two:{path:documents[1].path,text:"beta",version:"b1",size:4}};
    let snapshot={documents:[...documents],activeId:"one" as string|null,closeRequested:0,theme:"gray"};
    let confirm=false, conflict=false, callbacks=0;
    let holdSave: (()=>void)|null=null;
    let pauseNextSave=false, failNextRead=false;
    const calls:Array<{command:string;args:any}>=[];
    Object.defineProperty(window,"isTauri",{value:true});
    Object.defineProperty(window,"__TAURI_INTERNALS__",{value:{
      metadata:{currentWindow:{label:"remote-editor"},currentWebview:{label:"remote-editor",windowLabel:"remote-editor"}},
      transformCallback:()=>++callbacks,unregisterCallback:()=>{},
      invoke:async(command:string,args:any={})=>{
        calls.push({command,args});
        switch(command){
          case "editor_window_snapshot":return snapshot;
          case "editor_window_read":{
            if(failNextRead){failNextRead=false;throw {code:"READ_FAILED",message:"Fixture remote read failed"};}
            return {...files[args.documentId]};
          }
          case "editor_window_select":snapshot={...snapshot,activeId:args.documentId};return null;
          case "editor_window_save":{
            if(pauseNextSave){pauseNextSave=false;await new Promise<void>(resolve=>{holdSave=resolve;});}
            const old=files[args.documentId];
            if(conflict&&args.documentId==="two")throw {code:"FILE_CONFLICT",message:"Fixture remote file changed"};
            if(old.version!==args.expectedVersion)throw {code:"FILE_CONFLICT",message:"Incorrect expected version"};
            const next={...old,text:args.text,version:old.version+"x",size:args.text.length};
            files[args.documentId]=next;return next;
          }
          case "editor_window_save_copy":return {path:args.path,text:args.text,version:"copy1",size:args.text.length};
          case "editor_window_close":{
            const docs=snapshot.documents.filter(d=>!args.documentIds.includes(d.id));
            snapshot={...snapshot,documents:docs,activeId:docs[0]?.id??null};return null;
          }
          case "plugin:dialog|message":return confirm?"确认":"取消";
          case "plugin:dialog|ask":return confirm;
          default:return null;
        }
      }
    }});
    Object.defineProperty(window,"__editorFixture",{value:{calls:()=>calls,allowClose:(v:boolean)=>{confirm=v;},pauseSave:()=>{pauseNextSave=true;},releaseSave:()=>{holdSave?.();holdSave=null;},conflict:(v:boolean)=>{conflict=v;},setRemote:(id:string,text:string)=>{files[id]={...files[id],text,version:files[id].version+"r",size:text.length};},failRead:()=>{failNextRead=true;},nativeClose:()=>{snapshot={...snapshot,closeRequested:snapshot.closeRequested+1};}}});
  });
  await page.setViewportSize({width:1200,height:800});
  await page.goto("/");
  const tabs=page.getByRole("tab");
  const pane=page.locator(".editor-window-pane:visible");
  const editor=pane.locator(".monaco-editor");
  const sync=page.locator(".editor-window-status .file-sync-indicator");
  const fixture=()=>page.evaluate(()=>(window as any).__editorFixture.calls());
  const type=async(text:string)=>{
    await editor.locator(".view-lines").click({position:{x:15,y:10}});
    await page.keyboard.press("Control+a");
    await page.keyboard.insertText(text);
    await expect(editor.locator(".view-lines")).toContainText(text);
  };
  await expect(tabs).toHaveCount(2);
  await expect(editor.locator(".view-lines")).toContainText("alpha");
  await type("alpha edited");
  await expect(tabs.first().locator(".editor-window-dirty")).toBeVisible();
  await tabs.last().click();
  await expect(editor.locator(".view-lines")).toContainText("beta");
  await type("beta edited");
  await tabs.first().click();
  await expect(editor.locator(".view-lines")).toContainText("alpha edited");
  await page.getByRole("button",{name:"保存",exact:true}).click();
  await expect.poll(async()=>(await fixture()).find((c:any)=>c.command==="editor_window_save")?.args).toEqual({documentId:"one",text:"alpha edited",expectedVersion:"a1"});
  await expect(tabs.first().locator(".editor-window-dirty")).toHaveCount(0);
  await expect(sync).toHaveAttribute("data-sync-state","saved");
  await expect(sync).toHaveText(/已同步至服务器 · \d{2}:\d{2}:\d{2}/);
  await expect(tabs.first()).toHaveAttribute("data-sync-state","saved");
  await expect(tabs.last()).toHaveAttribute("data-sync-state","dirty");
  await tabs.last().click();
  await expect(sync).toHaveAttribute("data-sync-state","dirty");
  await expect(sync).toHaveText("本地修改未同步");
  await page.evaluate(()=>(window as any).__editorFixture.conflict(true));
  await page.getByRole("button",{name:"保存",exact:true}).click();
  await expect(pane).toContainText("Fixture remote file changed");
  await expect(sync).toHaveAttribute("data-sync-state","conflict");
  await expect(tabs.last().locator(".editor-window-dirty")).toBeVisible();
  await expect(editor.locator(".view-lines")).toContainText("beta edited");
  // One failed background document must not be hidden by another successful save.
  await tabs.first().click();
  await type("alpha batch edit");
  await page.evaluate(()=>(window as any).__editorFixture.pauseSave());
  await page.getByRole("button",{name:"保存全部",exact:true}).click();
  await expect.poll(async()=>(await fixture()).filter((c:any)=>c.command==="editor_window_save").length).toBe(3);
  await expect(sync).toHaveAttribute("data-sync-state","saving");
  await expect(tabs.first()).toHaveAttribute("data-sync-state","saving");
  await tabs.last().click();
  await expect(sync).toHaveAttribute("data-sync-state","conflict");
  await tabs.first().click();
  await expect(sync).toHaveAttribute("data-sync-state","saving");
  await expect(page.getByRole("button",{name:"保存全部",exact:true})).toBeDisabled();
  await page.keyboard.press("Control+Shift+s");
  await page.evaluate(()=>(window as any).__editorFixture.nativeClose());
  await expect(page.locator(".editor-window-status")).toContainText("文件正在处理，请完成后再关闭。");
  expect((await fixture()).filter((c:any)=>c.command==="editor_window_close")).toHaveLength(0);
  await page.evaluate(()=>(window as any).__editorFixture.releaseSave());
  await expect(page.locator(".editor-window-status")).toContainText("批量保存：成功 1，失败 1。");
  expect((await fixture()).filter((c:any)=>c.command==="editor_window_save")).toHaveLength(4);
  await expect(tabs.first().locator(".editor-window-dirty")).toHaveCount(0);
  await expect(tabs.last().getByRole("img",{name:"文件操作失败"})).toBeVisible();
  await expect(tabs.first()).toHaveAttribute("data-sync-state","saved");
  await expect(tabs.last()).toHaveAttribute("data-sync-state","conflict");
  await expect(sync).toHaveAttribute("data-sync-state","saved");
  await expect(tabs.last().locator(".editor-window-dirty")).toBeVisible();
  await tabs.last().click();
  await expect(editor.locator(".view-lines")).toContainText("beta edited");
  await page.getByRole("button",{name:"另存副本",exact:true}).click();
  await page.getByRole("textbox",{name:"远程路径"}).fill("/app/copy.txt");
  await page.getByRole("button",{name:"保存新文件",exact:true}).click();
  await expect.poll(async()=>(await fixture()).find((c:any)=>c.command==="editor_window_save_copy")?.args).toEqual({documentId:"two",path:"/app/copy.txt",text:"beta edited"});
  await expect(sync).toHaveAttribute("data-sync-state","conflict");
  await expect(page.locator(".editor-window-status")).toContainText("副本已保存，原编辑内容保持不变。");
  await expect(tabs.last().locator(".editor-window-dirty")).toBeVisible();
  await tabs.first().click();
  await expect(sync).toHaveAttribute("data-sync-state","saved");
  await expect(page.locator(".editor-window-status")).not.toContainText("副本已保存");
  // Read-only verification has a separate timestamp and never sends a save.
  const writesBefore=(await fixture()).filter((c:any)=>c.command==="editor_window_save"||c.command==="editor_window_save_copy").length;
  const verify=page.getByRole("button",{name:"校验服务端",exact:true});
  await verify.click();
  await expect(sync).toHaveAttribute("data-sync-state","verified");
  await expect(sync).toHaveText(/已校验服务端内容 · \d{2}:\d{2}:\d{2}/);
  await page.evaluate(()=>(window as any).__editorFixture.setRemote("one","alpha changed on server"));
  await verify.click();
  await expect(sync).toHaveAttribute("data-sync-state","conflict");
  await expect(editor.locator(".view-lines")).toContainText("alpha batch edit");
  await page.evaluate(()=>(window as any).__editorFixture.failRead());
  await verify.click();
  await expect(sync).toHaveAttribute("data-sync-state","verify-error");
  await expect(pane).toContainText("Fixture remote read failed");
  await expect(editor.locator(".view-lines")).toContainText("alpha batch edit");
  await tabs.last().click();
  await expect(sync).toHaveAttribute("data-sync-state","conflict");
  // Server unchanged: a different local draft remains dirty, not synchronized.
  await verify.click();
  await expect(sync).toHaveAttribute("data-sync-state","dirty");
  await expect(editor.locator(".view-lines")).toContainText("beta edited");
  // Content equality can recover a write whose acknowledgement was lost.
  await page.evaluate(()=>(window as any).__editorFixture.setRemote("two","beta edited"));
  await verify.click();
  await expect(sync).toHaveAttribute("data-sync-state","verified");
  await expect(tabs.last().locator(".editor-window-dirty")).toHaveCount(0);
  expect((await fixture()).filter((c:any)=>c.command==="editor_window_save"||c.command==="editor_window_save_copy")).toHaveLength(writesBefore);
  await tabs.first().click();
  await expect(sync).toHaveAttribute("data-sync-state","verify-error");
  await tabs.last().click();
  await type("beta pending close");
  await page.evaluate(()=>(window as any).__editorFixture.nativeClose());
  await expect.poll(async()=>(await fixture()).filter((c:any)=>c.command.startsWith("plugin:dialog|")).length).toBeGreaterThan(0);
  await expect(tabs).toHaveCount(2);
  expect((await fixture()).filter((c:any)=>c.command==="editor_window_close")).toHaveLength(0);
  await page.evaluate(() => {
    (window as any).__editorFixture.allowClose(true);
    (window as any).__editorFixture.nativeClose();
  });
  await expect(tabs).toHaveCount(0);
  expect((await fixture()).filter((c:any)=>c.command==="editor_window_read")).toHaveLength(7);
});
