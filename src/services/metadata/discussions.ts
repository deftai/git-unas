import { ghGraphql, SleepFn } from './githubClient';

/**
 * Discussions: categories, every discussion with its comments and replies,
 * the accepted answer, and labels. Backup only. Discussion numbers share the
 * sequence with issues and pull requests, so the restore's numbered plan
 * labels those gaps as discussions instead of deleted issues.
 */

export interface SavedReply {
  author: string;
  createdAt: string;
  body: string;
}

export interface SavedDiscussionComment extends SavedReply {
  isAnswer: boolean;
  replies: SavedReply[];
}

export interface SavedDiscussion {
  number: number;
  title: string;
  body: string;
  author: string;
  createdAt: string;
  url: string;
  closed: boolean;
  category: string;
  labels: string[];
  comments: SavedDiscussionComment[];
}

export interface SavedDiscussions {
  enabled: boolean;
  categories: {
    name: string;
    slug: string;
    emoji: string;
    description: string;
    isAnswerable: boolean;
  }[];
  discussions: SavedDiscussion[];
}

interface PageInfo {
  hasNextPage: boolean;
  endCursor: string | null;
}

type Raw = Record<string, unknown>;

function rec(value: unknown): Raw {
  return value && typeof value === 'object' ? (value as Raw) : {};
}

function str(value: unknown): string {
  return typeof value === 'string' ? value : '';
}

const REPLY = 'body createdAt author{ login }';
const COMMENT = `${REPLY} isAnswer replies(first:100){ totalCount nodes{ ${REPLY} } }`;

const DISCUSSIONS_QUERY = `query($owner:String!,$name:String!,$after:String){
  repository(owner:$owner,name:$name){
    hasDiscussionsEnabled
    discussionCategories(first:100){ nodes{ name slug emoji description isAnswerable } }
    discussions(first:25,after:$after,orderBy:{field:CREATED_AT,direction:ASC}){
      pageInfo{ hasNextPage endCursor }
      nodes{
        id number title body createdAt url closed
        author{ login }
        category{ name }
        labels(first:50){ nodes{ name } }
        comments(first:100){ pageInfo{ hasNextPage endCursor } nodes{ ${COMMENT} } }
      }
    }
  }
}`;

const MORE_COMMENTS_QUERY = `query($id:ID!,$after:String){
  node(id:$id){ ... on Discussion{
    comments(first:100,after:$after){ pageInfo{ hasNextPage endCursor } nodes{ ${COMMENT} } }
  } }
}`;

function reply(raw: Raw): SavedReply {
  return { author: str(rec(raw.author).login), createdAt: str(raw.createdAt), body: str(raw.body) };
}

function comment(raw: Raw): SavedDiscussionComment {
  const replies = rec(raw.replies);
  return {
    ...reply(raw),
    isAnswer: raw.isAnswer === true,
    replies: (Array.isArray(replies.nodes) ? replies.nodes : []).map((r) => reply(rec(r))),
  };
}

export async function backupDiscussions(
  token: string,
  owner: string,
  repo: string,
  sleep?: SleepFn,
): Promise<SavedDiscussions> {
  const out: SavedDiscussions = { enabled: false, categories: [], discussions: [] };
  let after: string | null = null;
  for (;;) {
    const data: { repository?: Raw | null } = await ghGraphql(
      token,
      DISCUSSIONS_QUERY,
      { owner, name: repo, after },
      sleep,
    );
    const repository = rec(data.repository);
    out.enabled = repository.hasDiscussionsEnabled === true;
    if (!out.enabled) return out;
    if (!after) {
      const cats = rec(repository.discussionCategories).nodes;
      out.categories = (Array.isArray(cats) ? cats : []).map((c) => {
        const r = rec(c);
        return {
          name: str(r.name),
          slug: str(r.slug),
          emoji: str(r.emoji),
          description: str(r.description),
          isAnswerable: r.isAnswerable === true,
        };
      });
    }
    const page = rec(repository.discussions);
    const nodes = Array.isArray(page.nodes) ? page.nodes.map(rec) : [];
    for (const node of nodes) {
      const commentsRaw = rec(node.comments);
      const comments = (Array.isArray(commentsRaw.nodes) ? commentsRaw.nodes : []).map((c) =>
        comment(rec(c)),
      );
      let info = commentsRaw.pageInfo as PageInfo | undefined;
      while (info?.hasNextPage && info.endCursor) {
        const more: { node?: { comments?: { pageInfo: PageInfo; nodes: unknown[] } } } =
          await ghGraphql(
            token,
            MORE_COMMENTS_QUERY,
            { id: node.id, after: info.endCursor },
            sleep,
          );
        const next = more.node?.comments;
        if (!next) break;
        comments.push(...next.nodes.map((c) => comment(rec(c))));
        info = next.pageInfo;
      }
      const labels = rec(node.labels).nodes;
      out.discussions.push({
        number: Number(node.number),
        title: str(node.title),
        body: str(node.body),
        author: str(rec(node.author).login),
        createdAt: str(node.createdAt),
        url: str(node.url),
        closed: node.closed === true,
        category: str(rec(node.category).name),
        labels: (Array.isArray(labels) ? labels : []).map((l) => str(rec(l).name)).filter(Boolean),
        comments,
      });
    }
    const pageInfo = page.pageInfo as PageInfo | undefined;
    if (!pageInfo?.hasNextPage || !pageInfo.endCursor) break;
    after = pageInfo.endCursor;
  }
  return out;
}
