import { GithubApiError } from '../githubService';
import { ghGraphql, ghListAll, isMissingAccess } from './githubClient';

type Row = Record<string, unknown>;

/**
 * Comments, reviews, and commits read for a whole repository at a time. Asking
 * per issue and pull request took 2 to 4 requests each, which for a large org
 * is many times GitHub's hourly quota.
 */

/** Keep who wrote it and drop the 15 or so API URLs GitHub repeats on every row. */
function slimUser(row: Row): Row {
  const user = row.user as Row | null | undefined;
  if (!user) return row;
  return { ...row, user: { login: user.login, id: user.id, type: user.type } };
}

/** Group a repository-wide comment list by the issue or pull request number in `urlField`. */
export async function commentsByNumber(
  token: string,
  path: string,
  urlField: 'issue_url' | 'pull_request_url',
  onPage?: (page: number) => void,
): Promise<Map<number, Row[]>> {
  const grouped = new Map<number, Row[]>();
  let rows: Row[];
  try {
    // Oldest first, so comments added while paging do not shift the pages.
    rows = await ghListAll<Row>(token, `${path}?sort=created&direction=asc`, undefined, onPage);
  } catch (err) {
    if (isMissingAccess(err)) return grouped;
    throw err;
  }
  for (const row of rows) {
    const number = Number(
      String(row[urlField] ?? '')
        .split('/')
        .pop(),
    );
    if (!Number.isInteger(number) || number <= 0) continue;
    const list = grouped.get(number);
    if (list) list.push(slimUser(row));
    else grouped.set(number, [slimUser(row)]);
  }
  return grouped;
}

interface Actor {
  __typename: string;
  login: string;
}
interface GitActor {
  name: string | null;
  email: string | null;
  user: { login: string } | null;
}
interface PullNode {
  number: number;
  reviews: {
    pageInfo: { hasNextPage: boolean };
    nodes: {
      fullDatabaseId: string | null;
      body: string;
      state: string;
      submittedAt: string | null;
      url: string;
      author: Actor | null;
      commit: { oid: string } | null;
    }[];
  };
  commits: {
    pageInfo: { hasNextPage: boolean };
    nodes: {
      commit: {
        oid: string;
        message: string;
        url: string;
        authoredDate: string;
        committedDate: string;
        author: GitActor | null;
        committer: GitActor | null;
      };
    }[];
  };
}

const PULLS_QUERY = `query($o:String!,$n:String!,$first:Int!,$after:String){ repository(owner:$o,name:$n){
  pullRequests(first:$first,after:$after,orderBy:{field:CREATED_AT,direction:ASC}){
    pageInfo{ hasNextPage endCursor }
    nodes{ number
      reviews(first:100){ pageInfo{ hasNextPage } nodes{ fullDatabaseId body state submittedAt url
        author{ __typename login } commit{ oid } } }
      commits(first:100){ pageInfo{ hasNextPage } nodes{ commit{ oid message url authoredDate committedDate
        author{ name email user{ login } } committer{ name email user{ login } } } } } } } } }`;

export interface PullDetails {
  reviews: Row[];
  commits: Row[];
}

/** Same field names as the REST replies that earlier versions saved. */
function toRest(node: PullNode): PullDetails {
  return {
    reviews: node.reviews.nodes.map((review) => ({
      id: review.fullDatabaseId ? Number(review.fullDatabaseId) : null,
      user: review.author && {
        login: `${review.author.login}${review.author.__typename === 'Bot' ? '[bot]' : ''}`,
        type: review.author.__typename,
      },
      body: review.body,
      state: review.state,
      html_url: review.url,
      submitted_at: review.submittedAt,
      created_at: review.submittedAt,
      commit_id: review.commit?.oid ?? null,
    })),
    commits: node.commits.nodes.map(({ commit }) => ({
      sha: commit.oid,
      html_url: commit.url,
      author: commit.author?.user ?? null,
      committer: commit.committer?.user ?? null,
      commit: {
        message: commit.message,
        author: {
          name: commit.author?.name ?? null,
          email: commit.author?.email ?? null,
          date: commit.authoredDate,
        },
        committer: {
          name: commit.committer?.name ?? null,
          email: commit.committer?.email ?? null,
          date: commit.committedDate,
        },
      },
    })),
  };
}

/**
 * Reviews and commits by pull request number. A pull request with more than
 * 100 of either is left out, and the caller reads that one over REST.
 */
export async function pullDetailsByNumber(
  token: string,
  owner: string,
  repo: string,
  onProgress?: (done: number) => void,
): Promise<Map<number, PullDetails>> {
  const details = new Map<number, PullDetails>();
  let after: string | null = null;
  let first = 50;
  let done = 0;
  for (;;) {
    let page: { pageInfo: { hasNextPage: boolean; endCursor: string | null }; nodes: PullNode[] };
    try {
      const data: { repository: { pullRequests: typeof page } | null } = await ghGraphql(
        token,
        PULLS_QUERY,
        { o: owner, n: repo, first, after },
      );
      if (!data.repository) return details;
      page = data.repository.pullRequests;
    } catch (err) {
      // GitHub gives up on a query that takes about 10 seconds. Ask for less at a time.
      if (err instanceof GithubApiError && err.status >= 500 && first > 5) {
        first = Math.max(5, Math.floor(first / 3));
        continue;
      }
      throw err;
    }
    for (const node of page.nodes) {
      if (node.reviews.pageInfo.hasNextPage || node.commits.pageInfo.hasNextPage) continue;
      details.set(node.number, toRest(node));
    }
    done += page.nodes.length;
    onProgress?.(done);
    if (!page.pageInfo.hasNextPage) return details;
    after = page.pageInfo.endCursor;
  }
}
