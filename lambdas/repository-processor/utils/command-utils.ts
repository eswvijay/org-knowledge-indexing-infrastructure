import { exec, ExecOptions } from "child_process";
import { promisify } from "util";
import * as fs from "fs";

const execAsync = promisify(exec);

export const runCommand = async (cmd: string[], cwd?: string): Promise<[boolean, string]> => {
  const cmdStr = cmd.join(" ");
  const options: ExecOptions = {};

  if (cwd) {
    if (!fs.existsSync(cwd)) return [false, `Working directory missing: ${cwd}`];
    options.cwd = cwd;
  }

  try {
    const { stdout, stderr } = await execAsync(cmdStr, options);
    if (stderr?.trim()) console.log(`[stderr] ${stderr}`);
    return [true, stdout];
  } catch (error) {
    const msg = error instanceof Error ? error.message : String(error);
    console.error(`Command failed: ${cmdStr} → ${msg}`);
    return [false, msg];
  }
};
