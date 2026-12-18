import { ghGraphql, SleepFn } from './githubClient';

/**
 * Projects (v2) linked to a repository.
 *
 * Backup reads every linked project with its custom fields, views, and every
 * item with its content reference and field values. Restore recreates the
 * project, links it to the repository, recreates custom fields and the Status
 * options, adds items, sets their field values, archives archived items, and
 * closes closed projects. GitHub has no API to create views, so views are
 * stored and reported, not recreated.
 *
 * A classic token needs `read:project` to back up and `project` to restore.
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
  fields: SavedProjectField[];
  views: { number: number; name: string; layout: string; filter: string | null }[];
  items: SavedProjectItem[];
}

interface PageInfo {
  hasNextPage: boolean;
  endCursor: string | null;
}

export const PROJECTS_QUERY = `query($owner:String!,$name:String!,$after:String){
  repository(owner:$owner,name:$name){
    projectsV2(first:20,after:$after){
      pageInfo{ hasNextPage endCursor }
      nodes{
        id number title shortDescription readme closed public url
        owner{ __typename ... on Organization{ login } ... on User{ login } }
        fields(first:100){ nodes{
          __typename
          ... on ProjectV2FieldCommon{ name dataType }
          ... on ProjectV2SingleSelectField{ options{ name color description } }
          ... on ProjectV2MultiSelectField{ isIssueField multiSelectOptions{ name color description } }
          ... on ProjectV2IterationField{ configuration{
            startDay duration
            iterations{ title startDate duration }
            completedIterations{ title startDate duration }
          } }
        } }
        views(first:50){ nodes{ number name layout filter } }
      }
    }
  }
}`;

const FIELD_NAME = 'field{ ... on ProjectV2FieldCommon{ name } }';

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
  const config = rec(raw.configuration);
  if (raw.configuration) {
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

export async function backupProjects(
  token: string,
  owner: string,
  repo: string,
  sleep?: SleepFn,
): Promise<SavedProject[]> {
  const projects: SavedProject[] = [];
  let after: string | null = null;
  for (;;) {
    const data: {
      repository?: { projectsV2?: { pageInfo: PageInfo; nodes: unknown[] } } | null;
    } = await ghGraphql(token, PROJECTS_QUERY, { owner, name: repo, after }, sleep);
    const page = data.repository?.projectsV2;
    if (!page) break;
    for (const node of page.nodes.map(rec)) {
      const id = str(node.id);
      if (!id) continue;
      const ownerRaw = rec(node.owner);
      projects.push({
        id,
        number: Number(node.number),
        title: str(node.title),
        shortDescription: str(node.shortDescription) || null,
        readme: str(node.readme) || null,
        closed: node.closed === true,
        public: node.public === true,
        url: str(node.url),
        owner: { type: str(ownerRaw.__typename), login: str(ownerRaw.login) },
        fields: nodesOf(node.fields)
          .map(fieldOf)
          .filter((f): f is SavedProjectField => f !== null),
        views: nodesOf(node.views).map((v) => ({
          number: Number(v.number),
          name: str(v.name),
          layout: str(v.layout),
          filter: str(v.filter) || null,
        })),
        items: await projectItems(token, id, sleep),
      });
    }
    if (!page.pageInfo.hasNextPage || !page.pageInfo.endCursor) break;
    after = page.pageInfo.endCursor;
  }
  return projects;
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
  node(id:$id){ ... on ProjectV2{ fields(first:100){ nodes{
    ... on ProjectV2FieldCommon{ id name dataType }
    ... on ProjectV2SingleSelectField{ options{ id name } }
    ... on ProjectV2MultiSelectField{ isIssueField multiSelectOptions{ id name } }
    ... on ProjectV2IterationField{ configuration{
      iterations{ id title } completedIterations{ id title }
    } }
  } } } }
}`;

async function liveFields(
  token: string,
  projectId: string,
  sleep?: SleepFn,
): Promise<Map<string, LiveField>> {
  const data: { node?: { fields?: unknown } } = await ghGraphql(
    token,
    LIVE_FIELDS_QUERY,
    { id: projectId },
    sleep,
  );
  const map = new Map<string, LiveField>();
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
    map.set(name, {
      id: str(raw.id),
      name,
      dataType: str(raw.dataType),
      issueField: raw.isIssueField === true,
      options,
      iterations,
    });
  }
  return map;
}

export interface ProjectRestoreContext {
  token: string;
  /** Owner and name of the repository being restored into. */
  owner: string;
  repo: string;
  /** `owner/name` of the repository the backup was taken from, lower case. */
  sourceRepo: string;
  /** Source issue or pull-request number → node id of what the restore created. */
  nodeIdByNumber: Map<number, string>;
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

export async function restoreProjects(
  ctx: ProjectRestoreContext,
  projects: SavedProject[],
): Promise<void> {
  const { token, sleep, write, note } = ctx;
  const ids: { repository?: { id: string; owner: { id: string } } | null } = await ghGraphql(
    token,
    'query($owner:String!,$name:String!){ repository(owner:$owner,name:$name){ id owner{ id } } }',
    { owner: ctx.owner, name: ctx.repo },
    sleep,
  );
  const repositoryId = ids.repository?.id;
  const ownerId = ids.repository?.owner.id;
  if (!repositoryId || !ownerId) {
    throw new Error('Could not resolve the repository and owner ids for Projects v2');
  }

  for (const project of projects) {
    let projectId = '';
    const created = await write(async () => {
      const res: { createProjectV2?: { projectV2?: { id: string } } } = await ghGraphql(
        token,
        `mutation($ownerId:ID!,$title:String!,$repositoryId:ID!){
          createProjectV2(input:{ownerId:$ownerId,title:$title,repositoryId:$repositoryId}){ projectV2{ id } }
        }`,
        { ownerId, title: project.title || 'Restored project', repositoryId },
        sleep,
      );
      projectId = res.createProjectV2?.projectV2?.id ?? '';
      if (!projectId) throw new Error(`createProjectV2 returned no id for "${project.title}"`);
    });
    if (!created || !projectId) continue;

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

    let fields = await liveFields(token, projectId, sleep);
    const savedStatus = project.fields.find((f) => f.name === 'Status' && f.options?.length);
    const liveStatus = fields.get('Status');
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
        if (updated) fields = await liveFields(token, projectId, sleep);
      }
    }

    let otherRepo = 0;
    let missing = 0;
    for (const item of project.items) {
      const content = item.content;
      if (!content) {
        missing++;
        continue;
      }
      let itemId = '';
      if (content.kind === 'DraftIssue') {
        await write(async () => {
          const res: { addProjectV2DraftIssue?: { projectItem?: { id: string } } } =
            await ghGraphql(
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
        if (content.repo.toLowerCase() !== ctx.sourceRepo) {
          otherRepo++;
          continue;
        }
        const contentId = ctx.nodeIdByNumber.get(content.number);
        if (!contentId) {
          missing++;
          continue;
        }
        await write(async () => {
          const res: { addProjectV2ItemById?: { item?: { id: string } } } = await ghGraphql(
            token,
            `mutation($p:ID!,$c:ID!){ addProjectV2ItemById(input:{projectId:$p,contentId:$c}){ item{ id } } }`,
            { p: projectId, c: contentId },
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

    const label = `"${project.title}"`;
    if (otherRepo) {
      note(
        `${label}: ${otherRepo} item(s) from other repositories were not added. Add them by hand or restore those repositories first.`,
      );
    }
    if (missing) {
      note(
        `${label}: ${missing} item(s) had no restored issue or pull request to point at (not selected, failed, or hidden from the token).`,
      );
    }
    if (project.views.length) {
      note(
        `${label}: GitHub has no API to create views. Recreate these by hand: ${project.views
          .map(
            (v) =>
              `${v.name} (${v.layout.toLowerCase().replace(/_layout$/, '')}${v.filter ? `, filter "${v.filter}"` : ''})`,
          )
          .join('; ')}.`,
      );
    }
  }
}
