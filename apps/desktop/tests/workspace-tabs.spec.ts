import { expect, test } from "@playwright/test";
import { reconcileTabIds, moveTabBefore, moveOwnedTab, tabDropTarget, type WindowRegistry } from "../src/workspaceTabs";

test("tab insertion uses stable session identities, stale anchors and current live inventory", () => {
  expect(reconcileTabIds(["b","b","closed","a"], ["a","b","c"])).toEqual(["b","a","c"]);
  expect(moveTabBefore(["a","b","c"], "c", "a")).toEqual(["c","a","b"]);
  expect(moveTabBefore(["a","b","c"], "a", null)).toEqual(["b","c","a"]);
  expect(moveTabBefore(["a","b","c"], "a", "missing")).toEqual(["a","b","c"]);
  const strip = {left:0,right:300,top:20,bottom:58};
  const tabs = [{id:"a",left:0,right:100},{id:"b",left:100,right:200},{id:"c",left:200,right:300}];
  expect(tabDropTarget(strip,tabs,"b",25,40)).toEqual({outside:false,before:"a",markerX:1});
  expect(tabDropTarget(strip,tabs,"a",290,40)).toEqual({outside:false,before:null,markerX:299});
  expect(tabDropTarget(strip,tabs,"a",290,90).outside).toBe(false);
  expect(tabDropTarget(strip,tabs,"a",290,100).outside).toBe(true);
  // The strip hysteresis must never swallow a release over an adjacent window.
  expect(tabDropTarget(strip,tabs,"a",-5,40,{width:300,height:500}).outside).toBe(true);
  expect(tabDropTarget(strip,tabs,"a",305,40,{width:300,height:500}).outside).toBe(true);
  expect(tabDropTarget(strip,tabs,"a",290,90,{width:300,height:500}).outside).toBe(false);
});

test("future window ownership model moves a tab once and only drops empty secondary groups", () => {
  const original: WindowRegistry = {mainId:"main",windows:[{id:"main",tabs:["a","b"],active:"a"}]};
  const detached = moveOwnedTab(original,{sessionId:"b",sourceId:"main",targetId:"two",before:null,createTarget:true});
  expect(detached.windows).toEqual([{id:"main",tabs:["a"],active:"a"},{id:"two",tabs:["b"],active:"b"}]);
  expect(original.windows[0].tabs).toEqual(["a","b"]);
  expect(moveOwnedTab(detached,{sessionId:"b",sourceId:"main",targetId:"three",before:null,createTarget:true})).toBe(detached);
  const second: WindowRegistry = {...detached,windows:[detached.windows[0],{id:"two",tabs:["b","c"],active:"b"}]};
  const moved = moveOwnedTab(second,{sessionId:"b",sourceId:"two",targetId:"main",before:"a"});
  expect(moved.windows).toEqual([{id:"main",tabs:["b","a"],active:"b"},{id:"two",tabs:["c"],active:"c"}]);
  const docked = moveOwnedTab(moved,{sessionId:"c",sourceId:"two",targetId:"main",before:null});
  expect(docked.windows).toEqual([{id:"main",tabs:["b","a","c"],active:"c"}]);
  const last: WindowRegistry = {mainId:"main",windows:[{id:"main",tabs:["a"],active:"a"}]};
  expect(moveOwnedTab(last,{sessionId:"a",sourceId:"main",targetId:"two",before:null,createTarget:true}).windows)
    .toEqual([{id:"main",tabs:[],active:null},{id:"two",tabs:["a"],active:"a"}]);
  expect(moveOwnedTab(docked,{sessionId:"a",sourceId:"main",targetId:"unknown",before:null})).toBe(docked);
  expect(moveOwnedTab(docked,{sessionId:"a",sourceId:"main",targetId:"main",before:"missing"})).toBe(docked);
});
