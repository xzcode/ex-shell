import { test, expect } from "@playwright/test";
import { themePalettes } from "../src/themePalettes";

test.use({ locale: "zh-CN" });

function luminance(hex: string) {
  const channels = hex.trim().replace(/^#/, "").match(/.{2}/g)!.slice(0, 3)
    .map((part) => parseInt(part, 16) / 255)
    .map((channel) => channel <= 0.04045 ? channel / 12.92 : ((channel + 0.055) / 1.055) ** 2.4);
  return 0.2126 * channels[0] + 0.7152 * channels[1] + 0.0722 * channels[2];
}
function contrast(a: string, b: string) {
  const values = [luminance(a), luminance(b)].sort((x, y) => y - x);
  return (values[0] + 0.05) / (values[1] + 0.05);
}

test("seven workspace themes have matching previews, differentiated regions, readable colors and persistent selection", async ({ page }, info) => {
  await page.setViewportSize({ width: 1440, height: 920 });
  await page.goto("/");
  const names = ["black", "gray", "graphite", "aurora", "soft-white", "mist", "light"] as const;
  const regions = [
    [".titlebar", "--surface-title"],
    [".session-bar", "--surface-tabs"],
    [".terminal-area", "--terminal"],
    [".bottom-panel", "--surface-files"],
    [".panel-tabs", "--surface-tools"],
    [".monitor-panel", "--surface-monitor"],
    [".statusbar", "--surface-status"],
  ] as const;
  for (const id of names) {
    await page.getByRole("button", { name: "设置 ⌘,", exact: true }).click();
    const settings = page.getByRole("dialog", { name: "设置", exact: true });
    await expect(settings.locator(".theme-card")).toHaveCount(7);
    const card = settings.locator(".theme-card." + id);
    const miniature = card.locator(".theme-mini");
    const swatches = await miniature.evaluate((el) => {
      const tokens = getComputedStyle(el);
      return ["--surface-title", "--surface-sidebar", "--terminal", "--surface-monitor", "--surface-files"]
        .map((key) => tokens.getPropertyValue(key).trim());
    });
    await card.click();
    await expect(card).toHaveAttribute("aria-pressed", "true");
    await settings.getByRole("button", { name: "保存设置", exact: true }).click();
    await expect(page.locator("html")).toHaveAttribute("data-theme", id);
    const result = await page.evaluate((regions) => {
      const tokens = getComputedStyle(document.documentElement);
      const surface = (key: string) => tokens.getPropertyValue(key).trim();
      const toRGB = (hex: string) => {
        const number = parseInt(hex.slice(1), 16);
        return "rgb(" + [number >> 16, (number >> 8) & 255, number & 255].join(", ") + ")";
      };
      return {
        previews: ["--surface-title", "--surface-sidebar", "--terminal", "--surface-monitor", "--surface-files"].map(surface),
        regions: regions.map(([selector, token]) => ({
          selector, expected: toRGB(surface(token)),
          actual: getComputedStyle(document.querySelector(selector)!).backgroundColor,
        })),
        surfaces: ["--surface-title", "--surface-sidebar", "--surface-tabs", "--terminal",
          "--surface-tools", "--surface-tree", "--surface-files", "--surface-table-head",
          "--surface-monitor", "--surface-card", "--surface-status", "--bg", "--panel", "--panel-alt"].map(surface),
        text: surface("--text"), muted: surface("--muted"), secondary: surface("--secondary"),
        primary: surface("--accent-strong"), primaryFg: surface("--primary-fg"),
        terminal: surface("--terminal"), scheme: tokens.colorScheme,
        monitorFills: (["normal", "warn", "danger"] as const).map((state) => {
          const bar = document.createElement("div");
          bar.className = "monitor-bar";
          const fill = document.createElement("span");
          fill.className = "monitor-bar-fill " + state;
          bar.append(fill);
          document.body.append(bar);
          try {
            return {
              track: getComputedStyle(bar).backgroundColor,
              fill: getComputedStyle(fill).backgroundColor,
              expected: toRGB(surface("--monitor-fill-" + state)),
              hex: surface("--monitor-fill-" + state),
              original: surface("--" + ({normal:"green", warn:"amber", danger:"red"} as const)[state]),
            };
          } finally { bar.remove(); }
        }),
        monitorTrack: surface("--border"),
      };
    }, regions);
    expect(result.previews).toEqual(swatches);
    expect(new Set(result.previews).size, id + " major region colors").toBe(5);
    for (const region of result.regions) expect(region.actual, id + " " + region.selector).toBe(region.expected);
    expect(result.terminal).toBe(themePalettes[id].terminal.background);
    expect(result.terminal).toBe(themePalettes[id].editor.background);
    expect(result.scheme).toBe(["soft-white", "mist", "light"].includes(id) ? "light" : "dark");
    for (const surface of result.surfaces) {
      expect(contrast(result.text, surface), id + " primary text on " + surface).toBeGreaterThanOrEqual(4.5);
      expect(contrast(result.secondary, surface), id + " secondary text on " + surface).toBeGreaterThanOrEqual(4.5);
      expect(contrast(result.muted, surface), id + " muted text on " + surface).toBeGreaterThanOrEqual(4.5);
    }
    expect(contrast(result.primary, result.primaryFg), id + " primary button").toBeGreaterThanOrEqual(4.5);
    const previousFills = {"graphite":["#8dd7b4","#e4c492","#f1a8af"],"black":["#97dcb4","#e4c28a","#f1a9a9"],"gray":["#a9e2ba","#f1d4a0","#f8b7b7"],"aurora":["#94d8ba","#e7cc9d","#efaba5"],"soft-white":["#27664a","#795617","#9f3a43"],"mist":["#286d56","#7a5b21","#a4414e"],"light":["#256e55","#78561e","#a53b4e"]};
    const expectedFills = {"graphite":["#85caa9","#d6b889","#e7a1a8"],"black":["#8ecfa9","#d6b682","#e39f9f"],"gray":["#9fd4af","#e3c796","#f3b3b3"],"aurora":["#8bcbaf","#d9c094","#eaa8a2"],"soft-white":["#256046","#725116","#95373f"],"mist":["#266651","#73561f","#9a3d49"],"light":["#236750","#71511c","#9b3749"]};
    expect(result.monitorFills.map(item => item.hex)).toEqual(expectedFills[id]);
    for (const [index, item] of result.monitorFills.entries()) {
      expect(item.fill).toBe(item.expected);
      const rgb = result.monitorTrack.slice(1).match(/.{2}/g)!.map(h => parseInt(h, 16));
      expect(item.track).toBe("rgb(" + rgb.join(", ") + ")");
      expect(luminance(item.hex)).toBeLessThan(luminance(previousFills[id][index]));
      expect(contrast(item.hex, result.monitorTrack)).toBeGreaterThanOrEqual(3);
    }
    if (id === "gray" || id === "soft-white") {
      await page.screenshot({ path: info.outputPath("workbench-" + id + ".png") });
      await page.reload();
      await expect(page.locator("html")).toHaveAttribute("data-theme", id);
    }
  }
});
