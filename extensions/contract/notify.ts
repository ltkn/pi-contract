/**
 * A desktop notification when a build reaches a point the human has been
 * waiting for while in another window — the gate passing, or the build
 * pausing for them. Where the terminal supports it, the system's
 * notification center; otherwise the bell, which bounces the Dock icon. Not
 * osascript: its notification belongs to Script Editor, so clicking it opens
 * Script Editor instead of the terminal that asked.
 */
import { execFile } from "node:child_process";

/** One line, no control characters or `;` (they would end the escape sequence early), and short. Surrogate-safe. */
export const clean = (s: string, max: number): string =>
  Array.from(
    s
      .replace(/[\u0000-\u001f\u007f;]+/g, " ")
      .replace(/\s+/g, " ")
      .trim(),
  )
    .slice(0, max)
    .join("");

/** Terminals with native OSC notification support; any other macOS terminal gets the bell. */
const OSC_TERMS = new Set(["Ghostty", "iTerm.app", "WezTerm"]);

/** How this terminal is told: a Windows toast, Kitty's OSC 99, the bell, or OSC 777. */
export function channelFor(env: NodeJS.ProcessEnv, platform: NodeJS.Platform): "windows" | "kitty" | "bell" | "osc777" {
  if (env.WT_SESSION || platform === "win32") return "windows";
  if (env.KITTY_WINDOW_ID) return "kitty";
  if (platform === "darwin" && !OSC_TERMS.has(env.TERM_PROGRAM ?? "")) return "bell";
  return "osc777";
}

function send(title: string, body: string): void {
  const channel = channelFor(process.env, process.platform);
  if (channel === "windows") {
    const q = (s: string) => s.replace(/'/g, "''");
    const type = "Windows.UI.Notifications";
    const script = [
      `[${type}.ToastNotificationManager, ${type}, ContentType = WindowsRuntime] > $null`,
      `$xml = [${type}.ToastNotificationManager]::GetTemplateContent([${type}.ToastTemplateType]::ToastText01)`,
      `$xml.GetElementsByTagName('text')[0].AppendChild($xml.CreateTextNode('${q(body)}')) > $null`,
      `[${type}.ToastNotificationManager]::CreateToastNotifier('${q(title)}').Show([${type}.ToastNotification]::new($xml))`,
    ].join("; ");
    execFile("powershell.exe", ["-NoProfile", "-Command", script], () => {});
  } else if (channel === "kitty") {
    process.stdout.write(`\u001b]99;i=1:d=0;${title}\u001b\\\u001b]99;i=1:p=body;${body}\u001b\\`);
  } else if (channel === "bell") {
    process.stdout.write("\u0007");
  } else {
    process.stdout.write(`\u001b]777;notify;${title};${body}\u0007`);
  }
}

let sink = send;

/** Tests capture notifications instead of sending them. */
export function setNotifySink(f: ((title: string, body: string) => void) | undefined): void {
  sink = f ?? send;
}

/** Best-effort: a notification that cannot be shown never gets in the way of the build. */
export function notifyDesktop(title: string, body: string): void {
  try {
    sink(clean(title, 60), clean(body, 200));
  } catch {
    /* No notification; the transcript still says it. */
  }
}
