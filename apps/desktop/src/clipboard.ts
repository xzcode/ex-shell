import { api, native } from "./api";

/** Only explicit user copy/paste actions call these helpers. No polling or remote OSC 52. */
const mac = /Mac/i.test(navigator.platform) || /Macintosh/.test(navigator.userAgent);
export async function readClipboardText(): Promise<string> {
  return native && mac ? api<string>("native_clipboard_read_text") : navigator.clipboard.readText();
}
export async function writeClipboardText(text: string): Promise<void> {
  if (native && mac) await api("native_clipboard_write_text",{text});
  else await navigator.clipboard.writeText(text);
}
