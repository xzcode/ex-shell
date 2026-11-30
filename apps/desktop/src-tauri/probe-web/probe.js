(() => {
  if (window.__shellExProbeReport) return;
  const boot = Date.now().toString(36) + "-" + Math.random().toString(36);
  const draft = document.getElementById("draft");
  const status = document.getElementById("status");
  const state = {ready:!!draft && !!status,boot,moves:0,subscribed:false,lastChannel:-1,lastPing:0,error:null,bridge:typeof window.__TAURI__?.core?.invoke};
  window.__shellExProbeReport = () => ({...state,draft:draft?.value,url:location.href});
  const fail = error => {
    state.error = String(error?.message ?? error);
    if (status) status.textContent = state.error;
  };
  if (!state.ready) { fail("Probe DOM missing"); return; }
  draft.value = "fixture-draft:" + boot;
  const core = window.__TAURI__?.core;
  if (!core || typeof core.invoke !== "function" || typeof core.Channel !== "function") {
    fail("Tauri global core invoke or Channel is unavailable"); return;
  }
  const channel = new core.Channel();
  channel.onmessage = sequence => {
    if (sequence !== state.lastChannel + 1) { fail("Channel delivery out of order"); return; }
    state.lastChannel = sequence;
  };
  window.__shellExProbePing = async sequence => {
    try {
      if (sequence !== state.moves + 1) throw new Error("Unexpected migration sequence");
      state.moves++;
      const result = await core.invoke("probe_ping",{sequence});
      if (result !== sequence) throw new Error("Unexpected IPC reply");
      state.lastPing = result;
      status.textContent = "Verified native move " + sequence;
    } catch (error) { fail(error); }
  };
  core.invoke("probe_subscribe",{onEvent:channel}).then(() => {
    state.subscribed = true;
    // Keep the original Channel alive across native parent changes.
    window.__shellExProbeChannel = channel;
  }).catch(fail);
})();
