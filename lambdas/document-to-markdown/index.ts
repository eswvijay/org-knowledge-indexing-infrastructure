import { S3 } from "@aws-sdk/client-s3";
import { SecretsManagerClient, GetSecretValueCommand } from "@aws-sdk/client-secrets-manager";
import TurndownService from "turndown";

interface ConversionInput {
  threadIds: string[];
  secretArn?: string;
  bucketName: string;
}

interface ThreadResult {
  threadId: string;
  status: "SUCCESS" | "FAILURE";
  s3Path?: string;
  error?: string;
}

interface ConversionOutput {
  results: ThreadResult[];
  overallStatus: "SUCCESS" | "PARTIAL_SUCCESS" | "FAILURE";
  processedCount: number;
  successCount: number;
  failureCount: number;
}

const getApiSecret = async (arnOverride?: string): Promise<string> => {
  const arn = arnOverride ?? process.env.DOCUMENT_SECRET_ARN;
  if (!arn) throw new Error("No secret ARN");
  const client = new SecretsManagerClient({});
  const response = await client.send(new GetSecretValueCommand({ SecretId: arn }));
  if (!response.SecretString) throw new Error("Empty secret");
  return response.SecretString;
};

const fetchHtml = async (threadId: string, token: string): Promise<string> => {
  const apiBase = process.env.DOCUMENT_API_ENDPOINT ?? "https://platform.example.com/2";
  const response = await fetch(`${apiBase}/threads/${threadId}/html`, {
    headers: { Authorization: `Bearer ${token}` },
  });
  if (!response.ok) throw new Error(`Fetch failed: ${response.status}`);
  const data = (await response.json()) as { html: string };
  return data.html;
};

const createMarkdownConverter = (): TurndownService => {
  const service = new TurndownService({
    headingStyle: "atx",
    bulletListMarker: "-",
    codeBlockStyle: "fenced",
    fence: "```",
    emDelimiter: "*",
    strongDelimiter: "**",
    linkStyle: "inlined",
    linkReferenceStyle: "full",
  });

  service.addRule("strikethrough", {
    filter: ["del", "s"],
    replacement: (content: string) => `~~${content}~~`,
  });

  service.addRule("tables", {
    filter: "table",
    replacement: (content: string) => `\n${content}\n`,
  });

  service.addRule("tableCells", {
    filter: ["td", "th"],
    replacement: (content: string) => content.trim().replace(/\n+/g, " "),
  });

  return service;
};

const converter = createMarkdownConverter();

const processThread = async (threadId: string, token: string, bucket: string): Promise<ThreadResult> => {
  try {
    const html = await fetchHtml(threadId, token);
    const markdown = converter.turndown(html);
    if (!markdown.trim()) return { threadId, status: "FAILURE", error: "Empty conversion" };

    const s3Key = `${threadId}.md`;
    await new S3({}).putObject({
      Bucket: bucket,
      Key: s3Key,
      Body: markdown,
      ContentType: "text/markdown",
      Metadata: { "source-thread-id": threadId, "converted-at": new Date().toISOString() },
    });

    return { threadId, status: "SUCCESS", s3Path: s3Key };
  } catch (error) {
    const msg = error instanceof Error ? error.message : "Unknown error";
    return { threadId, status: "FAILURE", error: msg };
  }
};

export const handler = async (input: ConversionInput): Promise<ConversionOutput> => {
  const { threadIds, secretArn, bucketName } = input;

  if (!threadIds?.length || !bucketName) {
    return { results: [], overallStatus: "FAILURE", processedCount: 0, successCount: 0, failureCount: 0 };
  }

  const token = await getApiSecret(secretArn);
  console.log(`Converting ${threadIds.length} documents to markdown`);

  const results: ThreadResult[] = [];
  let successCount = 0;
  let failureCount = 0;

  for (const threadId of threadIds) {
    const result = await processThread(threadId, token, bucketName);
    results.push(result);
    result.status === "SUCCESS" ? successCount++ : failureCount++;
  }

  const overallStatus =
    successCount === threadIds.length ? "SUCCESS" : successCount > 0 ? "PARTIAL_SUCCESS" : "FAILURE";

  console.log(`Done: ${successCount} success, ${failureCount} failed`);
  return { results, overallStatus, processedCount: threadIds.length, successCount, failureCount };
};
