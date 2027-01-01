import { spawn } from "node:child_process";

export type PickDirResult =
  | { status: "selected"; path: string }
  | { status: "cancelled" }
  | { status: "unavailable"; reason: string }
  | { status: "busy" };

let picking = false;

const PICK_TIMEOUT_MS = 120_000;

const WIN_PICK_SCRIPT = [
  "[Console]::OutputEncoding = [System.Text.Encoding]::UTF8",
  "Add-Type -AssemblyName System.Windows.Forms | Out-Null",
  "$owner = New-Object System.Windows.Forms.Form",
  "$owner.TopMost = $true",
  "$owner.ShowInTaskbar = $false",
  "$owner.WindowState = 'Minimized'",
  "$owner.StartPosition = 'Manual'",
  "$owner.Size = New-Object System.Drawing.Size(0, 0)",
  "$owner.Opacity = 0",
  "$dialog = New-Object System.Windows.Forms.FolderBrowserDialog",
  "$dialog.Description = if ($env:VSH_PICK_TITLE) { $env:VSH_PICK_TITLE } else { '选择工作区文件夹' }",
  "$dialog.UseDescriptionForTitle = $true",
  "$dialog.ShowNewFolderButton = $true",
  "if ($env:VSH_PICK_INITIAL -and (Test-Path -LiteralPath $env:VSH_PICK_INITIAL -PathType Container)) {",
  "  $dialog.SelectedPath = $env:VSH_PICK_INITIAL",
  "}",
  "try {",
  "  $owner.Show()",
  "  $owner.Activate()",
  "  $res = $dialog.ShowDialog($owner)",
  "  if ($res -eq [System.Windows.Forms.DialogResult]::OK -and $dialog.SelectedPath) {",
  "    [Console]::Out.Write($dialog.SelectedPath)",
  "  }",
  "} finally {",
  "  $dialog.Dispose()",
  "  $owner.Close()",
  "  $owner.Dispose()",
  "}",
].join("\n");

interface RunOutcome {
  code: number | null;
  stdout: string;
  stderr: string;
  error?: Error;
  timedOut?: boolean;
}

function runCommand(command: string, args: readonly string[], env?: NodeJS.ProcessEnv, timeoutMs = PICK_TIMEOUT_MS): Promise<RunOutcome> {
  return new Promise((resolve) => {
    let stdout = "";
    let stderr = "";
    let settled = false;
    let timedOut = false;
    const finish = (outcome: RunOutcome) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(outcome);
    };
    const child = spawn(command, [...args], {
      env,
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
    });
    const timer = setTimeout(() => {
      timedOut = true;
      try { child.kill(); } catch { /* 忽略已退出进程 */ }
      finish({ code: null, stdout, stderr, timedOut: true });
    }, timeoutMs);
    timer.unref?.();
    child.stdout?.setEncoding("utf8");
    child.stderr?.setEncoding("utf8");
    child.stdout?.on("data", (chunk: string) => { stdout += chunk; });
    child.stderr?.on("data", (chunk: string) => { stderr += chunk; });
    child.on("error", (error: Error) => finish({ code: null, stdout, stderr, error }));
    child.on("close", (code: number | null) => finish({ code, stdout, stderr, timedOut }));
  });
}

function spawnDetached(command: string, args: readonly string[], windowsHide = false): Promise<boolean> {
  return new Promise((resolve) => {
    let settled = false;
    const finish = (ok: boolean) => {
      if (settled) return;
      settled = true;
      resolve(ok);
    };
    try {
      const child = spawn(command, [...args], {
        detached: true,
        stdio: "ignore",
        windowsHide,
      });
      child.once("error", () => finish(false));
      child.once("spawn", () => {
        child.unref();
        finish(true);
      });
    } catch {
      finish(false);
    }
  });
}

/**
 * 弹出宿主原生目录选择器。一次只允许一个对话框在途；不可用或无桌面环境时返回 unavailable 供前端降级。
 */
export async function pickDirectory(defaultPath?: string): Promise<PickDirResult> {
  if (picking) return { status: "busy" };
  picking = true;
  try {
    const initial = typeof defaultPath === "string" && defaultPath.trim() ? defaultPath.trim() : "";
    if (process.platform === "win32") {
      const outcome = await runCommand(
        "powershell.exe",
        ["-NoProfile", "-NonInteractive", "-STA", "-Command", WIN_PICK_SCRIPT],
        { ...process.env, VSH_PICK_TITLE: "选择工作区文件夹", VSH_PICK_INITIAL: initial },
      );
      if (outcome.error || outcome.timedOut || outcome.code !== 0) {
        return { status: "unavailable", reason: "系统目录选择器暂不可用，请手动输入路径" };
      }
      const picked = outcome.stdout.trim();
      return picked ? { status: "selected", path: picked } : { status: "cancelled" };
    }
    if (process.platform === "darwin") {
      const script = initial
        ? "on run argv\nreturn POSIX path of (choose folder with prompt (item 1 of argv) default location (POSIX file (item 2 of argv)))\nend run"
        : "on run argv\nreturn POSIX path of (choose folder with prompt (item 1 of argv))\nend run";
      const args = ["-e", script, "选择工作区文件夹", ...(initial ? [initial] : [])];
      const outcome = await runCommand("osascript", args);
      if (outcome.error || outcome.timedOut) {
        return { status: "unavailable", reason: "系统目录选择器暂不可用，请手动输入路径" };
      }
      if (outcome.code !== 0) {
        if (/-128|User canceled/i.test(outcome.stderr)) return { status: "cancelled" };
        return { status: "unavailable", reason: "系统目录选择器暂不可用，请手动输入路径" };
      }
      const picked = outcome.stdout.trim().replace(/\/+$/, "") || outcome.stdout.trim();
      return picked ? { status: "selected", path: picked } : { status: "cancelled" };
    }
    if (!process.env.DISPLAY && !process.env.WAYLAND_DISPLAY) {
      return { status: "unavailable", reason: "当前环境无桌面会话，请手动输入路径" };
    }
    const candidates: Array<{ cmd: string; args: string[] }> = [
      { cmd: "zenity", args: ["--file-selection", "--directory", "--title=选择工作区文件夹", ...(initial ? [`--filename=${initial}/`] : [])] },
      { cmd: "kdialog", args: ["--getexistingdirectory", initial || ".", "--title", "选择工作区文件夹"] },
    ];
    for (const candidate of candidates) {
      const outcome = await runCommand(candidate.cmd, candidate.args);
      if (outcome.error) {
        if ((outcome.error as NodeJS.ErrnoException).code === "ENOENT") continue;
        return { status: "unavailable", reason: "系统目录选择器暂不可用，请手动输入路径" };
      }
      if (outcome.timedOut) {
        return { status: "unavailable", reason: "系统目录选择器超时，请手动输入路径" };
      }
      if (outcome.code === 0) {
        const picked = outcome.stdout.trim();
        return picked ? { status: "selected", path: picked } : { status: "cancelled" };
      }
      if (outcome.code === 1) return { status: "cancelled" };
    }
    return { status: "unavailable", reason: "未找到系统目录选择器（zenity/kdialog），请手动输入路径" };
  } finally {
    picking = false;
  }
}

/**
 * 使用系统默认文件管理器打开已验证存在的目录。
 */
export async function revealDirectory(dirPath: string): Promise<boolean> {
  if (process.platform === "win32") return spawnDetached("explorer.exe", [dirPath], false);
  if (process.platform === "darwin") return spawnDetached("open", [dirPath], true);
  if (!process.env.DISPLAY && !process.env.WAYLAND_DISPLAY) return false;
  return spawnDetached("xdg-open", [dirPath], true);
}
