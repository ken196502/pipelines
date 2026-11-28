import { PipelineTemplateError } from '../../lib/errors.js';
import { redact } from '../../lib/log/jsonl-logger.js';
import type { GrokPostCandidate } from '../../module/x/grok-search.js';
import type { BatchReadResult, ReadPost, ReaderProvider } from '../../module/x/post-read.js';
import type { FinalizeOutcome, StageContext, StageDefinition } from '../core/types.js';
import type { XcliserpConfig } from './config.js';
import type { XcliserpDeps } from './deps.js';
import { readSeenPosts, recordSeenPosts } from './history.js';

export interface SearchQueryStats {
  query: string;
  candidates: number;
  durationMs: number;
  sessionId: string | null;
  requestId: string | null;
  costUsd: number | null;
}

export interface XcliserpState {
  candidates?: GrokPostCandidate[];
  searchStats?: SearchQueryStats[];
  posts?: ReadPost[];
  failedReads?: BatchReadResult['failed'];
  postsJsonPath?: string;
  postsMarkdownPath?: string;
}

function formatMetrics(post: ReadPost): string {
  const items: string[] = [];
  if (post.metrics.likes !== null) items.push(`likes: ${post.metrics.likes}`);
  if (post.metrics.reposts !== null) items.push(`reposts: ${post.metrics.reposts}`);
  if (post.metrics.replies !== null) items.push(`replies: ${post.metrics.replies}`);
  if (post.metrics.bookmarks !== null) items.push(`bookmarks: ${post.metrics.bookmarks}`);
  if (post.metrics.views !== null) items.push(`views: ${post.metrics.views}`);
  return items.length > 0 ? items.join(' | ') : 'metrics unavailable';
}

/** Formats all fetched posts into a clean Markdown digest artifact. */
export function renderPostsMarkdown(
  posts: readonly ReadPost[],
  failed: BatchReadResult['failed'],
  queries: readonly string[],
): string {
  const lines: string[] = ['# xcliserp Results', ''];
  lines.push(`Queries: ${queries.map((query) => `\`${query}\``).join(', ')}`);
  lines.push(`Read: ${posts.length} | Failed: ${failed.length}`, '');

  for (const [index, post] of posts.entries()) {
    const handle = post.author.screenName ? `@${post.author.screenName}` : post.author.name ?? 'unknown';
    lines.push(`## ${index + 1}. ${handle} — ${post.id}`);
    lines.push(`- URL: ${post.url}`);
    lines.push(`- Provider: ${post.providerUsed} (${post.endpointMode})`);
    if (post.createdAt) lines.push(`- Created: ${post.createdAt}`);
    lines.push(`- Engagement: ${formatMetrics(post)}`);
    lines.push('');
    lines.push(post.fullText);
    lines.push('');

    if (post.media.length > 0) {
      lines.push('### Media');
      for (const item of post.media) {
        lines.push(`- [${item.type}] ${item.url}`);
      }
      lines.push('');
    }
    if (post.replies.length > 0) {
      lines.push('### Replies');
      for (const reply of post.replies) {
        const replyHandle = reply.author ? `@${reply.author}` : 'unknown';
        lines.push(`- **${replyHandle}** (${reply.url}): ${reply.text}`);
      }
      lines.push('');
    }
  }

  if (failed.length > 0) {
    lines.push('## Failed Posts', '');
    for (const item of failed) {
      lines.push(`- ${item.url} (${item.errorCode}): ${item.message}`);
    }
    lines.push('');
  }

  return `${lines.join('\n').trimEnd()}\n`;
}

const preflight: StageDefinition<XcliserpConfig, XcliserpDeps, XcliserpState> = {
  id: 'preflight',
  description: 'Validate config and verify the grok CLI binary without network calls',
  async run(ctx) {
    await ctx.deps.preflight();
    const path = await ctx.run.writeArtifact('config.resolved.json', redact(ctx.config) as object);
    ctx.recordOutput(path);
    return {};
  },
};

const grokSearch: StageDefinition<XcliserpConfig, XcliserpDeps, XcliserpState> = {
  id: 'grok-search',
  description: 'Run headless Grok X search to collect post IDs and URLs',
  async run(ctx) {
    const seen = ctx.config.search.excludeSeenPosts ? new Set(await readSeenPosts(ctx.store)) : new Set<string>();
    const byId = new Map<string, GrokPostCandidate>();
    const searchStats: SearchQueryStats[] = [];

    for (const [index, query] of ctx.config.search.queries.entries()) {
      const result = await ctx.deps.searchWithGrok(query, {
        binary: ctx.config.grok.binary,
        mode: ctx.config.search.mode,
        tool: ctx.config.search.tool,
        maxResults: ctx.config.search.maxResultsPerQuery,
        model: ctx.config.grok.model,
        maxTurns: ctx.config.grok.maxTurns,
        timeoutMs: ctx.config.grok.timeoutMs,
        noMemory: ctx.config.grok.noMemory,
        customPromptTemplate: ctx.config.grok.customPromptTemplate,
        stage: ctx.stageId,
        logger: ctx.log,
        signal: ctx.signal,
      });

      if (ctx.config.logging.saveRawPayloads) {
        const rawPath = await ctx.run.writeArtifact(`raw/grok-search-${index + 1}.json`, result.rawEnvelope);
        ctx.recordOutput(rawPath);
      }

      searchStats.push({
        query,
        candidates: result.candidates.length,
        durationMs: result.durationMs,
        sessionId: result.sessionId,
        requestId: result.requestId,
        costUsd: result.costUsd,
      });

      for (const candidate of result.candidates) {
        if (seen.has(candidate.id)) continue;
        if (!byId.has(candidate.id)) {
          byId.set(candidate.id, candidate);
        }
      }
    }

    const candidates = [...byId.values()];
    const resultsPath = await ctx.run.writeArtifact('search-results.json', { candidates });
    const statsPath = await ctx.run.writeArtifact('search-stats.json', {
      queries: searchStats,
      seenExcluded: seen.size,
      candidates: candidates.length,
    });
    ctx.recordOutput(resultsPath);
    ctx.recordOutput(statsPath);

    if (candidates.length === 0) {
      throw new PipelineTemplateError(
        'XCLISERP_NO_CANDIDATES',
        `Grok search returned no new posts for ${ctx.config.search.queries.length} query(s).`,
        { queries: ctx.config.search.queries, seenExcluded: seen.size },
      );
    }

    return { candidates, searchStats };
  },
};

const postRead: StageDefinition<XcliserpConfig, XcliserpDeps, XcliserpState> = {
  id: 'post-read',
  description: 'Read full post content via FxTwitter with vxTwitter, oEmbed and Jina fallbacks',
  async run(ctx, state) {
    const candidates = state.candidates ?? [];
    if (candidates.length === 0) {
      throw new PipelineTemplateError('XCLISERP_NO_CANDIDATES', 'post-read ran with no candidates.', {});
    }

    const batch = await ctx.deps.readPostsBatch(
      candidates.map((candidate) => ({
        id: candidate.id,
        url: candidate.url,
        author: candidate.author,
      })),
      {
        providers: ctx.config.read.providers,
        endpointMode: ctx.config.read.endpointMode,
        timeoutMs: ctx.config.read.timeoutMs,
        maxRetries: ctx.config.read.maxRetries,
        retryBaseDelayMs: ctx.config.read.retryBaseDelayMs,
        concurrency: ctx.config.read.concurrency,
        endpoints: ctx.deps.endpoints,
        includeRawPayloads: ctx.config.logging.saveRawPayloads,
        stage: ctx.stageId,
        logger: ctx.log,
        signal: ctx.signal,
      },
    );

    const sanitizedPosts: ReadPost[] = [];
    for (const post of batch.posts) {
      if (ctx.config.logging.saveRawPayloads && post.rawPayloads) {
        for (const [provider, payload] of Object.entries(post.rawPayloads)) {
          if (typeof payload !== 'string') continue;
          const ext = provider === 'jina' ? 'md' : 'json';
          const rawPath = await ctx.run.writeArtifact(`raw/post-${post.id}-${provider}.${ext}`, payload);
          ctx.recordOutput(rawPath);
        }
      }
      const { rawPayloads: _omitted, ...cleanPost } = post;
      sanitizedPosts.push(cleanPost);
    }

    const providerCounts: Partial<Record<ReaderProvider, number>> = {};
    for (const post of sanitizedPosts) {
      providerCounts[post.providerUsed] = (providerCounts[post.providerUsed] ?? 0) + 1;
    }

    const postsJsonPath = await ctx.run.writeArtifact('posts.json', {
      endpointMode: ctx.config.read.endpointMode,
      providers: ctx.config.read.providers,
      summary: {
        requested: candidates.length,
        succeeded: sanitizedPosts.length,
        failed: batch.failed.length,
        providerCounts,
      },
      posts: sanitizedPosts,
      failed: batch.failed,
    });
    const postsMarkdownPath = await ctx.run.writeArtifact(
      'posts.md',
      renderPostsMarkdown(sanitizedPosts, batch.failed, ctx.config.search.queries),
    );
    ctx.recordOutput(postsJsonPath);
    ctx.recordOutput(postsMarkdownPath);

    if (sanitizedPosts.length === 0 && ctx.config.read.failOnAllFailed) {
      throw new PipelineTemplateError(
        'XCLISERP_ALL_READS_FAILED',
        `All ${candidates.length} post read(s) failed across providers (${ctx.config.read.providers.join(' -> ')}).`,
        {
          requested: candidates.length,
          providers: ctx.config.read.providers,
          failed: batch.failed.map((item) => ({ id: item.id, errorCode: item.errorCode })),
        },
      );
    }

    if (ctx.config.search.excludeSeenPosts && sanitizedPosts.length > 0) {
      await recordSeenPosts(
        ctx.store,
        sanitizedPosts.map((post) => post.id),
      );
    }

    return {
      posts: sanitizedPosts,
      failedReads: batch.failed,
      postsJsonPath,
      postsMarkdownPath,
    };
  },
};

export const xcliserpStages: readonly StageDefinition<XcliserpConfig, XcliserpDeps, XcliserpState>[] = [
  preflight,
  grokSearch,
  postRead,
];

/** Records final run telemetry in run.json. */
export async function finalizeXcliserp(
  ctx: StageContext<XcliserpConfig, XcliserpDeps>,
  state: XcliserpState,
  outcome: FinalizeOutcome,
): Promise<void> {
  const posts = state.posts ?? [];
  const providerCounts: Partial<Record<ReaderProvider, number>> = {};
  for (const post of posts) {
    providerCounts[post.providerUsed] = (providerCounts[post.providerUsed] ?? 0) + 1;
  }

  await ctx.run.updateManifest({
    result: {
      outcome: outcome.status,
      queries: ctx.config.search.queries,
      candidatesCount: state.candidates?.length ?? 0,
      readCount: posts.length,
      failedCount: state.failedReads?.length ?? 0,
      providerCounts,
      postsJsonPath: state.postsJsonPath ?? null,
      postsMarkdownPath: state.postsMarkdownPath ?? null,
    },
  });
}
