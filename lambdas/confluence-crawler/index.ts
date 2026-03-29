import { S3 } from "@aws-sdk/client-s3";
import { SecretsManagerClient, GetSecretValueCommand } from "@aws-sdk/client-secrets-manager";

const CONFLUENCE_URL = process.env.CONFLUENCE_URL ?? "https://wiki.example.com/confluence";
const S3_PREFIX = process.env.S3_PREFIX ?? "confluence-docs/";

interface CrawlerInput {
  spaceKeys: string[];
  bucketName: string;
  dateFilter?: string;
}

interface CrawlerOutput {
  totalPages: number;
  spaces: Array<{ key: string; pages: number }>;
}

interface ConfluencePage {
  id: string;
  title: string;
  body?: { storage?: { value?: string } };
  version?: { when?: string; by?: { displayName?: string } };
  history?: { createdDate?: string };
}

const OFFSET_TIERS: Array<[number, number]> = [
  [100_000, 25],
  [10_000, 50],
  [5_000, 100],
  [0, 200],
];

const selectPageLimit = (offset: number): number => {
  const tier = OFFSET_TIERS.find(([threshold]) => offset >= threshold);
  return tier?.[1] ?? 200;
};

const withRetry = async <T>(fn: () => Promise<T>, maxAttempts: number = 5): Promise<T> => {
  for (let attempt = 0; attempt < maxAttempts; attempt++) {
    try {
      return await fn();
    } catch (error) {
      const backoff = Math.min(10 * 2 ** attempt, 120) * 1000;
      const isLastAttempt = attempt === maxAttempts - 1;
      if (isLastAttempt) throw error;
      console.warn(`Retry ${attempt + 1}/${maxAttempts}, backoff ${backoff}ms: ${error}`);
      await new Promise((r) => setTimeout(r, backoff));
    }
  }
  throw new Error("Unreachable");
};

class ConfluenceClient {
  constructor(private token: string) {}

  async fetchPages(spaceKey: string, start: number, limit: number): Promise<{ results: ConfluencePage[]; hasNext: boolean }> {
    const url = `${CONFLUENCE_URL}/rest/api/content?spaceKey=${spaceKey}&start=${start}&limit=${limit}&expand=body.storage,version,history`;
    const timeout = start >= 10_000 ? 300_000 : 120_000;

    return withRetry(async () => {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), timeout);

      try {
        const response = await fetch(url, {
          headers: { Authorization: `Bearer ${this.token}` },
          signal: controller.signal,
        });
        if (!response.ok) throw new Error(`API ${response.status}`);
        const data = await response.json() as { results: ConfluencePage[]; _links?: { next?: string } };
        return { results: data.results ?? [], hasNext: !!data._links?.next };
      } finally {
        clearTimeout(timer);
      }
    });
  }
}

class HtmlToMarkdown {
  convert(html: string): string {
    const cleaned = html
      .replace(/<h([1-6])[^>]*>(.*?)<\/h\1>/gi, (_, level, content) => `\n\n${"#".repeat(Number(level))} ${this.stripTags(content)}\n\n`)
      .replace(/<p[^>]*>(.*?)<\/p>/gi, (_, content) => `\n\n${this.stripTags(content)}\n`)
      .replace(/<br\s*\/?>/gi, "\n")
      .replace(/<strong[^>]*>(.*?)<\/strong>/gi, "**$1**")
      .replace(/<b[^>]*>(.*?)<\/b>/gi, "**$1**")
      .replace(/<em[^>]*>(.*?)<\/em>/gi, "*$1*")
      .replace(/<i[^>]*>(.*?)<\/i>/gi, "*$1*")
      .replace(/<code[^>]*>(.*?)<\/code>/gi, "`$1`")
      .replace(/<pre[^>]*>(.*?)<\/pre>/gis, "\n```\n$1\n```\n")
      .replace(/<a[^>]+href="([^"]*)"[^>]*>(.*?)<\/a>/gi, "[$2]($1)")
      .replace(/<li[^>]*>(.*?)<\/li>/gi, "\n- $1")
      .replace(/<(?:ul|ol)[^>]*>/gi, "\n")
      .replace(/<\/(?:ul|ol)>/gi, "\n")
      .replace(/<hr\s*\/?>/gi, "\n\n---\n\n")
      .replace(/<blockquote[^>]*>(.*?)<\/blockquote>/gis, "\n> $1\n")
      .replace(/<[^>]+>/g, "")
      .replace(/&amp;/g, "&")
      .replace(/&lt;/g, "<")
      .replace(/&gt;/g, ">")
      .replace(/&quot;/g, '"')
      .replace(/&nbsp;/g, " ")
      .replace(/\n{4,}/g, "\n\n\n");

    return cleaned.trim() + "\n";
  }

  private stripTags(html: string): string {
    return html.replace(/<[^>]+>/g, "");
  }
}

const sanitizeFilename = (title: string): string =>
  title.replace(/[^a-zA-Z0-9_-]/g, "_").substring(0, 100);

export const handler = async (input: CrawlerInput): Promise<CrawlerOutput> => {
  const { spaceKeys, bucketName, dateFilter = "2025-01-01" } = input;
  console.log(`Crawling ${spaceKeys.length} spaces → s3://${bucketName}/${S3_PREFIX}`);

  const secretArn = process.env.CONFLUENCE_SECRET_ARN;
  if (!secretArn) throw new Error("CONFLUENCE_SECRET_ARN required");

  const sm = new SecretsManagerClient({});
  const secret = await sm.send(new GetSecretValueCommand({ SecretId: secretArn }));
  const creds = JSON.parse(secret.SecretString ?? "{}");

  const tokenResponse = await fetch(process.env.AUTH_TOKEN_URL ?? "https://auth.example.com/token", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ username: creds.username, password: creds.password, service: "Confluence" }),
  });
  const { access_token: token } = (await tokenResponse.json()) as { access_token: string };

  const client = new ConfluenceClient(token);
  const converter = new HtmlToMarkdown();
  const s3 = new S3({});
  const spaceResults: Array<{ key: string; pages: number }> = [];

  for (const spaceKey of spaceKeys) {
    let start = 0;
    let pagesUploaded = 0;
    let consecutiveFailures = 0;

    while (consecutiveFailures < 3) {
      const limit = selectPageLimit(start);

      let data: { results: ConfluencePage[]; hasNext: boolean };
      try {
        data = await client.fetchPages(spaceKey, start, limit);
        consecutiveFailures = 0;
      } catch (error) {
        consecutiveFailures++;
        console.error(`Error in ${spaceKey} at offset ${start}: ${error}`);
        start += limit;
        continue;
      }

      if (!data.results.length) break;

      for (const page of data.results) {
        const html = page.body?.storage?.value;
        if (!html) continue;

        const modified = page.version?.when?.substring(0, 10) ?? "";
        const created = page.history?.createdDate?.substring(0, 10) ?? "";
        const latestDate = modified || created;
        if (latestDate && latestDate < dateFilter) continue;

        const markdown = converter.convert(html);
        if (markdown.length < 50) continue;

        const header = `# ${page.title}\n\nSource: Confluence - Space: ${spaceKey}\nCreated: ${created}\nModified: ${modified}\nAuthor: ${page.version?.by?.displayName ?? "Unknown"}\n\n---\n\n`;

        await s3.putObject({
          Bucket: bucketName,
          Key: `${S3_PREFIX}${spaceKey}/${sanitizeFilename(page.title)}_${page.id}.md`,
          Body: header + markdown,
          ContentType: "text/markdown",
          Metadata: { source: "confluence-crawler", timestamp: new Date().toISOString() },
        });
        pagesUploaded++;
      }

      await new Promise((r) => setTimeout(r, 300));
      start += limit;
      if (!data.hasNext) break;

      console.log(`${spaceKey}: ${pagesUploaded} pages (offset ${start})`);
    }

    spaceResults.push({ key: spaceKey, pages: pagesUploaded });
    console.log(`${spaceKey}: ${pagesUploaded} total pages uploaded`);
  }

  const totalPages = spaceResults.reduce((sum, s) => sum + s.pages, 0);
  console.log(`Complete: ${totalPages} pages across ${spaceKeys.length} spaces`);

  return { totalPages, spaces: spaceResults };
};
