import { ghGraphql, SleepFn } from './githubClient';

/**
 * Projects (v2).
 *
 * Two scopes share this code:
 * - per repository: projects linked to one repository (`repository.projectsV2`),
 *   used for single-repo entries and for user-owned projects in org runs;
 * - per organization: every project the org owns (`organization.projectsV2`),
 *   linked or not, written once per org run (see orgProjects.ts).
 *
 * Backup keeps each project's custom fields, Status options, views (layout,
 * filter, visible fields, and the sort and group-by names GitHub reports),
 * status updates, linked repositories, and every item with its content
 * reference and field values.
 *
 * Restore recreates the project, links repositories, recreates custom fields
 * and Status options, adds items through a caller-supplied resolver, sets
 * field values, archives archived items, recreates views and status updates,
 * and closes closed projects.
 *
 * A classic token needs `read:project` to back up and `project` to restore.
 * A fine-grained token needs Organization → Projects (read / write).
 */

export interface SavedProjectField {
  name: string;
  dataType: string;
  /** Org-level issue field surfaced in the project. It belongs to the org, not the project. */
  issueField?: boolean;
  options?: { name: string; color: string; description: string }[];
  iteration?: {
    startDay: number | null;
    duration: number | null;
    iterations: { title: string; startDate: string; duration: number }[];
    completedIterations: { title: string; startDate: string; duration: number }[];
  };
}

export type SavedItemContent =
  | { kind: 'Issue' | 'PullRequest'; number: number; title: string; url: string; repo: string }
  | { kind: 'DraftIssue'; title: string; body: string };

export interface SavedItemValue {
  field: string;
  kind: 'text' | 'number' | 'date' | 'singleSelect' | 'multiSelect' | 'iteration';
  value: string | number | string[];
}

export interface SavedProjectItem {
  type: string;
  archived: boolean;
  content: SavedItemContent | null;
  values: SavedItemValue[];
}

export interface SavedProjectView {
  number: number;
  name: string;
  layout: string;
  filter: string | null;
  visibleFields: string[];
  sortBy: string[];
  groupBy: string[];
  verticalGroupBy: string[];
}

export interface SavedStatusUpdate {
  status: string | null;
  body: string;
  startDate: string | null;
  targetDate: string | null;
  createdAt: string;
  author: string;
}

export interface SavedProject {
  id: string;
  number: number;
  title: string;
  shortDescription: string | null;
  readme: string | null;
  closed: boolean;
  public: boolean;
  url: string;
  owner: { type: string; login: string };
  /** `owner/name` of each repository the project is linked to. */
  linkedRepos: string[];
  fields: SavedProjectField[];
  views: SavedProjectView[];
  statusUpdates: SavedStatusUpdate[];
  items: SavedProjectItem[];
}

interface PageInfo {
  hasNextPage: boolean;
  endCursor: string | null;
}

const FIELD_NAME = 'field{ ... on ProjectV2FieldCommon{ name } }';
const COMMON_NAME = '... on ProjectV2FieldCommon{ name }';

const REPO_SELECTION = 'nameWithOwner';
const FIELD_SELECTION = `
  __typename
  ... on ProjectV2FieldCommon{ name dataType }
  ... on ProjectV2SingleSelectField{ options{ name color description } }
  ... on ProjectV2MultiSelectField{ isIssueField multiSelectOptions{ name color description } }
  ... on ProjectV2IterationField{ configuration{
    startDay duration
    iterations{ title startDate duration }
    completedIterations{ title startDate duration }
  } }`;
// A view shows at most every project field (GitHub allows 50), and sort and
// group-by hold a handful, so the nested limits below cover a full view.
const VIEW_SELECTION = `
  number name layout filter
  fields(first:100){ nodes{ ${COMMON_NAME} } }
  sortByFields(first:50){ nodes{ direction ${FIELD_NAME} } }
  groupByFields(first:50){ nodes{ ${COMMON_NAME} } }
  verticalGroupByFields(first:50){ nodes{ ${COMMON_NAME} } }`;
const STATUS_SELECTION = 'status body startDate targetDate createdAt creator{ login }';
const PAGE = 'pageInfo{ hasNextPage endCursor }';

const PROJECT_NODE = `
  id number title shortDescription readme closed public url
  owner{ __typename ... on Organization{ login } ... on User{ login } }
  repositories(first:100){ ${PAGE} nodes{ ${REPO_SELECTION} } }
  fields(first:100){ ${PAGE} nodes{ ${FIELD_SELECTION} } }
  views(first:50){ ${PAGE} nodes{ ${VIEW_SELECTION} } }
  statusUpdates(first:100){ ${PAGE} nodes{ ${STATUS_SELECTION} } }
`;

/** Follow-up pages of one project connection, for projects past the first page. */
export function connectionPageQuery(connection: string, selection: string): string {
  return `query($id:ID!,$after:String){ node(id:$id){ ... on ProjectV2{
    ${connection}(first:100,after:$after){ ${PAGE} nodes{ ${selection} } }
  } } }`;
}

async function allNodes(
  token: string,
  projectId: string,
  connection: string,
  selection: string,
  first: unknown,
  sleep?: SleepFn,
): Promise<Raw[]> {
  const nodes = nodesOf(first);
  let info = rec(rec(first).pageInfo) as Partial<PageInfo>;
  while (info.hasNextPage && info.endCursor) {
    const data: { node?: Raw } = await ghGraphql(
      token,
      connectionPageQuery(connection, selection),
      { id: projectId, after: info.endCursor },
      sleep,
    );
    const page = rec(rec(data.node)[connection]);
    nodes.push(...nodesOf(page));
    info = rec(page.pageInfo) as Partial<PageInfo>;
  }
  return nodes;
}

export const PROJECTS_QUERY = `query($owner:String!,$name:String!,$after:String){
  repository(owner:$owner,name:$name){
    projectsV2(first:10,after:$after){
      pageInfo{ hasNextPage endCursor }
      nodes{ ${PROJECT_NODE} }
    }
  }
}`;

export const ORG_PROJECTS_QUERY = `query($owner:String!,$after:String){
  organization(login:$owner){
    projectsV2(first:10,after:$after){
      pageInfo{ hasNextPage endCursor }
      nodes{ ${PROJECT_NODE} }
    }
  }
}`;

export const ITEMS_QUERY = `query($id:ID!,$after:String){
  node(id:$id){ ... on ProjectV2{
    items(first:100,after:$after){
      pageInfo{ hasNextPage endCursor }
      nodes{
        type isArchived
        content{
          __typename
          ... on Issue{ number title url repository{ nameWithOwner } }
          ... on PullRequest{ number title url repository{ nameWithOwner } }
          ... on DraftIssue{ title body }
        }
        fieldValues(first:50){ nodes{
          __typename
          ... on ProjectV2ItemFieldTextValue{ text ${FIELD_NAME} }
          ... on ProjectV2ItemFieldNumberValue{ number ${FIELD_NAME} }
          ... on ProjectV2ItemFieldDateValue{ date ${FIELD_NAME} }
          ... on ProjectV2ItemFieldSingleSelectValue{ name ${FIELD_NAME} }
          ... on ProjectV2ItemFieldIterationValue{ title ${FIELD_NAME} }
          ... on ProjectV2ItemFieldMultiSelectValue{ options{ name } ${FIELD_NAME} }
        } }
      }
    }
  } }
}`;

type Raw = Record<string, unknown>;

function rec(value: unknown): Raw {
  return value && typeof value === 'object' ? (value as Raw) : {};
}

function str(value: unknown): string {
  return typeof value === 'string' ? value : '';
}

function nodesOf(value: unknown): Raw[] {
  const nodes = rec(value).nodes;
  return Array.isArray(nodes) ? nodes.filter((n) => n && typeof n === 'object').map(rec) : [];
}

function namesOf(value: unknown): string[] {
  return nodesOf(value)
    .map((n) => str(n.name))
    .filter(Boolean);
}

function fieldOf(raw: Raw): SavedProjectField | null {
  const name = str(raw.name);
  const dataType = str(raw.dataType);
  if (!name || !dataType) return null;
  const field: SavedProjectField = { name, dataType };
  if (raw.isIssueField === true) field.issueField = true;
  const options = Array.isArray(raw.options) ? raw.options : raw.multiSelectOptions;
  if (Array.isArray(options)) {
    field.options = options.map((o) => ({
      name: str(rec(o).name),
      color: str(rec(o).color) || 'GRAY',
      description: str(rec(o).description),
    }));
  }
  if (raw.configuration) {
    const config = rec(raw.configuration);
    const its = (value: unknown) =>
      Array.isArray(value)
        ? value.map((i) => ({
            title: str(rec(i).title),
            startDate: str(rec(i).startDate),
            duration: Number(rec(i).duration) || 0,
          }))
        : [];
    field.iteration = {
      startDay: typeof config.startDay === 'number' ? config.startDay : null,
      duration: typeof config.duration === 'number' ? config.duration : null,
      iterations: its(config.iterations),
      completedIterations: its(config.completedIterations),
    };
  }
  return field;
}

function valueOf(raw: Raw): SavedItemValue | null {
  const field = str(rec(raw.field).name);
  if (!field) return null;
  switch (raw.__typename) {
    case 'ProjectV2ItemFieldTextValue':
      return { field, kind: 'text', value: str(raw.text) };
    case 'ProjectV2ItemFieldNumberValue':
      return typeof raw.number === 'number' ? { field, kind: 'number', value: raw.number } : null;
    case 'ProjectV2ItemFieldDateValue':
      return { field, kind: 'date', value: str(raw.date) };
    case 'ProjectV2ItemFieldSingleSelectValue':
      return { field, kind: 'singleSelect', value: str(raw.name) };
    case 'ProjectV2ItemFieldIterationValue':
      return { field, kind: 'iteration', value: str(raw.title) };
    case 'ProjectV2ItemFieldMultiSelectValue':
      return {
        field,
        kind: 'multiSelect',
        value: (Array.isArray(raw.options) ? raw.options : []).map((o) => str(rec(o).name)),
      };
    default:
      return null;
  }
}

function contentOf(raw: unknown): SavedItemContent | null {
  const c = rec(raw);
  if (c.__typename === 'Issue' || c.__typename === 'PullRequest') {
    return {
      kind: c.__typename,
      number: Number(c.number),
      title: str(c.title),
      url: str(c.url),
      repo: str(rec(c.repository).nameWithOwner),
    };
  }
  if (c.__typename === 'DraftIssue') {
    return { kind: 'DraftIssue', title: str(c.title), body: str(c.body) };
  }
  return null;
}

async function projectItems(
  token: string,
  projectId: string,
  sleep?: SleepFn,
): Promise<SavedProjectItem[]> {
  const items: SavedProjectItem[] = [];
  let after: string | null = null;
  for (;;) {
    const data: { node?: { items?: { pageInfo: PageInfo; nodes: unknown[] } } } = await ghGraphql(
      token,
      ITEMS_QUERY,
      { id: projectId, after },
      sleep,
    );
    const page = data.node?.items;
    if (!page) break;
    for (const node of page.nodes.map(rec)) {
      items.push({
        type: str(node.type),
        archived: node.isArchived === true,
        content: contentOf(node.content),
        values: nodesOf(node.fieldValues)
          .map(valueOf)
          .filter((v): v is SavedItemValue => v !== null),
      });
    }
    if (!page.pageInfo.hasNextPage || !page.pageInfo.endCursor) break;
    after = page.pageInfo.endCursor;
  }
  return items;
}

async function projectOf(token: string, node: Raw, sleep?: SleepFn): Promise<SavedProject | null> {
  const id = str(node.id);
  if (!id) return null;
  const ownerRaw = rec(node.owner);
  const more = (connection: string, selection: string) =>
    allNodes(token, id, connection, selection, node[connection], sleep);
  const [repositories, fields, views, statusUpdates] = [
    await more('repositories', REPO_SELECTION),
    await more('fields', FIELD_SELECTION),
    await more('views', VIEW_SELECTION),
    await more('statusUpdates', STATUS_SELECTION),
  ];
  return {
    id,
    number: Number(node.number),
    title: str(node.title),
    shortDescription: str(node.shortDescription) || null,
    readme: str(node.readme) || null,
    closed: node.closed === true,
    public: node.public === true,
    url: str(node.url),
    owner: { type: str(ownerRaw.__typename), login: str(ownerRaw.login) },
    linkedRepos: repositories.map((r) => str(r.nameWithOwner)).filter(Boolean),
    fields: fields.map(fieldOf).filter((f): f is SavedProjectField => f !== null),
    views: views.map((v) => ({
      number: Number(v.number),
      name: str(v.name),
      layout: str(v.layout),
      filter: str(v.filter) || null,
      visibleFields: namesOf(v.fields),
      sortBy: nodesOf(v.sortByFields)
        .map((s) => `${str(rec(s.field).name)}${s.direction ? ` ${str(s.direction)}` : ''}`)
        .filter((s) => s.trim()),
      groupBy: namesOf(v.groupByFields),
      verticalGroupBy: namesOf(v.verticalGroupByFields),
    })),
    statusUpdates: statusUpdates.map((s) => ({
      status: str(s.status) || null,
      body: str(s.body),
      startDate: str(s.startDate) || null,
      targetDate: str(s.targetDate) || null,
      createdAt: str(s.createdAt),
      author: str(rec(s.creator).login),
    })),
    items: await projectItems(token, id, sleep),
  };
}

async function pagedProjects(
  token: string,
  query: string,
  variables: Record<string, unknown>,
  pick: (data: Raw) => { pageInfo: PageInfo; nodes: unknown[] } | undefined,
  sleep?: SleepFn,
): Promise<SavedProject[]> {
  const projects: SavedProject[] = [];
  let after: string | null = null;
  for (;;) {
    const data: Raw = await ghGraphql(token, query, { ...variables, after }, sleep);
    const page = pick(data);
    if (!page) break;
    for (const node of page.nodes.map(rec)) {
      const project = await projectOf(token, node, sleep);
      if (project) projects.push(project);
    }
    if (!page.pageInfo.hasNextPage || !page.pageInfo.endCursor) break;
    after = page.pageInfo.endCursor;
  }
  return projects;
}

type ProjectsPage = { pageInfo: PageInfo; nodes: unknown[] } | undefined;

/**
 * Projects linked to one repository.
 * `skipOwner` leaves out projects that owner holds. Org runs pass the org so
 * its projects are saved once in the org file instead of once per repository.
 */
export async function backupProjects(
  token: string,
  owner: string,
  repo: string,
  sleep?: SleepFn,
  skipOwner?: string,
): Promise<SavedProject[]> {
  const all = await pagedProjects(
    token,
    PROJECTS_QUERY,
    { owner, name: repo },
    (data) => rec(data.repository).projectsV2 as ProjectsPage,
    sleep,
  );
  if (!skipOwner) return all;
  const skip = skipOwner.toLowerCase();
  return all.filter((p) => p.owner.login.toLowerCase() !== skip);
}

/** Every project an organization owns, linked to a repository or not. */
export async function backupOrgProjects(
  token: string,
  org: string,
  sleep?: SleepFn,
): Promise<SavedProject[]> {
  return pagedProjects(
    token,
    ORG_PROJECTS_QUERY,
    { owner: org },
    (data) => rec(data.organization).projectsV2 as ProjectsPage,
    sleep,
  );
}

// ---------------------------------------------------------------------------
// Restore
// ---------------------------------------------------------------------------

const CUSTOM_TYPES = new Set([
  'TEXT',
  'NUMBER',
  'DATE',
  'SINGLE_SELECT',
  'MULTI_SELECT',
  'ITERATION',
]);

export function isCustomField(field: {
  name: string;
  dataType: string;
  issueField?: boolean;
}): boolean {
  return CUSTOM_TYPES.has(field.dataType) && field.name !== 'Status' && !field.issueField;
}

interface LiveField {
  id: string;
  name: string;
  dataType: string;
  issueField: boolean;
  options: Map<string, string>;
  iterations: Map<string, string>;
}

export const LIVE_FIELDS_QUERY = `query($id:ID!){
  node(id:$id){ ... on ProjectV2{
    fields(first:100){ nodes{
      ... on ProjectV2FieldCommon{ id name dataType }
      ... on ProjectV2SingleSelectField{ options{ id name } }
      ... on ProjectV2MultiSelectField{ isIssueField multiSelectOptions{ id name } }
      ... on ProjectV2IterationField{ configuration{
        iterations{ id title } completedIterations{ id title }
      } }
    } }
    views(first:20){ nodes{ id name } }
  } }
}`;

async function liveProject(
  token: string,
  projectId: string,
  sleep?: SleepFn,
): Promise<{ fields: Map<string, LiveField>; views: { id: string; name: string }[] }> {
  const data: { node?: { fields?: unknown; views?: unknown } } = await ghGraphql(
    token,
    LIVE_FIELDS_QUERY,
    { id: projectId },
    sleep,
  );
  const fields = new Map<string, LiveField>();
  for (const raw of nodesOf(data.node?.fields)) {
    const name = str(raw.name);
    if (!name || !str(raw.id)) continue;
    const options = new Map<string, string>();
    const rawOptions = Array.isArray(raw.options) ? raw.options : raw.multiSelectOptions;
    for (const o of Array.isArray(rawOptions) ? rawOptions.map(rec) : []) {
      options.set(str(o.name), str(o.id));
    }
    const iterations = new Map<string, string>();
    const config = rec(raw.configuration);
    for (const list of [config.iterations, config.completedIterations]) {
      for (const i of Array.isArray(list) ? list.map(rec) : []) {
        iterations.set(str(i.title), str(i.id));
      }
    }
    fields.set(name, {
      id: str(raw.id),
      name,
      dataType: str(raw.dataType),
      issueField: raw.isIssueField === true,
      options,
      iterations,
    });
  }
  const views = nodesOf(data.node?.views).map((v) => ({ id: str(v.id), name: str(v.name) }));
  return { fields, views };
}

/**
 * Maps a saved issue or pull request to the node id to add to the project.
 * Returns the id, or a short reason the item cannot be added.
 */
export type ContentResolver = (
  content: Extract<SavedItemContent, { kind: 'Issue' | 'PullRequest' }>,
) => Promise<{ id: string } | { skip: string }>;

export interface ProjectRestoreContext {
  token: string;
  /** Node id of the user or organization that will own the recreated project. */
  ownerId: string;
  /** Maps a saved `owner/name` to a repository node id to link, or null when it does not exist. */
  repositoryId: (nameWithOwner: string) => Promise<string | null>;
  resolveContent: ContentResolver;
  sleep?: SleepFn;
  /** Runs one GitHub write and records it in the report. Resolves false on failure. */
  write: (fn: () => Promise<void>) => Promise<boolean>;
  note: (text: string) => void;
}

function itemValue(
  saved: SavedItemValue,
  field: LiveField,
): Record<string, string | number | string[]> | null {
  switch (saved.kind) {
    case 'text':
      return field.dataType === 'TEXT' ? { text: String(saved.value) } : null;
    case 'number':
      return field.dataType === 'NUMBER' ? { number: Number(saved.value) } : null;
    case 'date':
      return field.dataType === 'DATE' && saved.value ? { date: String(saved.value) } : null;
    case 'singleSelect': {
      const id = field.options.get(String(saved.value));
      return id ? { singleSelectOptionId: id } : null;
    }
    case 'multiSelect': {
      const names = Array.isArray(saved.value) ? saved.value : [];
      const ids = names.map((n) => field.options.get(n)).filter((id): id is string => !!id);
      return ids.length ? { multiSelectOptionIds: ids } : null;
    }
    case 'iteration': {
      const id = field.iterations.get(String(saved.value));
      return id ? { iterationId: id } : null;
    }
    default:
      return null;
  }
}

function layoutWord(layout: string): string {
  return layout.toLowerCase().replace(/_layout$/, '');
}

function statusHeader(update: SavedStatusUpdate): string {
  const who = update.author ? `@${update.author}` : 'unknown user';
  return `> Originally by ${who} on ${update.createdAt || 'an unknown date'}. Imported by git-unas.`;
}

/** Recreate one saved project. Returns the new project id, or '' when it could not be created. */
async function restoreOneProject(
  ctx: ProjectRestoreContext,
  project: SavedProject,
): Promise<string> {
  const { token, sleep, write, note } = ctx;
  const label = `"${project.title}"`;
  let projectId = '';
  const created = await write(async () => {
    const res: { createProjectV2?: { projectV2?: { id: string } } } = await ghGraphql(
      token,
      `mutation($ownerId:ID!,$title:String!){
        createProjectV2(input:{ownerId:$ownerId,title:$title}){ projectV2{ id } }
      }`,
      { ownerId: ctx.ownerId, title: project.title || 'Restored project' },
      sleep,
    );
    projectId = res.createProjectV2?.projectV2?.id ?? '';
    if (!projectId) throw new Error(`createProjectV2 returned no id for ${label}`);
  });
  if (!created || !projectId) return '';

  const unlinked: string[] = [];
  for (const repo of project.linkedRepos ?? []) {
    const repositoryId = await ctx.repositoryId(repo);
    if (!repositoryId) {
      unlinked.push(repo);
      continue;
    }
    await write(async () => {
      await ghGraphql(
        token,
        `mutation($p:ID!,$r:ID!){ linkProjectV2ToRepository(input:{projectId:$p,repositoryId:$r}){ repository{ id } } }`,
        { p: projectId, r: repositoryId },
        sleep,
      );
    });
  }
  if (unlinked.length) {
    note(`${label}: not linked to ${unlinked.join(', ')} (repository not found in the target).`);
  }

  if (project.shortDescription || project.readme) {
    await write(async () => {
      await ghGraphql(
        token,
        `mutation($id:ID!,$d:String,$r:String){
          updateProjectV2(input:{projectId:$id,shortDescription:$d,readme:$r}){ projectV2{ id } }
        }`,
        { id: projectId, d: project.shortDescription ?? '', r: project.readme ?? '' },
        sleep,
      );
    });
  }

  for (const field of project.fields.filter(isCustomField)) {
    const input: Record<string, unknown> = {
      projectId,
      dataType: field.dataType,
      name: field.name,
    };
    if (field.dataType === 'SINGLE_SELECT') input.singleSelectOptions = field.options ?? [];
    if (field.dataType === 'MULTI_SELECT') input.multiSelectOptions = field.options ?? [];
    if (field.dataType === 'ITERATION' && field.iteration) {
      const all = [...field.iteration.completedIterations, ...field.iteration.iterations].sort(
        (a, b) => a.startDate.localeCompare(b.startDate),
      );
      if (all.length) {
        input.iterationConfiguration = {
          startDate: all[0].startDate,
          duration: field.iteration.duration ?? all[0].duration,
          iterations: all,
        };
      }
    }
    await write(async () => {
      await ghGraphql(
        token,
        `mutation($input:CreateProjectV2FieldInput!){
          createProjectV2Field(input:$input){ projectV2Field{ ... on ProjectV2FieldCommon{ id } } }
        }`,
        { input },
        sleep,
      );
    });
  }

  let live = await liveProject(token, projectId, sleep);
  const savedStatus = project.fields.find((f) => f.name === 'Status' && f.options?.length);
  const liveStatus = live.fields.get('Status');
  if (savedStatus?.options && liveStatus) {
    const same =
      savedStatus.options.length === liveStatus.options.size &&
      savedStatus.options.every((o) => liveStatus.options.has(o.name));
    if (!same) {
      const updated = await write(async () => {
        await ghGraphql(
          token,
          `mutation($id:ID!,$options:[ProjectV2SingleSelectFieldOptionInput!]){
            updateProjectV2Field(input:{fieldId:$id,singleSelectOptions:$options}){
              projectV2Field{ ... on ProjectV2FieldCommon{ id } }
            }
          }`,
          { id: liveStatus.id, options: savedStatus.options },
          sleep,
        );
      });
      if (updated) live = await liveProject(token, projectId, sleep);
    }
  }
  const fields = live.fields;

  const skipped = new Map<string, number>();
  const tally = (reason: string) => skipped.set(reason, (skipped.get(reason) ?? 0) + 1);
  for (const item of project.items) {
    const content = item.content;
    if (!content) {
      tally('hidden from the token or deleted when backed up');
      continue;
    }
    let itemId = '';
    if (content.kind === 'DraftIssue') {
      await write(async () => {
        const res: { addProjectV2DraftIssue?: { projectItem?: { id: string } } } = await ghGraphql(
          token,
          `mutation($p:ID!,$t:String!,$b:String){
            addProjectV2DraftIssue(input:{projectId:$p,title:$t,body:$b}){ projectItem{ id } }
          }`,
          { p: projectId, t: content.title || 'Draft', b: content.body },
          sleep,
        );
        itemId = res.addProjectV2DraftIssue?.projectItem?.id ?? '';
      });
    } else {
      const resolved = await ctx.resolveContent(content);
      if ('skip' in resolved) {
        tally(resolved.skip);
        continue;
      }
      await write(async () => {
        const res: { addProjectV2ItemById?: { item?: { id: string } } } = await ghGraphql(
          token,
          `mutation($p:ID!,$c:ID!){ addProjectV2ItemById(input:{projectId:$p,contentId:$c}){ item{ id } } }`,
          { p: projectId, c: resolved.id },
          sleep,
        );
        itemId = res.addProjectV2ItemById?.item?.id ?? '';
      });
    }
    if (!itemId) continue;

    for (const saved of item.values) {
      const field = fields.get(saved.field);
      if (!field || !(isCustomField(field) || field.name === 'Status')) continue;
      const value = itemValue(saved, field);
      if (!value) continue;
      await write(async () => {
        await ghGraphql(
          token,
          `mutation($p:ID!,$i:ID!,$f:ID!,$v:ProjectV2FieldValue!){
            updateProjectV2ItemFieldValue(input:{projectId:$p,itemId:$i,fieldId:$f,value:$v}){ projectV2Item{ id } }
          }`,
          { p: projectId, i: itemId, f: field.id, v: value },
          sleep,
        );
      });
    }
    if (item.archived) {
      await write(async () => {
        await ghGraphql(
          token,
          `mutation($p:ID!,$i:ID!){ archiveProjectV2Item(input:{projectId:$p,itemId:$i}){ item{ id } } }`,
          { p: projectId, i: itemId },
          sleep,
        );
      });
    }
  }
  for (const [reason, count] of skipped) {
    note(`${label}: ${count} item(s) not added: ${reason}.`);
  }

  // Views: GitHub creates a default view with every new project. The first
  // saved view takes it over; the rest are created. Filter is only accepted
  // on update, and sort and group-by have no input at all.
  const manual: string[] = [];
  for (const [index, view] of (project.views ?? []).entries()) {
    const visibleFieldIds = view.visibleFields
      .map((name) => fields.get(name)?.id)
      .filter((id): id is string => !!id);
    const configuration = visibleFieldIds.length ? { visibleFieldIds } : undefined;
    let viewId = index === 0 ? (live.views[0]?.id ?? '') : '';
    if (!viewId) {
      await write(async () => {
        const res: { createProjectV2View?: { projectV2View?: { id: string } } } = await ghGraphql(
          token,
          `mutation($p:ID!,$n:String!,$l:ProjectV2ViewLayout!,$c:ProjectV2ViewConfigurationInput){
            createProjectV2View(input:{projectId:$p,name:$n,layout:$l,configuration:$c}){ projectV2View{ id } }
          }`,
          {
            p: projectId,
            n: view.name || 'View',
            l: view.layout || 'TABLE_LAYOUT',
            c: configuration,
          },
          sleep,
        );
        viewId = res.createProjectV2View?.projectV2View?.id ?? '';
      });
      if (viewId && view.filter) {
        await write(async () => {
          await ghGraphql(
            token,
            `mutation($v:ID!,$f:String){ updateProjectV2View(input:{viewId:$v,filter:$f}){ projectV2View{ id } } }`,
            { v: viewId, f: view.filter },
            sleep,
          );
        });
      }
    } else {
      await write(async () => {
        await ghGraphql(
          token,
          `mutation($v:ID!,$n:String,$l:ProjectV2ViewLayout,$f:String,$c:ProjectV2ViewConfigurationInput){
            updateProjectV2View(input:{viewId:$v,name:$n,layout:$l,filter:$f,configuration:$c}){ projectV2View{ id } }
          }`,
          {
            v: viewId,
            n: view.name || 'View',
            l: view.layout || 'TABLE_LAYOUT',
            f: view.filter ?? '',
            c: configuration,
          },
          sleep,
        );
      });
    }
    const layoutBits = [
      view.sortBy.length ? `sort ${view.sortBy.join(', ')}` : '',
      view.groupBy.length ? `group by ${view.groupBy.join(', ')}` : '',
      view.verticalGroupBy.length ? `columns by ${view.verticalGroupBy.join(', ')}` : '',
    ].filter(Boolean);
    if (layoutBits.length) {
      manual.push(`${view.name} (${layoutWord(view.layout)}: ${layoutBits.join('; ')})`);
    }
  }
  if (manual.length) {
    note(
      `${label}: views were recreated, but GitHub has no API for sort or grouping. Set these by hand: ${manual.join('; ')}.`,
    );
  }

  const updates = [...(project.statusUpdates ?? [])].sort((a, b) =>
    a.createdAt.localeCompare(b.createdAt),
  );
  for (const update of updates) {
    await write(async () => {
      await ghGraphql(
        token,
        `mutation($p:ID!,$s:ProjectV2StatusUpdateStatus,$b:String,$sd:Date,$td:Date){
          createProjectV2StatusUpdate(input:{projectId:$p,status:$s,body:$b,startDate:$sd,targetDate:$td}){ statusUpdate{ id } }
        }`,
        {
          p: projectId,
          s: update.status,
          b: `${statusHeader(update)}\n\n${update.body}`.trim(),
          sd: update.startDate,
          td: update.targetDate,
        },
        sleep,
      );
    });
  }

  if (project.public) {
    // Separate write: an org that forbids public projects rejects this one
    // change without blocking the rest of the project.
    const madePublic = await write(async () => {
      await ghGraphql(
        token,
        `mutation($id:ID!){ updateProjectV2(input:{projectId:$id,public:true}){ projectV2{ id } } }`,
        { id: projectId },
        sleep,
      );
    });
    if (!madePublic) note(`${label}: was public, but could not be made public again.`);
  }

  if (project.closed) {
    await write(async () => {
      await ghGraphql(
        token,
        `mutation($id:ID!){ updateProjectV2(input:{projectId:$id,closed:true}){ projectV2{ id } } }`,
        { id: projectId },
        sleep,
      );
    });
  }
  return projectId;
}

/** Recreate each saved project. Returns how many projects were created. */
export async function restoreProjects(
  ctx: ProjectRestoreContext,
  projects: SavedProject[],
): Promise<number> {
  let created = 0;
  for (const project of projects) {
    if (await restoreOneProject(ctx, project)) created++;
  }
  return created;
}

/** Node id of a user or organization login. */
export async function ownerNodeId(
  token: string,
  login: string,
  sleep?: SleepFn,
): Promise<string | null> {
  const data: { repositoryOwner?: { id?: string } | null } = await ghGraphql(
    token,
    'query($l:String!){ repositoryOwner(login:$l){ id } }',
    { l: login },
    sleep,
  );
  return data.repositoryOwner?.id ?? null;
}

/** Repository node id lookups, cached. A missing repository resolves to null. */
export function repositoryIdLookup(
  token: string,
  sleep?: SleepFn,
): (nameWithOwner: string) => Promise<string | null> {
  const cache = new Map<string, Promise<string | null>>();
  return (nameWithOwner: string) => {
    const key = nameWithOwner.toLowerCase();
    let hit = cache.get(key);
    if (!hit) {
      const [owner, name] = nameWithOwner.split('/');
      hit = ghGraphql<{ repository?: { id?: string } | null }>(
        token,
        'query($o:String!,$n:String!){ repository(owner:$o,name:$n){ id } }',
        { o: owner, n: name },
        sleep,
      ).then(
        (data) => data.repository?.id ?? null,
        () => null,
      );
      cache.set(key, hit);
    }
    return hit;
  };
}
