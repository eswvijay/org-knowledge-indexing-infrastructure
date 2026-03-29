import * as https from "https";
import { AwsCredentialIdentityProvider } from "@aws-sdk/types";
import { fromNodeProviderChain } from "@aws-sdk/credential-providers";
import { runCommand } from "./command-utils";
import * as fs from "fs";
import * as path from "path";

const GIT_SSH_URI = process.env.GIT_SSH_URI ?? "git.example.com:2222";
const GIT_SERVICE_ENDPOINT = process.env.GIT_SERVICE_ENDPOINT ?? "git-auth.example.com";
const GIT_REGION = process.env.GIT_REGION ?? "us-west-2";
const DEFAULT_BRANCH = "mainline";

let credentialProvider: AwsCredentialIdentityProvider;

const initSshEnvironment = (): void => {
  process.env.GIT_SSH_COMMAND = [
    "ssh",
    "-oUserKnownHostsFile=/dev/null",
    "-oStrictHostKeyChecking=no",
    "-oPreferredAuthentications=keyboard-interactive",
    "-l nobody",
    "-o SendEnv=GIT_ROBOT_USER_KEY",
  ].join(" ");
};

const refreshSshTicket = async (): Promise<void> => {
  console.log("Refreshing SSH ticket");
  credentialProvider ??= fromNodeProviderChain();

  const credentials = await credentialProvider();

  const ticket = await new Promise<string>((resolve, reject) => {
    const opts = {
      host: GIT_SERVICE_ENDPOINT,
      path: "/",
      headers: {
        "Content-Type": "application/x-amz-json-1.1",
      },
      method: "POST" as const,
    };

    const body = JSON.stringify({ Service: "GitService", Operation: "getTemporarySshTicketV2", Input: {} });

    https.request(opts, (res) => {
      const chunks: Uint8Array[] = [];
      res.on("data", (c) => chunks.push(c));
      res.on("end", () => {
        const parsed = JSON.parse(Buffer.concat(chunks).toString());
        resolve(parsed.ticket);
      });
    })
      .on("error", reject)
      .end(body);
  });

  process.env.GIT_ROBOT_USER_KEY = ticket;
  console.log("SSH ticket refreshed");
};

export const cloneRepository = async (
  repoName: string,
  branch: string = DEFAULT_BRANCH,
  targetDir?: string,
): Promise<[boolean, string]> => {
  initSshEnvironment();
  await refreshSshTicket();

  console.log(`Cloning ${repoName}@${branch}`);
  const sshUrl = `ssh://${GIT_SSH_URI}/pkg/${repoName}`;
  const [success, output] = await runCommand(["git", "clone", "--branch", branch, "--depth", "1", sshUrl], targetDir);

  if (success && targetDir) {
    const expectedPath = path.join(targetDir, repoName);
    if (!fs.existsSync(expectedPath)) {
      console.warn(`Repo directory not at expected path: ${expectedPath}`);
    }
  }

  return [success, success ? `${repoName} cloned` : output];
};
