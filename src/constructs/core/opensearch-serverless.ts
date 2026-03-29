import { CustomResource, Duration, RemovalPolicy } from "aws-cdk-lib";
import {
  CfnAccessPolicy,
  CfnCollection,
  CfnSecurityPolicy,
} from "aws-cdk-lib/aws-opensearchserverless";
import { Construct } from "constructs";
import { Provider } from "aws-cdk-lib/custom-resources";
import { Function, Runtime, Code, Tracing } from "aws-cdk-lib/aws-lambda";
import {
  Effect,
  IRole,
  PolicyStatement,
  Role,
  ServicePrincipal,
  PolicyDocument,
} from "aws-cdk-lib/aws-iam";
import { LogGroup, RetentionDays } from "aws-cdk-lib/aws-logs";

interface VectorSearchCollectionProps {
  collectionName: string;
  indexName: string;
  embeddingModelId: string;
  account: string;
  serviceRole: IRole;
  enableHybridSearch?: boolean;
}

export class VectorSearchCollection extends Construct {
  readonly collection: CfnCollection;
  readonly indexCreationResource: CustomResource;
  readonly indexName: string;

  constructor(scope: Construct, id: string, props: VectorSearchCollectionProps) {
    super(scope, id);

    this.indexName = props.indexName;
    this.collection = this.provisionCollection(props);
    this.indexCreationResource = this.provisionIndex(props);
  }

  private provisionCollection(props: VectorSearchCollectionProps): CfnCollection {
    const { collectionName, serviceRole } = props;
    const shortName = collectionName.substring(0, 24);

    const encryption = new CfnSecurityPolicy(this, "EncryptionPolicy", {
      name: `${shortName}-enc`,
      type: "encryption",
      policy: JSON.stringify({
        AWSOwnedKey: true,
        Rules: [{ Resource: [`collection/${collectionName}`], ResourceType: "collection" }],
      }),
    });

    const network = new CfnSecurityPolicy(this, "NetworkPolicy", {
      name: `${shortName}-net`,
      type: "network",
      policy: JSON.stringify([
        { AllowFromPublic: true, Rules: [{ Resource: [`collection/${collectionName}`], ResourceType: "collection" }] },
      ]),
    });

    const access = new CfnAccessPolicy(this, "DataAccessPolicy", {
      name: `${shortName.substring(0, 23)}-access`,
      type: "data",
      policy: JSON.stringify([
        {
          Rules: [
            {
              ResourceType: "index",
              Resource: [`index/${collectionName}/*`],
              Permission: [
                "aoss:CreateIndex",
                "aoss:DescribeIndex",
                "aoss:ReadDocument",
                "aoss:WriteDocument",
                "aoss:UpdateIndex",
                "aoss:DeleteIndex",
              ],
            },
            {
              ResourceType: "collection",
              Resource: [`collection/${collectionName}`],
              Permission: ["aoss:DescribeCollectionItems", "aoss:CreateCollectionItems", "aoss:UpdateCollectionItems"],
            },
          ],
          Principal: [serviceRole.roleArn],
        },
      ]),
    });

    const collection = new CfnCollection(this, "Collection", {
      name: collectionName,
      type: "VECTORSEARCH",
      standbyReplicas: "ENABLED",
    });

    [encryption, network, access].forEach((dep) => collection.addDependency(dep));
    return collection;
  }

  private provisionIndex(props: VectorSearchCollectionProps): CustomResource {
    const { collectionName, embeddingModelId, account, enableHybridSearch } = props;

    const ossPolicy = new PolicyStatement({
      effect: Effect.ALLOW,
      actions: ["aoss:APIAccessAll", "aoss:Get*", "aoss:Update*", "aoss:Read*", "aoss:Describe*", "aoss:CreateIndex", "aoss:DeleteIndex"],
      resources: ["*"],
    });

    const logPolicy = new PolicyStatement({
      effect: Effect.ALLOW,
      actions: ["logs:PutRetentionPolicy", "logs:CreateLogGroup", "logs:CreateLogStream", "logs:PutLogEvents"],
      resources: [`arn:aws:logs:*:${account}:log-group:*`, `arn:aws:logs:*:${account}:log-group:*:log-stream:*`],
    });

    const policyDoc = new PolicyDocument({ statements: [ossPolicy, logPolicy] });

    const indexLambda = new Function(this, "IndexSetupFn", {
      functionName: `${collectionName}-index-setup`,
      code: Code.fromAsset("lambdas/index-setup"),
      handler: "index.handler",
      role: new Role(this, "IndexLambdaRole", {
        assumedBy: new ServicePrincipal("lambda.amazonaws.com"),
        inlinePolicies: { default: policyDoc },
      }),
      memorySize: 1024,
      timeout: Duration.minutes(15),
      runtime: Runtime.PYTHON_3_12,
      tracing: Tracing.ACTIVE,
      environment: {
        POWERTOOLS_SERVICE_NAME: "IndexSetupLambda",
        POWERTOOLS_LOG_LEVEL: "INFO",
      },
    });

    const provider = new Provider(this, "IndexProvider", {
      onEventHandler: indexLambda,
      logGroup: new LogGroup(this, "IndexProviderLogs", { retention: RetentionDays.ONE_DAY }),
      role: new Role(this, "ProviderRole", {
        assumedBy: new ServicePrincipal("lambda.amazonaws.com"),
        inlinePolicies: { default: policyDoc },
      }),
    });

    const dataAccessPolicy = this.node.findChild("DataAccessPolicy") as CfnAccessPolicy;

    const indexResource = new CustomResource(this, "IndexResource", {
      serviceToken: provider.serviceToken,
      properties: {
        collection_endpoint: this.collection.attrCollectionEndpoint,
        data_access_policy_name: dataAccessPolicy.name,
        index_name: this.indexName,
        embedding_model_id: embeddingModelId,
        data_type: enableHybridSearch ? "text" : "",
      },
    });

    indexResource.node.addDependency(provider);
    provider.node.addDependency(indexLambda);
    provider.node.addDependency(this.collection);

    return indexResource;
  }
}
