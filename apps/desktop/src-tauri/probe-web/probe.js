(() => {
  if (window.__shellExMigrationProbeStarted) return;
  window.__shellExMigrationProbeStarted = true;
  const boot = Date.now().toString(36) + "-" + Math.random().toString(36);
  const draft = document.getElementById("draft");
  const status = document.getElementById("status");
  if (!draft || !status) {
    console.error("Probe DOM missing");
    return;
  }
  draft.value = "fixture-draft:" + boot;
  let sequence = 0;
  async function tick() {
    try {
      await window.__TAURI_INTERNALS__.invoke("probe_tick", {
        boot, sequence: ++sequence, draft: draft.value,
      });
      status.textContent = "Retained renderer: " + sequence;
      setTimeout(tick, 200);
    } catch (error) {
      status.textContent = "Migration failed: " + String(error);
      console.error(error);
    }
  }
  void tick();
})();
