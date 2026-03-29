import {
  BedrockAgentClient,
  StartIngestionJobCommand,
  GetIngestionJobCommand,
} from "@aws-sdk/client-bedrock-agent";

const client = new BedrockAgentClient();

interface SyncTriggerEvent {
  operation?: "START_SYNC" | "CHECK_STATUS";
  jobId?: string;
  knowledgeBaseId: string;
  dataSourceId: string;
}

interface SyncResult {
  status: string;
  jobId?: string;
}

const startSync = async (knowledgeBaseId: string, dataSourceId: string): Promise<SyncResult> => {
  const response = await client.send(new StartIngestionJobCommand({ knowledgeBaseId, dataSourceId }));
  const job = response.ingestionJob;
  return {
    status: job?.status ?? "STARTING",
    jobId: job?.ingestionJobId ?? "",
  };
};

const checkStatus = async (jobId: string, knowledgeBaseId: string, dataSourceId: string): Promise<SyncResult> => {
  const response = await client.send(new GetIngestionJobCommand({ knowledgeBaseId, ingestionJobId: jobId, dataSourceId }));
  return {
    status: response.ingestionJob?.status ?? "UNKNOWN",
    jobId,
  };
};

const OPERATIONS: Record<string, (e: SyncTriggerEvent) => Promise<SyncResult>> = {
  CHECK_STATUS: (e) => checkStatus(e.jobId!, e.knowledgeBaseId, e.dataSourceId),
  START_SYNC: (e) => startSync(e.knowledgeBaseId, e.dataSourceId),
};

export const handler = async (event: SyncTriggerEvent): Promise<SyncResult> => {
  const operation = event.operation ?? "START_SYNC";
  const executor = OPERATIONS[operation];
  if (!executor) throw new Error(`Unknown operation: ${operation}`);
  return executor(event);
};
