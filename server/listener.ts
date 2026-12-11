import { spawn, type ChildProcess } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import type { ListenerState } from "../shared/contracts";
import type { ResolvedPaths } from "./paths";

function isPidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

export function detectExternalListenerPid(lockPath: string): number | null {
  if (!existsSync(lockPath)) return null;
  try {
    const raw = readFileSync(lockPath, "utf8").trim();
    const match = raw.match(/\d+/);
    if (!match) return null;
    const pid = Number(match[0]);
    return isPidAlive(pid) ? pid : null;
  } catch {
    return null;
  }
}

export class ListenerManager {
  private child: ChildProcess | null = null;
  private restartTimer: ReturnType<typeof setTimeout> | null = null;
  private stopped = false;
  private state: ListenerState = "stopped";
  private detail = "未启动";
  private consecutiveFailures = 0;
  private onStateChange: () => void;

  constructor(onStateChange: () => void) {
    this.onStateChange = onStateChange;
  }

  getState(): { state: ListenerState; detail: string } {
    return { state: this.state, detail: this.detail };
  }

  private setState(state: ListenerState, detail: string): void {
    if (this.state === state && this.detail === detail) return;
    this.state = state;
    this.detail = detail;
    this.onStateChange();
  }

  refreshExternalStatus(paths: ResolvedPaths, authenticated: boolean): void {
    if (this.child && !this.child.killed && this.child.exitCode === null) {
      this.setState("running", `插件托管运行中 (PID ${this.child.pid ?? "?"})`);
      return;
    }
    if (!existsSync(paths.pythonBin)) {
      this.setState("missing_larkx", `未找到 LarkAgentX: ${paths.pythonBin}`);
      return;
    }
    if (!authenticated) {
      this.setState("unauthenticated", "尚未扫码登录飞书（请先运行 lark auth qr）");
      return;
    }
    const extPid = detectExternalListenerPid(paths.listenerLockPath);
    if (extPid) {
      this.setState("external", `外部 lark listen 运行中 (PID ${extPid})，共享只读库`);
      return;
    }
    if (this.state !== "error") {
      this.setState("stopped", "监听进程未运行");
    }
  }

  start(paths: ResolvedPaths, region: string, authenticated: boolean): void {
    this.stopped = false;
    if (this.restartTimer) {
      clearTimeout(this.restartTimer);
      this.restartTimer = null;
    }

    if (this.child && !this.child.killed && this.child.exitCode === null) {
      this.setState("running", `插件托管运行中 (PID ${this.child.pid ?? "?"})`);
      return;
    }

    if (!existsSync(paths.pythonBin)) {
      this.setState("missing_larkx", `未找到 LarkAgentX: ${paths.pythonBin}`);
      return;
    }

    if (!authenticated) {
      this.setState("unauthenticated", "尚未扫码登录飞书（请先在开发机运行 lark auth qr）");
      return;
    }

    const extPid = detectExternalListenerPid(paths.listenerLockPath);
    if (extPid) {
      this.setState("external", `检测到外部监听进程 (PID ${extPid})，已自动共存`);
      return;
    }

    const proc = spawn(paths.pythonBin, ["-m", "larkx.cli", "listen"], {
      cwd: paths.larkxDir,
      env: {
        ...process.env,
        LARKX_HOME: paths.larkxHome,
        LARKX_REGION: region,
        LARKX_AGENT_BACKEND: "none",
        LARKX_MARK_READ: "false",
        PYTHONUNBUFFERED: "1",
      },
      stdio: ["ignore", "pipe", "pipe"],
    });

    this.child = proc;
    const startedAt = Date.now();
    let tailLog = "";

    const appendLog = (chunk: Buffer) => {
      const text = chunk.toString("utf8");
      tailLog = (tailLog + text).slice(-600);
      if (text.includes("已在其他进程中运行") || text.includes("listener.lock")) {
        this.setState("external", "检测到外部监听锁，自动切换为共享只读模式");
      }
    };

    proc.stdout.on("data", appendLog);
    proc.stderr.on("data", appendLog);

    this.setState("running", `插件托管运行中 (PID ${proc.pid ?? "?"})`);

    proc.on("error", (err) => {
      if (this.child === proc) this.child = null;
      this.setState("error", `启动 lark listen 失败: ${err.message}`);
    });

    proc.on("close", (code) => {
      if (this.child === proc) this.child = null;
      if (this.stopped) {
        this.setState("stopped", "已停止");
        return;
      }

      const extNow = detectExternalListenerPid(paths.listenerLockPath);
      if (extNow || tailLog.includes("已在其他进程中运行")) {
        this.setState("external", `外部监听进程运行中${extNow ? ` (PID ${extNow})` : ""}`);
        return;
      }

      const livedMs = Date.now() - startedAt;
      if (livedMs > 30_000) {
        this.consecutiveFailures = 0;
      } else {
        this.consecutiveFailures += 1;
      }

      const delayMs = Math.min(60_000, 3_000 * Math.pow(2, Math.min(this.consecutiveFailures, 4)));
      const lastLine =
        tailLog
          .split(/\r?\n/)
          .map((l) => l.trim())
          .filter(Boolean)
          .slice(-1)[0] ?? `exit ${code ?? "?"}`;

      this.setState(
        "error",
        `监听进程退出 (${lastLine})，${Math.round(delayMs / 1000)}s 后重试`,
      );

      this.restartTimer = setTimeout(() => {
        this.restartTimer = null;
        if (!this.stopped) {
          this.start(paths, region, existsSync(paths.credentialsPath));
        }
      }, delayMs);
    });
  }

  async stop(): Promise<void> {
    this.stopped = true;
    if (this.restartTimer) {
      clearTimeout(this.restartTimer);
      this.restartTimer = null;
    }
    const proc = this.child;
    this.child = null;
    if (!proc || proc.exitCode !== null) {
      this.setState("stopped", "已停止");
      return;
    }

    await new Promise<void>((resolve) => {
      let settled = false;
      const done = () => {
        if (settled) return;
        settled = true;
        clearTimeout(killTimer);
        resolve();
      };
      const killTimer = setTimeout(() => {
        try {
          proc.kill("SIGKILL");
        } catch {
          // ignore
        }
        done();
      }, 3_000);
      proc.once("close", done);
      try {
        proc.kill("SIGTERM");
      } catch {
        done();
      }
    });
    this.setState("stopped", "已停止");
  }
}
