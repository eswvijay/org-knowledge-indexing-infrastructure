import * as path from "path";
import * as fs from "fs";
import { S3 } from "@aws-sdk/client-s3";
import { tmpdir } from "os";
import { mkdtemp } from "fs/promises";
import { cloneRepository } from "./utils/git-utils";
import { generateCodeBundle } from "./utils/code-bundler";

const DEFAULT_BRANCH = "mainline";

interface ProcessorInput {
  package: string;
  bucketName: string;
  path?: string;
  generateRepomix?: boolean;
}

interface ProcessorResult {
  success: boolean;
  error?: string;
  package?: string;
  s3Location?: string;
}

const parsePackageRef = (input: string): { name: string; branch: string } => {
  const [name, branch = DEFAULT_BRANCH] = input.split("/", 2);
  return { name: name.trim(), branch };
};

const uploadFile = async (filePath: string, bucket: string, key: string): Promise<void> => {
  const content = await fs.promises.readFile(filePath);
  await new S3({}).putObject({ Bucket: bucket, Key: key, Body: content });
  console.log(`Uploaded: ${bucket}/${key}`);
};

const collectFiles = async (dirPath: string): Promise<string[]> => {
  const entries = await fs.promises.readdir(dirPath, { withFileTypes: true });
  const paths = await Promise.all(
    entries.map(async (entry) => {
      const fullPath = path.join(dirPath, entry.name);
      return entry.isDirectory() ? collectFiles(fullPath) : [fullPath];
    }),
  );
  return paths.flat();
};

const uploadDirectory = async (dirPath: string, bucket: string, prefix: string): Promise<void> => {
  const files = await collectFiles(dirPath);
  console.log(`Uploading ${files.length} files to ${bucket}/${prefix}`);
  const s3 = new S3({});
  await Promise.all(
    files.map(async (file) => {
      const relative = path.relative(dirPath, file).replace(/\\/g, "/");
      await s3.putObject({ Bucket: bucket, Key: `${prefix}${relative}`, Body: await fs.promises.readFile(file) });
    }),
  );
};

export const handler = async (event: ProcessorInput): Promise<ProcessorResult> => {
  const { package: packageInput, path: relativePath, generateRepomix = true, bucketName } = event;

  const { name: packageName, branch } = parsePackageRef(packageInput);
  console.log(`Processing: ${packageName}@${branch} → s3://${bucketName}`);

  let tempDir: string | undefined;

  try {
    tempDir = await mkdtemp(path.join(tmpdir(), "indexer-"));

    const [cloneOk, cloneMsg] = await cloneRepository(packageName, branch, tempDir);
    if (!cloneOk) throw new Error(`Clone failed: ${cloneMsg}`);

    const repoPath = path.join(tempDir, packageName);
    await fs.promises.access(repoPath);

    const processingPath = relativePath ? path.join(repoPath, relativePath) : repoPath;
    const s3Key = generateRepomix
      ? `${packageName}-${branch}.md`
      : `${packageName}-${branch}/`;

    if (generateRepomix) {
      const outputPath = path.join(tempDir, `${packageName}.md`);
      const [bundleOk] = await generateCodeBundle(processingPath, outputPath);
      if (!bundleOk) throw new Error("Code bundling failed");
      await uploadFile(outputPath, bucketName, s3Key);
    } else {
      await uploadDirectory(processingPath, bucketName, s3Key);
    }

    return { success: true, package: packageName, s3Location: `s3://${bucketName}/${s3Key}` };
  } finally {
    if (tempDir) {
      await fs.promises.rm(tempDir, { recursive: true, force: true }).catch(() => {});
    }
  }
};
