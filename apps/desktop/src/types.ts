export type CredentialStore = "builtin" | "auto" | "local" | "session";
export type Host = {
  id: string;
  name: string;
  address: string;
  port: number;
  username: string;
  group: string;
  authMethod: "password" | "key" | "agent" | "interactive";
  /** Accept old configuration on input; normalize before use. */
  credentialStore?: CredentialStore | "system";
  privateKeyPath: string | null;
  proxy: { kind: "socks5" | "http"; host: string; port: number } | null;
  jumpHostId: string | null;
  startupDirectory: string | null;
  keepAliveSeconds: number;
  connectTimeoutSeconds: number;
  favorite: boolean;
  color: string;
  notes: string;
};
export function credentialStoreForHost(host?: Host | null): CredentialStore {
  const mode = host?.credentialStore;
  return !mode || mode === "system" ? "builtin" : mode;
}
export function normalizeHost(host: Host): Host {
  return { ...host, credentialStore: credentialStoreForHost(host) };
}
export type SecretInput = {
  password?: string | null;
  passphrase?: string | null;
};
export type HostKeyInfo = {
  algorithm: string;
  fingerprint: string;
  trusted: boolean;
  changed: boolean;
  previousFingerprint?: string;
};
export type AuthRequest = {
  type: "auth";
  sessionId: string;
  requestId: string;
  name: string;
  instructions: string;
  prompts: { prompt: string; echo: boolean }[];
};
export type TerminalEvent =
  | AuthRequest
  | { type: "data"; sessionId: string; data: string; sequence: number }
  | { type: "state"; sessionId: string; state: string; message?: string }
  | { type: "exit"; sessionId: string; code?: number };
export type Session = {
  id: string;
  hostId: string | null;
  /** Configured SSH endpoint, retained with this transport. */
  address?: string;
  name: string;
  local: boolean;
  status: string;
  error?: string;
  terminalFailure?: string;
  connectedAt: number;
};
export type FileEntry = {
  name: string;
  path: string;
  isDir: boolean;
  isSymlink: boolean;
  size: number;
  modified: number | null;
  permissions: number | null;
  uid?: number | null;
  gid?: number | null;
};
export type RemoteFile = {
  path: string;
  text: string;
  version: string;
  size: number;
};
export type Transfer = {
  id: string;
  sessionId: string;
  elevated?: boolean;
  direction: "upload" | "download";
  localPath: string;
  remotePath: string;
  status: string;
  transferred: number;
  total: number;
  speed: number;
  error?: string;
};
export type ProcessInfo = {
  pid: number;
  user: string;
  cpu: number | null;
  memory: number | null;
  rssBytes?: number;
  command: string;
};
export type DiskMount = {
  path: string;
  source: string;
  fsType: string;
  category: "local" | "network" | "virtual" | "other";
  deviceId?: string | null;
  duplicate: boolean;
  total: number;
  used: number;
  available: number;
};
export type DiskIo = {
  name: string;
  deviceId: string;
  layer: "device" | "logical";
  readBytesPerSec: number | null;
  writeBytesPerSec: number | null;
  readIops: number | null;
  writeIops: number | null;
  utilization: number | null;
  awaitMs: number | null;
  readAwaitMs: number | null;
  writeAwaitMs: number | null;
  queueDepth: number | null;
};
export type MonitorSnapshot = {
  hostname: string;
  os: string;
  kernel?: string;
  cpuCores?: number;
  uptime: number;
  load: [number, number, number];
  cpuPercent: number | null;
  memoryTotal: number;
  memoryUsed: number;
  swapTotal?: number;
  swapUsed?: number;
  diskTotal: number;
  diskUsed: number;
  networkRx: number;
  networkTx: number;
  networkInterfaces?: { name: string; rx: number; tx: number }[];
  diskMounts?: DiskMount[];
  storagePartial?: boolean;
  diskIo?: DiskIo[];
  processCount?: number;
  processTruncated?: boolean;
  processes: ProcessInfo[];
};
export type DockerContainer = {
  id: string;
  name: string;
  image: string;
  state: string;
  status: string;
  ports: string;
};
export type Tunnel = {
  id: string;
  sessionId: string;
  kind: "local" | "remote" | "dynamic";
  bindHost: string;
  bindPort: number;
  targetHost?: string;
  targetPort?: number;
};
export type AppSettings = {
  theme: "graphite" | "mist" | "aurora" | "black" | "gray" | "soft-white" | "light" | "dark";
  fontSize: number;
  fontFamily: string;
  scrollback: number;
  monitorInterval: number;
  transferConcurrency: number;
  confirmMultilinePaste: boolean;
  autoReconnect: boolean;
};
export type Workspace = {
  hostIds: string[];
  activeHostId: string | null;
  sidebarWidth: number;
  filesHeight: number;
  monitorWidth: number;
  fileTreeWidth: number;
  fileColumnWidths: number[];
  transferColumnWidths: number[];
  monitorVisible: boolean;
  filesVisible: boolean;
  split: "none" | "horizontal" | "vertical";
};
export type Snippet = {
  id: string;
  name: string;
  command: string;
  group: string;
};
export type Notify = (
  message: string,
  kind?: "success" | "error" | "info",
) => void;
export const defaultSettings: AppSettings = {
  theme: "graphite",
  fontSize: 13,
  fontFamily: "Menlo, Monaco, Consolas, monospace",
  scrollback: 10000,
  monitorInterval: 3,
  transferConcurrency: 2,
  confirmMultilinePaste: true,
  autoReconnect: false,
};
export const transferColumnMinimums = [150, 100, 72, 80, 88] as const;
export const defaultWorkspace: Workspace = {
  hostIds: [],
  activeHostId: null,
  sidebarWidth: 236,
  filesHeight: 326,
  monitorWidth: 320,
  fileTreeWidth: 210,
  fileColumnWidths: [280, 100, 92, 160, 132, 116],
  transferColumnWidths: [340, 220, 96, 104, 100],
  monitorVisible: true,
  filesVisible: true,
  split: "none",
};
export const newHost = (): Host => ({
  id: crypto.randomUUID(),
  name: "",
  address: "",
  port: 22,
  username: "root",
  group: "默认分组",
  authMethod: "password",
  credentialStore: "builtin",
  privateKeyPath: null,
  proxy: null,
  jumpHostId: null,
  startupDirectory: null,
  keepAliveSeconds: 30,
  connectTimeoutSeconds: 15,
  favorite: false,
  color: "#69a9f8",
  notes: "",
});
