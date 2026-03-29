import { DynamoDBClient, QueryCommand } from "@aws-sdk/client-dynamodb";
import { unmarshall } from "@aws-sdk/util-dynamodb";

const dynamoClient = new DynamoDBClient({});

interface ConfigReaderEvent {
  configType: "CODE" | "DOCUMENT" | "CONFLUENCE";
  staticResourceIds?: string[];
  tableName: string;
}

interface ConfigItem {
  configType: string;
  resourceId: string;
  enabled: boolean;
}

export const handler = async (event: ConfigReaderEvent) => {
  const { configType, staticResourceIds = [], tableName } = event;
  const resourceIds = new Set<string>(staticResourceIds);

  try {
    const response = await dynamoClient.send(
      new QueryCommand({
        TableName: tableName,
        KeyConditionExpression: "configType = :configType",
        FilterExpression: "enabled = :enabled",
        ExpressionAttributeValues: {
          ":configType": { S: configType },
          ":enabled": { BOOL: true },
        },
      }),
    );

    response.Items?.forEach((item) => {
      const config = unmarshall(item) as ConfigItem;
      resourceIds.add(config.resourceId);
    });

    const result = Array.from(resourceIds);
    console.log(`Found ${result.length} enabled ${configType} resources`);
    return { resourceIds: result, configType };
  } catch (error) {
    console.error(`DynamoDB read error: ${error}`);
    return { resourceIds: staticResourceIds, configType, error: error instanceof Error ? error.message : "Unknown" };
  }
};
