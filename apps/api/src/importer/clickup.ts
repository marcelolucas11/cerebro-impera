import { discard, readJson, type Http, type HttpResponse } from './http.js';

/*
 * A small client for the ClickUp API (v2), only for reading. The token goes
 * only to the API's own address; attachments are downloaded without it, and
 * only from ClickUp's own hosts.
 */

export const CLICKUP_API = 'https://api.clickup.com/api/v2';

export interface CuUser {
  id: number;
  username?: string | null;
  email?: string | null;
}
export interface CuStatus {
  status: string;
  color?: string | null;
  type?: string | null;
  orderindex?: number | string | null;
}
export interface CuTeam {
  id: string;
  name: string;
}
export interface CuSpace {
  id: string;
  name: string;
  archived?: boolean;
}
export interface CuFolder {
  id: string;
  name: string;
  archived?: boolean;
  hidden?: boolean;
}
export interface CuList {
  id: string;
  name: string;
  archived?: boolean;
  statuses?: CuStatus[];
}
export interface CuFieldOption {
  id: string;
  name?: string | null;
  label?: string | null;
  color?: string | null;
  orderindex?: number | string | null;
}
export interface CuField {
  id: string;
  name: string;
  type: string;
  type_config?: {
    options?: CuFieldOption[];
    currency_type?: string;
    count?: number;
  } | null;
}
export interface CuChecklistItem {
  id: string;
  name: string;
  resolved?: boolean;
  orderindex?: number | string | null;
}
export interface CuChecklist {
  id: string;
  name: string;
  orderindex?: number | string | null;
  items?: CuChecklistItem[];
}
export interface CuTask {
  id: string;
  name: string;
  text_content?: string | null;
  description?: string | null;
  markdown_description?: string | null;
  status?: { status: string; type?: string | null } | null;
  orderindex?: string | number | null;
  date_created?: string | null;
  creator?: CuUser | null;
  assignees?: CuUser[];
  tags?: { name: string }[];
  parent?: string | null;
  priority?: { priority?: string | null } | null;
  due_date?: string | null;
  start_date?: string | null;
  checklists?: CuChecklist[];
  custom_fields?: { id: string; type?: string; value?: unknown }[];
  archived?: boolean;
}
export interface CuAttachment {
  id: string;
  title?: string | null;
  url?: string | null;
  extension?: string | null;
  size?: number | string | null;
  mimetype?: string | null;
  is_folder?: boolean | null;
}
export interface CuComment {
  id: string;
  comment_text?: string | null;
  user?: CuUser | null;
  date?: string | null;
  reply_count?: number | string | null;
}

export class ClickUpError extends Error {
  constructor(
    message: string,
    readonly status: number,
  ) {
    super(message);
  }
}

/** Hosts attachments may come from. Anything else is a link, kept as a link. */
export function isClickUpFile(url: string): boolean {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return false;
  }
  if (parsed.protocol !== 'https:' || parsed.username !== '' || parsed.password !== '') {
    return false;
  }
  const host = parsed.hostname.toLowerCase();
  return host.endsWith('.clickup-attachments.com') || host === 'attachments.clickup.com';
}

const PAGE_OF_COMMENTS = 25;

export class ClickUp {
  readonly #http: Http;
  readonly #token: string;
  readonly #sleep: (ms: number) => Promise<void>;
  readonly #now: () => number;
  /** Requests made, for the report. */
  requests = 0;

  constructor(options: {
    http: Http;
    token: string;
    sleep?: (ms: number) => Promise<void>;
    now?: () => number;
  }) {
    if (!/^pk_[A-Za-z0-9_]{10,200}$/.test(options.token)) {
      throw new Error('o token do ClickUp começa com "pk_"');
    }
    this.#http = options.http;
    this.#token = options.token;
    this.#sleep = options.sleep ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
    this.#now = options.now ?? (() => Date.now());
  }

  /** GET on the API, waiting out the rate limit and trying a failing server again. */
  async get(path: string, query: Record<string, string> = {}): Promise<unknown> {
    const url = new URL(`${CLICKUP_API}${path}`);
    for (const [key, value] of Object.entries(query)) url.searchParams.set(key, value);
    for (let attempt = 1; ; attempt += 1) {
      this.requests += 1;
      let response: HttpResponse;
      try {
        response = await this.#http({
          method: 'GET',
          url: url.toString(),
          headers: { authorization: this.#token, accept: 'application/json' },
        });
      } catch (error) {
        if (attempt >= 4) throw error;
        await this.#sleep(2000 * attempt);
        continue;
      }
      if (response.status === 429) {
        await discard(response);
        // ClickUp says when the limit resets, in seconds since 1970.
        const reset = Number(response.header('x-ratelimit-reset') ?? '0') * 1000;
        const wait = Math.min(Math.max(reset - this.#now(), 1000), 70_000);
        await this.#sleep(wait);
        continue;
      }
      if (response.status >= 500 && attempt < 4) {
        await discard(response);
        await this.#sleep(2000 * attempt);
        continue;
      }
      if (response.status === 401) {
        await discard(response);
        throw new ClickUpError('o ClickUp recusou o token', 401);
      }
      if (response.status < 200 || response.status >= 300) {
        await discard(response);
        throw new ClickUpError(
          `o ClickUp respondeu ${String(response.status)} em ${path}`,
          response.status,
        );
      }
      return readJson(response);
    }
  }

  async teams(): Promise<CuTeam[]> {
    const answer = (await this.get('/team')) as { teams?: CuTeam[] };
    return answer.teams ?? [];
  }

  async spaces(teamId: string): Promise<CuSpace[]> {
    const answer = (await this.get(`/team/${encodeURIComponent(teamId)}/space`, {
      archived: 'false',
    })) as { spaces?: CuSpace[] };
    return answer.spaces ?? [];
  }

  async space(spaceId: string): Promise<CuSpace> {
    return (await this.get(`/space/${encodeURIComponent(spaceId)}`)) as CuSpace;
  }

  async folders(spaceId: string): Promise<CuFolder[]> {
    const answer = (await this.get(`/space/${encodeURIComponent(spaceId)}/folder`, {
      archived: 'false',
    })) as { folders?: CuFolder[] };
    return answer.folders ?? [];
  }

  async folderLists(folderId: string): Promise<CuList[]> {
    const answer = (await this.get(`/folder/${encodeURIComponent(folderId)}/list`, {
      archived: 'false',
    })) as { lists?: CuList[] };
    return answer.lists ?? [];
  }

  async spaceLists(spaceId: string): Promise<CuList[]> {
    const answer = (await this.get(`/space/${encodeURIComponent(spaceId)}/list`, {
      archived: 'false',
    })) as { lists?: CuList[] };
    return answer.lists ?? [];
  }

  /** A list with its statuses. */
  async list(listId: string): Promise<CuList> {
    return (await this.get(`/list/${encodeURIComponent(listId)}`)) as CuList;
  }

  async fields(listId: string): Promise<CuField[]> {
    const answer = (await this.get(`/list/${encodeURIComponent(listId)}/field`)) as {
      fields?: CuField[];
    };
    return answer.fields ?? [];
  }

  /** Every task of a list, closed ones and subtasks included, page by page. */
  async tasks(listId: string): Promise<CuTask[]> {
    const all: CuTask[] = [];
    for (let page = 0; page < 10_000; page += 1) {
      const answer = (await this.get(`/list/${encodeURIComponent(listId)}/task`, {
        page: String(page),
        archived: 'false',
        include_closed: 'true',
        subtasks: 'true',
        include_markdown_description: 'true',
      })) as { tasks?: CuTask[]; last_page?: boolean };
      const tasks = answer.tasks ?? [];
      all.push(...tasks);
      if (answer.last_page === true || tasks.length === 0) break;
    }
    return all;
  }

  /** One task, with its attachments (the list of tasks does not bring them). */
  async task(taskId: string): Promise<CuTask & { attachments?: CuAttachment[] }> {
    return (await this.get(`/task/${encodeURIComponent(taskId)}`, {
      include_markdown_description: 'true',
    })) as CuTask & { attachments?: CuAttachment[] };
  }

  /** Every comment of a task, oldest first. */
  async comments(taskId: string): Promise<CuComment[]> {
    const all: CuComment[] = [];
    let query: Record<string, string> = {};
    for (let round = 0; round < 10_000; round += 1) {
      const answer = (await this.get(`/task/${encodeURIComponent(taskId)}/comment`, query)) as {
        comments?: CuComment[];
      };
      const page = answer.comments ?? [];
      const fresh = page.filter((comment) => !all.some((seen) => seen.id === comment.id));
      all.push(...fresh);
      const oldest = page[page.length - 1];
      if (page.length < PAGE_OF_COMMENTS || fresh.length === 0 || !oldest) break;
      query = { start: oldest.date ?? '', start_id: oldest.id };
    }
    return all.sort((a, b) => Number(a.date ?? 0) - Number(b.date ?? 0));
  }

  async replies(commentId: string): Promise<CuComment[]> {
    const answer = (await this.get(`/comment/${encodeURIComponent(commentId)}/reply`)) as {
      comments?: CuComment[];
    };
    return (answer.comments ?? []).sort((a, b) => Number(a.date ?? 0) - Number(b.date ?? 0));
  }

  /** Starts a download from one of ClickUp's file hosts, without the token. */
  async download(url: string): Promise<HttpResponse> {
    if (!isClickUpFile(url)) throw new ClickUpError('endereço de anexo fora do ClickUp', 0);
    this.requests += 1;
    const response = await this.#http({ method: 'GET', url, headers: {} });
    if (response.status < 200 || response.status >= 300) {
      await discard(response);
      throw new ClickUpError(`o anexo respondeu ${String(response.status)}`, response.status);
    }
    return response;
  }
}
