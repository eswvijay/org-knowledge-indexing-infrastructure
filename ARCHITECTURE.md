# Architecture

## System Overview

```mermaid
graph TB
    subgraph Sources["Content Sources"]
        GIT[Git Repositories]
        DOC[Document Platform]
        CONF[Confluence Wikis]
        CTX[Context Packages]
    end

    subgraph Triggers["Trigger Layer"]
        SCHED[EventBridge Scheduler<br/>Daily cron per pipeline]
        DDB_STREAM[DynamoDB Stream<br/>Immediate on config change]
    end

    subgraph Orchestration["Step Functions Workflows"]
        CODE_WF[Code Indexing<br/>Pipeline Proc → Map Repo Proc → Sync]
        DOC_WF[Document Indexing<br/>Finder → Map Convert → Sync]
        CONF_WF[Confluence Indexing<br/>Crawler → Sync]
        CTX_WF[Context Indexing<br/>Repo Proc → Sync]
    end

    subgraph Processing["Lambda Processing Layer"]
        PIPE_PROC[Pipeline Processor<br/>Extract packages from CI/CD]
        REPO_PROC[Repository Processor<br/>Git clone → bundle → S3]
        DOC_FIND[Document Finder<br/>Bulk folder traversal]
        DOC_CONV[Document Converter<br/>HTML → Markdown via TurndownService]
        CONF_CRAWL[Confluence Crawler<br/>REST API + adaptive pagination]
        SYNC[Sync Trigger<br/>Start/check Bedrock ingestion]
        CFG_READ[Config Reader<br/>Merge static + DynamoDB config]
        CFG_STREAM[Config Stream Proc<br/>Dispatch to workflows]
    end

    subgraph Storage["Storage Layer"]
        S3_CODE[S3 Code Bucket]
        S3_DOC[S3 Document Bucket]
        S3_CONF[S3 Confluence Bucket]
        S3_CTX[S3 Context Bucket]
    end

    subgraph VectorStore["Vector Search"]
        KB[Bedrock Knowledge Base]
        OSS[OpenSearch Serverless<br/>1024-dim FLOAT32 vectors]
    end

    subgraph Config["Dynamic Config"]
        DDB[DynamoDB<br/>IndexingConfig Table]
    end

    SCHED --> CODE_WF & DOC_WF & CONF_WF & CTX_WF
    DDB --> DDB_STREAM --> CFG_STREAM --> CODE_WF & DOC_WF & CONF_WF

    CODE_WF --> PIPE_PROC --> REPO_PROC
    DOC_WF --> DOC_FIND --> DOC_CONV
    CONF_WF --> CONF_CRAWL
    CTX_WF --> REPO_PROC

    REPO_PROC --> S3_CODE & S3_CTX
    DOC_CONV --> S3_DOC
    CONF_CRAWL --> S3_CONF

    CODE_WF & DOC_WF & CONF_WF & CTX_WF --> SYNC
    SYNC --> KB --> OSS

    GIT -.-> REPO_PROC
    DOC -.-> DOC_FIND
    CONF -.-> CONF_CRAWL
    CTX -.-> REPO_PROC
```

## Code Indexing Workflow (Step Functions)

```mermaid
stateDiagram-v2
    [*] --> ExtractPackages: Pipeline names + package names
    ExtractPackages --> ProcessAllPackages: {packages: [...]}
    
    state ProcessAllPackages {
        [*] --> ProcessPackage
        ProcessPackage --> PackageOk: Success
        ProcessPackage --> PackageOk: Catch (failure isolated)
    }
    
    ProcessAllPackages --> TriggerSync
    TriggerSync --> CheckStatus
    
    state SyncLoop {
        CheckStatus --> Done: COMPLETE
        CheckStatus --> Failed: FAILED
        CheckStatus --> WaitForSync: IN_PROGRESS
        WaitForSync --> CheckStatus: 5 min
    }
```

## Document Indexing Workflow

```mermaid
stateDiagram-v2
    [*] --> FindDocuments: folder IDs + API secret
    FindDocuments --> WaitAfterFind: {threadChunks: [{threadIds: [...]}, ...]}
    WaitAfterFind --> ProcessChunks
    
    state ProcessChunks {
        [*] --> ConvertToMarkdown: chunk of 450 thread IDs
        ConvertToMarkdown --> WaitAfterConversion
        WaitAfterConversion --> [*]: 1 hour cooldown
    }
    
    ProcessChunks --> TriggerSync
    TriggerSync --> SyncStatusLoop
    
    state SyncStatusLoop {
        CheckStatus --> Done: COMPLETE
        CheckStatus --> Failed: FAILED  
        CheckStatus --> Wait5Min: IN_PROGRESS
        Wait5Min --> CheckStatus
    }
```

## Confluence Adaptive Pagination

```mermaid
graph LR
    subgraph "Offset-Based Page Size Selection"
        A["offset < 5,000<br/>limit = 200"] --> B["5,000 ≤ offset < 10,000<br/>limit = 100"]
        B --> C["10,000 ≤ offset < 100,000<br/>limit = 50"]
        C --> D["offset ≥ 100,000<br/>limit = 25"]
    end
    
    subgraph "Resilience"
        R1[Exponential Backoff<br/>10s → 20s → 40s → 80s → 120s]
        R2[Token Refresh<br/>Every 3600s]
        R3[Abort After<br/>3 Consecutive Failures]
    end
```

## Infrastructure Stack Composition

```mermaid
graph TD
    subgraph InfraStack["Infrastructure Stack"]
        VPC[VPC + Subnets]
        PL1[PrivateLink: Git Auth]
        PL2[PrivateLink: Git SSH]
        
        subgraph Buckets["S3 Buckets (per pipeline)"]
            B1[code-source]
            B2[doc-source]
            B3[confluence-source]
            B4[context-source]
            BA[access-logs]
        end
        
        subgraph Vector["Vector Search"]
            OSS_COL[OSS Collection<br/>VECTORSEARCH + standby]
            OSS_ENC[Encryption Policy]
            OSS_NET[Network Policy]
            OSS_ACC[Access Policy]
            OSS_IDX[Vector Index<br/>Custom Resource]
            BKB[Bedrock Knowledge Base]
            DS1[Code Data Source]
            DS2[Doc Data Source]
            DS3[Confluence Data Source]
            DS4[Context Data Source]
        end
        
        ROLE[Bedrock Service Role]
        SECRET[Document API Secret]
        DDB[DynamoDB Config Table<br/>Stream: NEW_AND_OLD_IMAGES]
        LOG[CloudWatch LogGroup<br/>1 year retention]
    end
    
    VPC --> PL1 & PL2
    OSS_ENC & OSS_NET & OSS_ACC --> OSS_COL --> OSS_IDX --> BKB
    B1 --> DS1 --> BKB
    B2 --> DS2 --> BKB
    B3 --> DS3 --> BKB
    B4 --> DS4 --> BKB
    ROLE --> BKB
    ROLE --> B1 & B2 & B3 & B4
```

## Event-Driven Config Update Flow

```mermaid
sequenceDiagram
    participant User
    participant DDB as DynamoDB
    participant Stream as DDB Stream
    participant Proc as Config Stream Processor
    participant SFN as Step Functions
    participant Lambda as Pipeline Lambda
    participant S3
    participant KB as Bedrock KB

    User->>DDB: PutItem(DOCUMENT, folder-789, enabled=true)
    DDB->>Stream: INSERT event
    Stream->>Proc: DynamoDB record
    Proc->>Proc: TRIGGER_DISPATCH["DOCUMENT"]
    Proc->>SFN: StartExecution(document-indexing, {folderIds: ["folder-789"]})
    SFN->>Lambda: Document Finder
    Lambda->>Lambda: Discover threads
    SFN->>Lambda: Document Converter
    Lambda->>S3: Upload markdown
    SFN->>Lambda: Sync Trigger
    Lambda->>KB: StartIngestionJob
    KB->>KB: Embed + Index
    
    Note over User,KB: Sub-second from DDB write to workflow start
```

## Security Architecture

```mermaid
graph TB
    subgraph "IAM Boundary"
        BEDROCK_ROLE["Bedrock Service Role<br/>• S3 Read (all buckets)<br/>• AOSS APIAccessAll<br/>• Bedrock InvokeModel + Rerank + Retrieve"]
        LAMBDA_ROLES["Lambda Execution Roles<br/>• VPC Access<br/>• S3 Read/Write (scoped)<br/>• Bedrock Ingestion<br/>• Secrets Manager Read<br/>• DynamoDB Read/Stream"]
        SFN_ROLE["Step Functions Role<br/>• Lambda Invoke (scoped to functions)"]
        SCHED_ROLE["Scheduler Role<br/>• states:StartExecution (scoped to SM)"]
    end
    
    subgraph "Network"
        VPC_EP["VPC Endpoints<br/>Private DNS resolution"]
        SG["Security Groups<br/>Port-scoped ingress"]
        PHZ["Private Hosted Zones<br/>Internal DNS"]
    end
    
    subgraph "Encryption"
        S3_ENC["S3: SSE-S3"]
        OSS_ENC["OpenSearch: AWS-owned keys"]
        DDB_ENC["DynamoDB: AWS-owned keys"]
        SECRET_ENC["Secrets Manager: KMS"]
    end
```
