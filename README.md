# org-knowledge-indexing-infrastructure

A modular AWS CDK library that provisions a complete enterprise knowledge base — ingesting content from code repositories, collaborative document platforms, Confluence wikis, and context packages into a unified vector store backed by Amazon Bedrock Knowledge Base and OpenSearch Serverless.

## The Problem

Enterprise knowledge is scattered. Code lives in Git. Process documentation sits in Confluence. Design docs float in collaborative document platforms. Runbooks exist in wikis. When an engineer needs to answer "how does service X handle authentication?", they search across 4 different systems, hope they find the right version, and manually synthesize the answer.

Keyword search fails here. A search for "authentication" won't surface the VPC endpoint configuration that makes the auth flow work, or the IAM policy document that grants the necessary permissions. The knowledge graph is implicit — the connections between a code change, the design doc that justified it, and the runbook that operationalizes it exist only in the heads of the people who built it.

This library solves that by creating an automated, multi-source indexing pipeline that extracts content from all four sources, transforms it into a format optimized for semantic search, and loads it into a unified vector store. Engineers query one knowledge base and get answers grounded in code, documentation, and operational context simultaneously.

## Architecture

```
┌─────────────────────────────────────────────────────────────────────────────┐
│                         KnowledgeBaseBuilder                                │
│  (App-level orchestrator — creates all stacks based on enabled pipelines)   │
└─────┬──────────┬───────────────┬──────────────────┬─────────────────────────┘
      │          │               │                  │
      ▼          ▼               ▼                  ▼
┌──────────┐┌──────────┐ ┌────────────┐  ┌──────────────────────────────────┐
│  Infra   ││  Lambda  │ │  Workflow  │  │     Workflow Stacks (x4)         │
│  Stack   ││  Stack   │ │  Factory   │  │  ┌──────────────────────────┐    │
│          ││          │ │ (shared    │  │  │ Code Indexing Workflow   │    │
│ • VPC    ││ • Repo   │ │  sync +    │  │  ├──────────────────────────┤    │
│ • OSS    ││   Proc.  │ │  schedule  │  │  │ Document Indexing Wkfl  │     │
│ • KB     ││ • Pipe.  │ │  logic)    │  │  ├──────────────────────────┤    │
│ • S3 x4  ││   Proc.  │ └────────────┘  │  │ Confluence Indexing Wkfl │    │
│ • DDB    ││ • Sync   │                  │  ├─────────────────────────┤    │
│ • IAM    ││ • DocFndr│                  │  │ Context Indexing Wkfl   │    │
│ • Secret ││ • DocToMd│                  │  └──────────────────────────┘   │
│          ││ • Conflu.│                  └─────────────────────────────────┘
│          ││ • Config │
└──────────┘└──────────┘

Data Flow (per pipeline):
  Source → Lambda (Extract) → S3 (Transform/Store) → Bedrock (Embed) → OpenSearch (Index)

Event-Driven Config Updates:
  DynamoDB PUT → Stream → Config Stream Processor → Step Functions (immediate sync)
```

### Stack Dependency Graph

```
InfrastructureStack ◄── SharedLambdaStack ◄── CodeIndexingWorkflow
                    ◄──                    ◄── DocumentIndexingWorkflow
                    ◄──                    ◄── ConfluenceIndexingWorkflow
                    ◄──                    ◄── ContextIndexingWorkflow
```

Each workflow stack depends on both Infrastructure (for buckets, KB ID, data source IDs) and Lambda (for function references). This dependency graph is enforced at deploy-time through CDK's `addDependency()`, guaranteeing correct creation order.

## Quick Start

```typescript
import { App } from "aws-cdk-lib";
import { KnowledgeBaseBuilder } from "org-knowledge-indexing-infrastructure";

const app = new App();

const kb = new KnowledgeBaseBuilder(app, {
  id: "TeamKB",
  account: process.env.CDK_DEFAULT_ACCOUNT!,
  region: "us-east-1",
  description: "Engineering knowledge base — code, docs, wiki, and Confluence",

  codePipeline: {
    ciPipelineNames: ["MyServicePipeline"],
    repositoryNames: ["my-service/main", "shared-lib/main"],
  },

  documentPipeline: {
    folderIds: ["abc123", "def456"],
  },

  confluencePipeline: {
    spaceKeys: ["ENG", "PLATFORM", "SRE"],
    dateFilter: "2024-01-01",
  },

  contextPipeline: {
    repositoryName: "team-runbooks",
    path: "docs",
  },
});
```

## Content Pipelines

### Code Repository Pipeline

Extracts packages from CI/CD pipelines, clones each repository via authenticated SSH, converts the codebase into a structured markdown representation using a code bundler, and uploads to S3.

**Step Functions workflow:** `Pipeline Processor → Map(Repository Processor) → Sync Trigger → Status Check Loop`

Processing is sequential (maxConcurrency: 1) due to Lambda's memory constraints during git clone operations. Each package failure is caught and isolated — a single repo failure doesn't abort the pipeline.

### Collaborative Document Pipeline

Discovers all documents within specified folders using a bulk folder API, splits them into chunks of 450 for rate-limit compliance, converts HTML content to Markdown via TurndownService, and uploads to S3.

**Step Functions workflow:** `Document Finder → Wait → Map(Convert Chunks) → Sync Trigger → Status Check Loop`

Rate limiting uses an in-memory token bucket (45 requests/60 seconds) with server-side 429 retry handling. Documents are chunked to avoid overwhelming the source API.

### Confluence Space Pipeline

Crawls Confluence spaces using the REST API with adaptive pagination — page sizes decrease at higher offsets (200 → 100 → 50 → 25) to avoid timeouts on large spaces. A custom HTML-to-Markdown parser handles Confluence-specific markup including macros, structured tables, and code blocks.

**Step Functions workflow:** `Confluence Crawler → Sync Trigger → Status Check Loop`

Resilience features: exponential backoff retry (5 attempts, 10-120s), token refresh every hour, consecutive failure abort after 3 strikes, date-based filtering to skip stale content.

### Context Package Pipeline

Processes a specific repository path (documentation, runbooks, etc.) and uploads the raw content to S3. Shares the Repository Processor Lambda with the Code Pipeline but operates in raw-upload mode rather than bundled-markdown mode.

**Step Functions workflow:** `Repository Processor → Sync Trigger → Status Check Loop`

## Dynamic Configuration

When `enableDynamicConfig: true` is set, a DynamoDB table is provisioned that allows runtime management of indexed sources without infrastructure redeployment.

### Immediate Sync via DynamoDB Streams

Adding an enabled item to the config table triggers a DynamoDB Stream event, which invokes the Config Stream Processor Lambda. This Lambda uses a dispatch table to route the event to the correct Step Functions workflow:

```
DynamoDB PUT(configType=DOCUMENT, resourceId=new-folder-123, enabled=true)
  → Stream → Config Stream Processor
    → TRIGGER_DISPATCH["DOCUMENT"](item)
      → sfn.startExecution(documentStateMachineArn, {folderIds: ["new-folder-123"], ...})
```

Sub-second latency from DynamoDB write to workflow start.

### Scheduled Sync

EventBridge Scheduler triggers each pipeline daily. The Config Reader Lambda merges static configuration (from CDK props) with dynamic configuration (from DynamoDB) before the pipeline executes. Static + dynamic sources are de-duplicated via `Set`.

## Infrastructure Details

### OpenSearch Serverless Vector Collection

The `VectorSearchCollection` construct provisions:
- An encryption policy (AWS-owned keys)
- A network policy (public access — VPC restriction available via props)
- A data access policy (scoped to the Bedrock service role)
- The collection itself (VECTORSEARCH type, standby replicas enabled)
- A Custom Resource that creates the vector index via a Python Lambda

The index is configured with 1024-dimension FLOAT32 vectors (Amazon Titan Embed Text v2).

### VPC and Private Connectivity

PrivateLink endpoints are provisioned for Git SSH and Git Service Auth when code/context pipelines are enabled. Each endpoint gets a private hosted zone with an A record aliased to the VPC endpoint, enabling DNS resolution within the VPC without public internet traversal.

### Bedrock Knowledge Base

A single Knowledge Base with multiple S3 data sources (one per pipeline). Each data source has independent chunking configuration. The Knowledge Base uses OpenSearch Serverless as its vector store backend, with field mappings for vector, text, and metadata.

## Design Patterns

### Pipeline Registry (eliminates if-else chains)

Pipelines are defined as data in `PIPELINE_REGISTRY`, not as conditional branches. The infrastructure stack iterates over the registry to create buckets, data sources, and grants:

```typescript
const activePipelines = PIPELINE_REGISTRY.filter(p => enabledPipelines.has(p.kind));
const bucketMap = this.createPipelineBuckets(id, activePipelines, accessLogBucket);
```

Adding a fifth pipeline requires adding one entry to the registry — zero changes to existing code paths.

### Workflow Factory (DRY sync-check logic)

Every pipeline ends with the same pattern: trigger sync → wait → check status → loop. Instead of duplicating this across 4 stacks, `buildSyncCheckChain()` and `createScheduledWorkflow()` are reusable factory functions that each workflow stack composes with its own processing chain.

### Command Dispatch (no switch statements)

The Config Stream Processor uses a `TRIGGER_DISPATCH` record to route events:

```typescript
const TRIGGER_DISPATCH: Record<string, TriggerStrategy> = {
  DOCUMENT: triggerDocumentSync,
  CODE: triggerCodeSync,
  CONFLUENCE: triggerConfluenceSync,
};
```

Similarly, the Sync Trigger Lambda dispatches operations via an `OPERATIONS` record. New operations are added by extending the record — no conditionals touched.

### Type-Safe Pipeline Configuration

The `PipelineKind` const enum ensures compile-time safety. You can't pass an invalid pipeline kind to `getBucket()` or `getDataSourceId()` — TypeScript catches it before deployment.

## Operational Characteristics

### Cost Model

At production scale (4 pipelines, daily indexing, ~5000 documents):
- OpenSearch Serverless: ~$175/month (2 OCU minimum × 2 for indexing + search)
- Lambda executions: ~$15/month (several hundred invocations/day)
- Step Functions: ~$5/month (standard workflow pricing)
- S3 storage: ~$5/month (versioned, lifecycle-managed)
- EventBridge Scheduler: ~$0.10/month
- **Total: ~$200/month**

### Failure Modes

| Failure | Impact | Recovery |
|---------|--------|----------|
| Single repo clone failure | That repo skipped, others continue | Next scheduled run retries |
| Document API rate limit | 60s wait + retry (server 429) | Automatic |
| Confluence space timeout | 3-strike abort for that space | Adjust page limits via OFFSET_TIERS |
| Bedrock sync failure | State machine enters FAILED state | Manual re-trigger or next scheduled run |
| DynamoDB stream processing error | Retry up to 3 times (SQS-backed) | DLQ for investigation |

### Monitoring

All Step Functions workflows have `tracingEnabled: true` and `LogLevel.ALL`. Lambda functions write to a shared CloudWatch LogGroup with 1-year retention. S3 access logs are stored in a dedicated bucket with 90-day lifecycle.

## Prerequisites

- AWS CDK v2.170+
- Node.js 20+
- AWS account with permissions for: VPC, Lambda, Step Functions, OpenSearch Serverless, Bedrock, S3, IAM, DynamoDB, EventBridge Scheduler, Secrets Manager

## License

MIT
