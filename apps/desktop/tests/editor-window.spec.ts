import { expect, test } from "@playwright/test";

test.use({locale:"zh-CN"});

test("standalone remote editor retains independent drafts, saves by version, and confirms native close",async({page})=>{
  await page.addInitScript(()=>{
    const documents=[{id:"one",sessionId:"a",hostName:"Server A",path:"/app/example.txt",plainText:true},{id:"two",sessionId:"b",hostName:"Server B",path:"/app/example.txt",plainText:false}];
    const files:Record<string,{path:string;text:string;version:string;size:number}>={one:{path:documents[0].path,text:"alpha",version:"a1",size:5},two:{path:documents[1].path,text:"beta",version:"b1",size:4}};
    let snapshot={documents:[...documents],activeId:"one" as string|null,closeRequested:0,theme:"gray"};
    let confirm=false, conflict=false, callbacks=0;
    const calls:Array<{command:string;args:any}>=[];
    Object.defineProperty(window,"isTauri",{value:true});
    Object.defineProperty(window,"__TAURI_INTERNALS__",{value:{
      metadata:{currentWindow:{label:"remote-editor"},currentWebview:{label:"remote-editor",windowLabel:"remote-editor"}},
      transformCallback:()=>++callbacks,unregisterCallback:()=>{},
      invoke:async(command:string,args:any={})=>{
        calls.push({command,args});
        switch(command){
          case "editor_window_snapshot":return snapshot;
          case "editor_window_read":return {...files[args.documentId]};
          case "editor_window_select":snapshot={...snapshot,activeId:args.documentId};return null;
          case "editor_window_save":{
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
    Object.defineProperty(window,"__editorFixture",{value:{calls:()=>calls,allowClose:(v:boolean)=>{confirm=v;},conflict:(v:boolean)=>{conflict=v;},nativeClose:()=>{snapshot={...snapshot,closeRequested:snapshot.closeRequested+1};}}});
  });
  await page.setViewportSize({width:1200,height:800});
  await page.goto("/");
  const tabs=page.getByRole("tab");
  const pane=page.locator(".editor-window-pane:visible");
  const editor=pane.locator(".monaco-editor");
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
  await tabs.last().click();
  await page.evaluate(()=>(window as any).__editorFixture.conflict(true));
  await page.getByRole("button",{name:"保存",exact:true}).click();
  await expect(pane).toContainText("Fixture remote file changed");
  await expect(tabs.last().locator(".editor-window-dirty")).toBeVisible();
  await expect(editor.locator(".view-lines")).toContainText("beta edited");
  await page.getByRole("button",{name:"另存副本",exact:true}).click();
  await page.getByRole("textbox",{name:"远程路径"}).fill("/app/copy.txt");
  await page.getByRole("button",{name:"保存新文件",exact:true}).click();
  await expect.poll(async()=>(await fixture()).find((c:any)=>c.command==="editor_window_save_copy")?.args).toEqual({documentId:"two",path:"/app/copy.txt",text:"beta edited"});
  await expect(tabs.last().locator(".editor-window-dirty")).toBeVisible();
  await page.evaluate(()=>(window as any).__editorFixture.nativeClose());
  await expect.poll(async()=>(await fixture()).filter((c:any)=>c.command.startsWith("plugin:dialog|")).length).toBeGreaterThan(0);
  await expect(tabs).toHaveCount(2);
  expect((await fixture()).filter((c:any)=>c.command==="editor_window_close")).toHaveLength(0);
  await page.evaluate(() => {
    (window as any).__editorFixture.allowClose(true);
    (window as any).__editorFixture.nativeClose();
  });
  await expect(tabs).toHaveCount(0);
  expect((await fixture()).filter((c:any)=>c.command==="editor_window_read")).toHaveLength(2);
});
