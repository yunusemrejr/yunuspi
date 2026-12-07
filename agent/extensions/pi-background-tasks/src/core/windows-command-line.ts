/** Longest command line Windows starts: 32767 UTF-16 units for CreateProcess, 8191 inside cmd.exe. */
export const WINDOWS_COMMAND_LINE_LIMIT = 32767;
export const CMD_COMMAND_LINE_LIMIT = 8191;

/** MSVCRT quoting, as Node applies it. Self-contained: its source is also written into the Pi telemetry wrapper. */
export function renderWindowsArgument(value: string): string {
  if (value.length > 0 && !/[ \t"]/.test(value)) return value;
  let rendered = '"';
  let backslashes = 0;
  for (const char of value) {
    if (char === "\\") {
      backslashes += 1;
      continue;
    }
    rendered += "\\".repeat(char === '"' ? backslashes * 2 + 1 : backslashes) + char;
    backslashes = 0;
  }
  return rendered + "\\".repeat(backslashes * 2) + '"';
}

/** Refuse a launch Windows would reject with a bare ENAMETOOLONG, and say how to send a long task. */
export function assertWindowsSpawnable(argv: readonly string[], cmd: boolean): void {
  const measured = argv.map((arg) => (cmd ? arg : renderWindowsArgument(arg))).join(" ").length + 1;
  const limit = cmd ? CMD_COMMAND_LINE_LIMIT : WINDOWS_COMMAND_LINE_LIMIT;
  if (measured <= limit) return;
  throw new Error(
    `pi_command_line_too_long: this command line is ${String(measured)} characters and ${cmd ? "cmd.exe" : "Windows"} starts at most ${String(limit)}. ` +
      "Write the long task or script to a file and pass the file (for an agent: pi -p @task.md).",
  );
}
