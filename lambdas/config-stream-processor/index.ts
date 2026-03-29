import { DynamoDBStreamEvent, DynamoDBRecord } from "aws-lambda";
import { SFNClient, StartExecutionCommand } from "@aws-sdk/client-sfn";
import { unmarshall } from "@aws-sdk/util-dynamodb";

const sfnClient = new SFNClient({});

interface ConfigItem {
  configType: string;
  resourceId: string;
  enabled: boolean;
  metadata?: Record<string, unknown>;
}

type TriggerStrategy = (item: ConfigItem) => Promise<void>;

const sanitizeName = (raw: string): string => raw.replace(/[^A-Za-z0-9-_]/g, "-");

const startWorkflow = async (arn: string, input: object, namePrefix: string): Promise<void> => {
  await sfnClient.send(
    new StartExecutionCommand({
      stateMachineArn: arn,
      input: JSON.stringify(input),
      name: `${sanitizeName(namePrefix)}-${Date.now()}`,
    }),
  );
  console.log(`Started: ${namePrefix}`);
};

const requireEnv = (key: string): string => {
  const value = process.env[key];
  if (!value) throw new Error(`Missing env: ${key}`);
  return value;
};

const triggerDocumentSync: TriggerStrategy = async (item) => {
  await startWorkflow(requireEnv("DOCUMENT_STATE_MACHINE_ARN"), {
    folderIds: [item.resourceId],
    secretArn: requireEnv("DOCUMENT_SECRET_ARN"),
    bucketName: requireEnv("DOCUMENT_BUCKET_NAME"),
  }, `doc-${item.resourceId}`);
};

const triggerCodeSync: TriggerStrategy = async (item) => {
  const isPackage = item.metadata?.type === "package" || item.resourceId.includes("/");
  await startWorkflow(requireEnv("CODE_STATE_MACHINE_ARN"), {
    bucketName: requireEnv("CODE_BUCKET_NAME"),
    pipelineNames: isPackage ? [] : [item.resourceId],
    packageNames: isPackage ? [item.resourceId] : [],
  }, `${isPackage ? "pkg" : "pipeline"}-${item.resourceId}`);
};

const triggerConfluenceSync: TriggerStrategy = async (item) => {
  await startWorkflow(requireEnv("CONFLUENCE_STATE_MACHINE_ARN"), {
    spaceKeys: [item.resourceId],
    bucketName: requireEnv("CONFLUENCE_BUCKET_NAME"),
    dateFilter: "2025-01-01",
  }, `confluence-${item.resourceId}`);
};

const TRIGGER_DISPATCH: Record<string, TriggerStrategy> = {
  DOCUMENT: triggerDocumentSync,
  CODE: triggerCodeSync,
  CONFLUENCE: triggerConfluenceSync,
};

const processRecord = async (record: DynamoDBRecord): Promise<void> => {
  const isRelevantEvent = record.eventName === "INSERT" || record.eventName === "MODIFY";
  if (!isRelevantEvent || !record.dynamodb?.NewImage) return;

  const item = unmarshall(record.dynamodb.NewImage) as ConfigItem;
  if (!item.enabled) {
    console.log(`Skipping disabled: ${JSON.stringify(item)}`);
    return;
  }

  const trigger = TRIGGER_DISPATCH[item.configType];
  if (!trigger) {
    console.log(`No handler for config type: ${item.configType}`);
    return;
  }

  await trigger(item);
};

export const handler = async (event: DynamoDBStreamEvent): Promise<void> => {
  console.log(`Processing ${event.Records.length} stream records`);
  for (const record of event.Records) {
    await processRecord(record);
  }
};
