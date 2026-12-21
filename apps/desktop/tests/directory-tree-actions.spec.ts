import { expect, test } from "@playwright/test";
import type { FileEntry } from "../src/types";

test.use({ locale: "zh-CN" });

test("directory tree commands use the right-click target, preserve navigation, and refresh mutated nodes", async ({page}) => {
  await page.addInitScript(() => {
    const make = (path:string,isDir=true):FileEntry => ({
      path,name:path.split("/").pop()!,isDir,isSymlink:false,size:0,modified:0,
      permissions:isDir?0o40755:0o100644,uid:1000,gid:1000,
    });
    const items:FileEntry[] = [make("/app"),make("/other"),make("/app/work"),make("/app/sibling"),make("/app/work/keep.txt",false),make("/app/sibling/existing.txt",false)];
    const parent = (p:string) => p.slice(0,p.lastIndexOf("/")) || "/";
    const calls:Array<{cmd:string;args:any}>=[];
    let callback=0;
    let confirmation=true;
    const host={id:"bc6f7e3e-e59b-4c7f-b485-1f3782ed3240",name:"Directory fixture",address:"192.0.2.20",port:22,username:"test",group:"Fixture",authMethod:"password",credentialStore:"builtin",privateKeyPath:null,proxy:null,jumpHostId:null,startupDirectory:null,keepAliveSeconds:30,connectTimeoutSeconds:15,favorite:false,color:"#69a9f8",notes:""};
    Object.defineProperty(window,"isTauri",{value:true});
    Object.defineProperty(window,"__TAURI_INTERNALS__",{value:{
      metadata:{currentWindow:{label:"main"},currentWebview:{label:"main",windowLabel:"main"}},
      transformCallback:()=>++callback,unregisterCallback:()=>{},
      invoke:async(cmd:string,args:any={})=>{
        calls.push({cmd,args});
        switch(cmd){
          case "hosts_list": return [host];
          case "settings_get": case "workspace_get": return {};
          case "workspace_save": return args.workspace;
          case "monitor_window_is_open": return false;
          case "ssh_probe": return {trusted:true,changed:false,algorithm:"ssh-ed25519",fingerprint:"SHA256:fixture"};
          case "host_secret_status": return true;
          case "ssh_connect": return {sessionId:"tree-session",credentialSaveFailed:false};
          case "sftp_realpath": return args.path==="."?"/app/work":args.path;
          case "sftp_list": return items.filter(i=>parent(i.path)===args.path).map(i=>({...i}));
          case "sftp_mkdir": items.push(make(args.path)); return null;
          case "sftp_rename":
            for(const i of items)if(i.path===args.from||i.path.startsWith(args.from+"/")){
              i.path=args.to+i.path.slice(args.from.length);i.name=i.path.split("/").pop()!;
            }return null;
          case "sftp_chmod": {const i=items.find(i=>i.path===args.path);if(i)i.permissions=0o40000|args.mode;return null;}
          case "sftp_remove": case "sftp_remove_tree":
            for(let n=items.length-1;n>=0;n--)if(items[n].path===args.path||(cmd==="sftp_remove_tree"&&items[n].path.startsWith(args.path+"/")))items.splice(n,1);
            return null;
          case "plugin:dialog|ask": return confirmation;
          case "plugin:dialog|message": return confirmation?"确认":"取消";
          case "plugin:dialog|open": return args.options?.directory?"/tmp/local": ["/tmp/existing.txt"];
          case "transfer_plan_directory": return {id:"plan",totalFiles:1,totalBytes:1,existingFiles:0,skippedLinks:[],localRoot:args.localRoot,remoteRoot:args.remoteRoot};
          case "transfer_start": return null;
          case "monitor_snapshot": return {hostname:"Fixture",os:"Linux",kernel:"6.1",cpuCores:4,uptime:120,load:[0.1,0.2,0.3],cpuPercent:12,memoryTotal:8192,memoryUsed:2048,swapTotal:0,swapUsed:0,diskTotal:16384,diskUsed:8192,networkRx:100,networkTx:200,networkInterfaces:[],diskMounts:[],processes:[]};
          case "plugin:event|listen": return ++callback;
          case "transfers_list": case "tunnels_list": case "snippets_list": return [];
          default: return null;
        }
      },
    }});
    Object.defineProperty(window,"__treeFixture",{value:{calls:()=>calls,allow:(v:boolean)=>{confirmation=v;}}});
  });
  await page.setViewportSize({width:1440,height:920});
  await page.goto("/");
  await page.getByRole("button",{name:"连接管理",exact:true}).click();
  await page.locator(".host-item").filter({hasText:"Directory fixture"}).first().locator(".manager-host-name").dblclick();
  const panel=page.locator(".file-panel");
  const tree=page.locator(".directory-tree");
  const node=(p:string)=>tree.locator('[role="treeitem"][title="'+p+'"]');
  const root=tree.getByRole("treeitem").first();
  const menu=page.getByRole("menu",{name:"目录管理菜单"});
  const open=async(p:string)=>{await node(p).click({button:"right"});await expect(menu).toBeVisible();await expect(menu.locator(".tree-context-path")).toHaveText(p);};
  const act=(name:string)=>menu.getByRole("menuitem",{name,exact:true}).click();
  const calls=()=>page.evaluate(()=>(window as any).__treeFixture.calls());
  const expectCall=async(cmd:string,args:Record<string,unknown>)=>expect.poll(async()=>(await calls()).filter((c:any)=>c.cmd===cmd).map((c:any)=>c.args)).toContainEqual(args);
  const submit=async(title:string,label:string,value:string)=>{
    const dialog=page.getByRole("dialog",{name:title,exact:true});
    await dialog.getByRole("textbox",{name:label,exact:true}).fill(value);
    await dialog.getByRole("button",{name:"确认",exact:true}).click();
    await expect(dialog).toHaveCount(0);
  };
  await expect(panel).toHaveAttribute("data-loaded-path","/app/work");
  await expect(node("/app/sibling")).toBeVisible();
  await page.getByRole("checkbox",{name:"选择 keep.txt",exact:true}).check();
  await open("/app/sibling");
  await act("新建文件夹");
  await submit("新建目录","名称","child");
  await expectCall("sftp_mkdir",{sessionId:"tree-session",path:"/app/sibling/child"});
  await expect(panel).toHaveAttribute("data-loaded-path","/app/work");
  await expect(page.getByRole("checkbox",{name:"选择 keep.txt",exact:true})).toBeChecked();
  await open("/app/sibling");
  await act("刷新");
  await expect(node("/app/sibling/child")).toBeVisible();
  await open("/app/sibling/child");
  await act("重命名");
  await submit("重命名","名称","renamed");
  await expectCall("sftp_rename",{sessionId:"tree-session",from:"/app/sibling/child",to:"/app/sibling/renamed"});
  await expect(node("/app/sibling/renamed")).toBeVisible();
  await expect(node("/app/sibling/child")).toHaveCount(0);
  await open("/app/sibling/renamed");
  await act("文件权限…");
  await submit("修改权限","八进制权限","700");
  await expectCall("sftp_chmod",{sessionId:"tree-session",path:"/app/sibling/renamed",mode:448});
  await open("/app/sibling");
  await act("上传文件夹");
  await expectCall("transfer_plan_directory",{sessionId:"tree-session",direction:"upload",localRoot:"/tmp/local",remoteRoot:"/app/sibling/local"});
  await page.getByRole("dialog",{name:"目录传输预览",exact:true}).getByRole("button",{name:"取消",exact:true}).click();
  await open("/app/sibling");
  await act("下载");
  await expectCall("transfer_plan_directory",{sessionId:"tree-session",direction:"download",localRoot:"/tmp/local/sibling",remoteRoot:"/app/sibling"});
  await page.getByRole("dialog",{name:"目录传输预览",exact:true}).getByRole("button",{name:"取消",exact:true}).click();
  await root.click({button:"right"});
  await expect(menu.locator(".tree-context-path")).toHaveText("/");
  for(const label of ["重命名","删除","递归删除目录…","文件权限…","下载","打包传输 (.tar.gz)"])await expect(menu.getByRole("menuitem",{name:label,exact:true})).toBeDisabled();
  await page.keyboard.press("Escape");
  await node("/app/sibling/renamed").click();
  await expect(panel).toHaveAttribute("data-loaded-path","/app/sibling/renamed");
  await open("/app/sibling/renamed");
  await act("删除");
  await expectCall("sftp_remove",{sessionId:"tree-session",path:"/app/sibling/renamed",isDir:true});
  await expect(panel).toHaveAttribute("data-loaded-path","/app/sibling");
  await expect(node("/app/sibling/renamed")).toHaveCount(0);
  await open("/app/sibling");
  // The dialog plugin can implement ask via the message IPC command. Observe
  // the new confirmation rather than assuming a particular command or count.
  const confirmations=async()=>(await calls()).filter((c:any)=>c.cmd==="plugin:dialog|ask"||c.cmd==="plugin:dialog|message");
  const beforeCancel=(await confirmations()).length;
  await page.evaluate(()=>(window as any).__treeFixture.allow(false));
  await act("递归删除目录…");
  await expect.poll(async()=>(await confirmations()).length).toBe(beforeCancel+1);
  expect(JSON.stringify((await confirmations()).at(-1)?.args)).toContain("/app/sibling");
  expect((await calls()).filter((c:any)=>c.cmd==="sftp_remove_tree")).toHaveLength(0);
  await expect(node("/app/sibling")).toBeVisible();
  await expect(panel).toHaveAttribute("data-loaded-path","/app/sibling");
  await page.evaluate(()=>(window as any).__treeFixture.allow(true));
  await open("/app/sibling");
  await act("递归删除目录…");
  await expectCall("sftp_remove_tree",{sessionId:"tree-session",path:"/app/sibling"});
  expect((await confirmations()).length).toBe(beforeCancel+2);
  expect(JSON.stringify((await confirmations()).at(-1)?.args)).toContain("/app/sibling");
  await expect(panel).toHaveAttribute("data-loaded-path","/app");
  await expect(node("/app/sibling")).toHaveCount(0);
});
