// This local fixture deliberately keeps all state in this renderer, not in storage.
const boot = Date.now().toString(36) + "-" + Math.random().toString(36);
const draft = document.getElementById("draft");
const status = document.getElementById("status");
draft.value = "fixture-draft:" + boot;
let sequence = 0;
async function tick() {
  try {
    const next = ++sequence;
    await window.__TAURI_INTERNALS__.invoke("probe_tick", {
      boot, sequence: next, draft: draft.value,
    });
    status.textContent = "Retained renderer: " + next;
    setTimeout(tick, 200);
  } catch (error) {
    status.textContent = "Migration failed: " + String(error);
  }
}
void tick();
