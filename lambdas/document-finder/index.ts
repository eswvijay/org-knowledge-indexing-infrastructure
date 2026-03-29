import { SecretsManagerClient, GetSecretValueCommand } from "@aws-sdk/client-secrets-manager";

interface DocumentFinderInput {
  folderIds: string[];
  secretArn?: string;
}

interface ThreadChunk {
  threadIds: string[];
}

interface DocumentFinderOutput {
  threadChunks: ThreadChunk[];
}

interface FolderChild {
  folder_id?: string;
  thread_id?: string;
}

interface BulkFolderEntry {
  folder?: { title: string };
  children?: FolderChild[];
}

type BulkFolderResponse = Record<string, BulkFolderEntry>;

const CHUNK_SIZE = 450;
const BATCH_SIZE = 50;

const getApiSecret = async (arnOverride?: string): Promise<string> => {
  const arn = arnOverride ?? process.env.DOCUMENT_SECRET_ARN;
  if (!arn) throw new Error("No secret ARN available");

  const client = new SecretsManagerClient({});
  const response = await client.send(new GetSecretValueCommand({ SecretId: arn }));
  if (!response.SecretString) throw new Error("Empty secret");
  return response.SecretString;
};

const fetchFolders = async (folderIds: string[], token: string): Promise<BulkFolderResponse> => {
  const apiBase = process.env.DOCUMENT_API_ENDPOINT ?? "https://platform.example.com/1";
  const response = await fetch(`${apiBase}/folders/?ids=${folderIds.join(",")}`, {
    headers: { Authorization: `Bearer ${token}` },
  });

  if (!response.ok) {
    if (response.status === 403) {
      console.warn(`Skipping restricted folders: ${folderIds.join(",")}`);
      return {};
    }
    throw new Error(`API error: ${response.status}`);
  }

  return response.json() as Promise<BulkFolderResponse>;
};

const discoverThreads = async (folderIds: string[], token: string): Promise<string[]> => {
  const threads: string[] = [];
  const subfolders: string[] = [];

  for (let i = 0; i < folderIds.length; i += BATCH_SIZE) {
    const batch = folderIds.slice(i, i + BATCH_SIZE);
    const response = await fetchFolders(batch, token);

    Object.entries(response).forEach(([folderId, data]) => {
      if (!data.folder) {
        console.warn(`Skipping restricted folder: ${folderId}`);
        return;
      }
      console.log(`Processing folder ${folderId}: ${data.folder.title}`);
      data.children?.forEach((child) => {
        if ("thread_id" in child && child.thread_id) threads.push(child.thread_id);
        if ("folder_id" in child && child.folder_id) subfolders.push(child.folder_id);
      });
    });
  }

  if (subfolders.length > 0) {
    const nested = await discoverThreads(subfolders, token);
    threads.push(...nested);
  }

  return threads;
};

const chunkArray = <T>(arr: T[], size: number): T[][] => {
  const chunks: T[][] = [];
  for (let i = 0; i < arr.length; i += size) {
    chunks.push(arr.slice(i, i + size));
  }
  return chunks;
};

export const handler = async (input: DocumentFinderInput): Promise<DocumentFinderOutput> => {
  const { folderIds, secretArn } = input;
  if (!folderIds.length) throw new Error("folderIds required");

  console.log(`Discovering documents in ${folderIds.length} folders`);
  const token = await getApiSecret(secretArn);
  const allThreads = await discoverThreads(folderIds, token);

  console.log(`Found ${allThreads.length} documents, splitting into chunks of ${CHUNK_SIZE}`);
  const threadChunks = chunkArray(allThreads, CHUNK_SIZE).map((ids) => ({ threadIds: ids }));

  return { threadChunks };
};
