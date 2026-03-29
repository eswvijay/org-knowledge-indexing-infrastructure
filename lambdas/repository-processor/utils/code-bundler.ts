import * as fs from "fs";
import * as path from "path";

const DEFAULT_OUTPUT_FORMAT = "markdown";

const getPackageName = (packagePath: string): string => path.basename(path.normalize(packagePath));

const isValidDirectory = (dirPath: string): boolean => {
  try {
    return fs.statSync(dirPath).isDirectory();
  } catch {
    return false;
  }
};

export const generateCodeBundle = async (
  packagePath: string,
  outputPath?: string,
): Promise<[boolean, string | null]> => {
  if (!isValidDirectory(packagePath)) {
    console.error(`Invalid path: ${packagePath}`);
    return [false, null];
  }

  const name = getPackageName(packagePath);
  const target = outputPath ?? `${name}.md`;

  try {
    const repomix = await import("repomix");
    const result = await repomix.runCli([packagePath], process.cwd(), {
      output: target,
      style: DEFAULT_OUTPUT_FORMAT as "markdown",
      topFilesLen: 0,
    });

    const generated = result?.packResult && fs.existsSync(target);
    return generated ? [true, target] : [false, null];
  } catch (error) {
    console.error(`Bundling failed: ${error}`);
    return [false, null];
  }
};
