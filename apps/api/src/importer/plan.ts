import {
  DEFAULT_OPTION_COLOR,
  fieldValueProblem,
  MAX_FIELD_OPTIONS,
  MAX_FIELDS_PER_LIST,
  MAX_STAGES_PER_LIST,
  type FieldConfig,
  type FieldKind,
  type FieldValue,
  type StageDraft,
  type StageKind,
} from '@cerebro/shared';
import type { CuField, CuStatus, CuTask, CuUser } from './clickup.js';

/*
 * How what ClickUp keeps becomes what the Cérebro keeps. Only pure functions:
 * everything here is decided before anything is written, so a dry run shows
 * exactly what an import would do.
 */

const STAGE_KINDS: Record<string, StageKind> = {
  open: 'open',
  custom: 'active',
  done: 'done',
  closed: 'closed',
};

/** A colour as the Cérebro takes it (#rrggbb, lower case), or the neutral one. */
export function color(raw: string | null | undefined): string {
  const value = (raw ?? '').trim().toLowerCase();
  if (/^#[0-9a-f]{6}$/.test(value)) return value;
  const short = /^#([0-9a-f])([0-9a-f])([0-9a-f])$/.exec(value);
  if (short)
    return `#${short[1] ?? ''}${short[1] ?? ''}${short[2] ?? ''}${short[2] ?? ''}${short[3] ?? ''}${short[3] ?? ''}`;
  return DEFAULT_OPTION_COLOR;
}

/** Cuts a name to `max` characters, ending in an ellipsis when it was longer. */
export function cut(text: string, max: number): string {
  const clean = text.replace(/\s+/g, ' ').trim();
  return clean.length <= max ? clean : `${clean.slice(0, max - 1).trimEnd()}…`;
}

/** ClickUp writes statuses in lower case; the Cérebro shows them as typed. */
function stageName(status: string): string {
  const name = cut(status, 60);
  return name === '' ? 'Sem nome' : `${name.charAt(0).toUpperCase()}${name.slice(1)}`;
}

/** Makes a name unique among `taken` (compared without case), adding " (2)", " (3)"… */
export function unique(name: string, taken: Set<string>, max = 60): string {
  let candidate = cut(name, max);
  for (let n = 2; taken.has(candidate.toLowerCase()); n += 1) {
    const suffix = ` (${String(n)})`;
    candidate = `${cut(name, max - suffix.length)}${suffix}`;
  }
  taken.add(candidate.toLowerCase());
  return candidate;
}

export interface StagePlan {
  drafts: StageDraft[];
  /** ClickUp's status name (lower case) → the stage's name in the Cérebro. */
  byStatus: Map<string, string>;
  dropped: string[];
}

export function planStages(statuses: readonly CuStatus[]): StagePlan {
  const sorted = [...statuses].sort(
    (a, b) => Number(a.orderindex ?? 0) - Number(b.orderindex ?? 0),
  );
  const taken = new Set<string>();
  const drafts: StageDraft[] = [];
  const byStatus = new Map<string, string>();
  const dropped: string[] = [];
  for (const status of sorted) {
    const key = status.status.trim().toLowerCase();
    if (byStatus.has(key)) continue;
    if (drafts.length >= MAX_STAGES_PER_LIST) {
      dropped.push(status.status);
      continue;
    }
    const name = unique(stageName(status.status), taken);
    drafts.push({
      name,
      color: color(status.color),
      kind: STAGE_KINDS[(status.type ?? '').toLowerCase()] ?? 'active',
    });
    byStatus.set(key, name);
  }
  if (drafts.length === 0) {
    drafts.push({ name: 'A fazer', color: DEFAULT_OPTION_COLOR, kind: 'open' });
  }
  return { drafts, byStatus, dropped };
}

// ---- Fields ----------------------------------------------------------------------

export interface FieldPlan {
  /** ClickUp's field id; for the tags, `tags`. */
  source: string;
  sourceType: string;
  name: string;
  kind: FieldKind;
  config?: FieldConfig;
  /**
   * Option names in the order they are created, with ClickUp's option id (or the tag's
   * name) and, for a drop-down, its order number (older answers give that instead of the id).
   */
  options: { source: string; order?: string; name: string; color: string }[];
  /** What the value becomes; null leaves the field empty. */
  note?: string;
}

const KINDS: Record<string, FieldKind> = {
  short_text: 'text',
  text: 'long_text',
  drop_down: 'select',
  labels: 'labels',
  number: 'number',
  currency: 'money',
  date: 'date',
  checkbox: 'checkbox',
  url: 'url',
  email: 'email',
  phone: 'phone',
  emoji: 'rating',
  users: 'people',
  attachment: 'files',
  location: 'text',
  manual_progress: 'number',
  formula: 'text',
  tasks: 'long_text',
  list_relationship: 'long_text',
};

const NOTES: Record<string, string> = {
  formula: 'fórmula guardada como texto, com o valor do dia da importação',
  manual_progress: 'progresso guardado como número (0 a 100)',
  location: 'local guardado como o endereço escrito',
  tasks: 'tarefas ligadas guardadas como os nomes delas',
  list_relationship: 'itens ligados guardados como os nomes deles',
};

export interface FieldsPlan {
  fields: FieldPlan[];
  skipped: { name: string; type: string; reason: string }[];
}

export const TAGS_SOURCE = 'tags';

/** The fields of one list, and the tags its tasks use (as a field of labels). */
export function planFields(fields: readonly CuField[], tags: readonly string[]): FieldsPlan {
  const taken = new Set<string>();
  const planned: FieldPlan[] = [];
  const skipped: FieldsPlan['skipped'] = [];
  for (const field of fields) {
    const kind = KINDS[field.type];
    if (kind === undefined) {
      skipped.push({ name: field.name, type: field.type, reason: 'tipo sem equivalente' });
      continue;
    }
    if (planned.length >= MAX_FIELDS_PER_LIST - (tags.length > 0 ? 1 : 0)) {
      skipped.push({ name: field.name, type: field.type, reason: 'a lista já tem campos demais' });
      continue;
    }
    const plan: FieldPlan = {
      source: field.id,
      sourceType: field.type,
      name: unique(field.name, taken),
      kind,
      options: [],
    };
    const note = NOTES[field.type];
    if (note !== undefined) plan.note = note;
    if (kind === 'select' || kind === 'labels') {
      const names = new Set<string>();
      const sorted = [...(field.type_config?.options ?? [])].sort(
        (a, b) => Number(a.orderindex ?? 0) - Number(b.orderindex ?? 0),
      );
      for (const option of sorted) {
        if (plan.options.length >= MAX_FIELD_OPTIONS) break;
        const label = option.name ?? option.label ?? '';
        if (cut(label, 60) === '') continue;
        plan.options.push({
          source: option.id,
          ...(option.orderindex === null || option.orderindex === undefined
            ? {}
            : { order: String(option.orderindex) }),
          name: unique(label, names),
          color: color(option.color),
        });
      }
    }
    if (kind === 'money') {
      const currency = (field.type_config?.currency_type ?? 'BRL').toUpperCase();
      plan.config = { currency: /^[A-Z]{3}$/.test(currency) ? currency : 'BRL' };
    }
    if (kind === 'rating') {
      plan.config = { max: Math.min(Math.max(Math.trunc(field.type_config?.count ?? 5), 3), 10) };
    }
    planned.push(plan);
  }
  if (tags.length > 0) {
    const names = new Set<string>();
    planned.push({
      source: TAGS_SOURCE,
      sourceType: 'tags',
      name: unique('Etiquetas', taken),
      kind: 'labels',
      options: [...tags]
        .sort((a, b) => a.localeCompare(b))
        .slice(0, MAX_FIELD_OPTIONS)
        .map((tag) => ({
          source: tag.toLowerCase(),
          name: unique(tag, names),
          color: color(null),
        })),
    });
  }
  return { fields: planned, skipped };
}

// ---- Values ----------------------------------------------------------------------

/** A day (YYYY-MM-DD) from ClickUp's milliseconds, in the installation's time zone. */
export function day(ms: string | number | null | undefined, timeZone: string): string | null {
  if (ms === null || ms === undefined || ms === '') return null;
  const value = Number(ms);
  if (!Number.isFinite(value)) return null;
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).formatToParts(new Date(value));
  const get = (type: string): string => parts.find((part) => part.type === type)?.value ?? '';
  const result = `${get('year')}-${get('month')}-${get('day')}`;
  return /^\d{4}-\d{2}-\d{2}$/.test(result) ? result : null;
}

/** A moment as the person reads it, for the line that says who wrote a comment and when. */
export function moment(ms: string | number | null | undefined, timeZone: string): string {
  const value = Number(ms);
  if (!Number.isFinite(value) || value <= 0) return 'data desconhecida';
  return new Intl.DateTimeFormat('pt-BR', {
    timeZone,
    day: '2-digit',
    month: '2-digit',
    year: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
  }).format(new Date(value));
}

export interface ValueContext {
  timeZone: string;
  /** E-mail (lower case) → the person's id in the Cérebro. */
  people: Map<string, string>;
  /** ClickUp option id (or tag name) → the option's id in the Cérebro. */
  options: Map<string, string>;
  /** ClickUp attachment id → the attachment's id in the Cérebro, once uploaded. */
  files: Map<string, string>;
}

export type Converted = { value: FieldValue } | { skip: string } | null;

const text = (value: unknown): string | null =>
  typeof value === 'string' ? value : typeof value === 'number' ? String(value) : null;

/** One task's value for one field: what to write, a reason to leave it out, or nothing. */
export function convertValue(
  plan: FieldPlan,
  config: FieldConfig,
  raw: unknown,
  context: ValueContext,
): Converted {
  if (raw === null || raw === undefined || raw === '') return null;
  let value: FieldValue | null = null;
  switch (plan.sourceType) {
    case 'short_text':
    case 'text':
    case 'url':
    case 'email':
      value = text(raw)?.trim() ?? null;
      break;
    case 'phone':
      value =
        text(raw)
          ?.replace(/[^0-9+() .-]/g, '')
          .trim() ?? null;
      break;
    case 'formula':
      value = text(raw)?.trim() ?? null;
      if (value !== null && value.length > 500) value = cut(value, 500);
      break;
    case 'number':
    case 'emoji': {
      const number = Number(raw);
      value = Number.isFinite(number) ? number : null;
      break;
    }
    case 'manual_progress': {
      const percent = Number((raw as { percent_complete?: unknown }).percent_complete ?? raw);
      value = Number.isFinite(percent) ? percent : null;
      break;
    }
    case 'currency': {
      const amount = Number(raw);
      value = Number.isFinite(amount) ? Math.round(amount * 100) : null;
      break;
    }
    case 'date':
      value = day(text(raw), context.timeZone);
      break;
    case 'checkbox':
      value = raw === true || raw === 'true';
      if (!value) return null;
      break;
    case 'drop_down': {
      // An option's order number in older answers, its id in newer ones.
      const chosen = text(raw);
      if (chosen === null) return { skip: 'valor em formato inesperado' };
      const key = /^\d+$/.test(chosen) ? `${plan.source}#${chosen}` : `${plan.source}:${chosen}`;
      const option = context.options.get(key);
      if (option === undefined) return { skip: 'opção que não existe mais no ClickUp' };
      value = option;
      break;
    }
    case 'labels': {
      if (!Array.isArray(raw)) return { skip: 'valor em formato inesperado' };
      const ids = raw
        .map((id) => context.options.get(`${plan.source}:${String(id)}`))
        .filter((id): id is string => id !== undefined);
      value = [...new Set(ids)];
      break;
    }
    case 'tags': {
      const ids = (raw as string[])
        .map((tag) => context.options.get(`${TAGS_SOURCE}:${tag.toLowerCase()}`))
        .filter((id): id is string => id !== undefined);
      value = [...new Set(ids)];
      break;
    }
    case 'users': {
      if (!Array.isArray(raw)) return { skip: 'valor em formato inesperado' };
      const ids: string[] = [];
      for (const user of raw as CuUser[]) {
        const id = context.people.get((user.email ?? '').toLowerCase());
        if (id === undefined) return { skip: `pessoa sem conta no Cérebro: ${user.email ?? '?'}` };
        ids.push(id);
      }
      value = [...new Set(ids)];
      break;
    }
    case 'attachment': {
      if (!Array.isArray(raw)) return { skip: 'valor em formato inesperado' };
      const ids = (raw as { id?: string }[])
        .map((file) => context.files.get(String(file.id)))
        .filter((id): id is string => id !== undefined);
      value = [...new Set(ids)];
      break;
    }
    case 'location': {
      const address = (raw as { formatted_address?: unknown }).formatted_address;
      value = typeof address === 'string' ? cut(address, 500) : null;
      break;
    }
    case 'tasks':
    case 'list_relationship': {
      if (!Array.isArray(raw)) return null;
      const names = (raw as { name?: string }[]).map((task) => task.name ?? '').filter(Boolean);
      value = names.length > 0 ? names.join('\n').slice(0, 20_000) : null;
      break;
    }
  }
  if (value === null || value === '' || (Array.isArray(value) && value.length === 0)) return null;
  const problem = fieldValueProblem(plan.kind, config, value);
  return problem === null ? { value } : { skip: `valor recusado (${problem})` };
}

// ---- Items -----------------------------------------------------------------------

const PRIORITIES: Record<string, number> = { urgent: 1, high: 2, normal: 3, low: 4 };

export interface ItemPlan {
  title: string;
  description: string;
  stageName: string;
  priority: number | null;
  startDate: string | null;
  dueDate: string | null;
  notes: string[];
}

export const MAX_DESCRIPTION = 50_000;

export function planItem(task: CuTask, stages: StagePlan, timeZone: string): ItemPlan {
  const notes: string[] = [];
  const title = cut(task.name, 500) || '(sem título)';
  let description = (
    task.markdown_description ??
    task.text_content ??
    task.description ??
    ''
  ).trim();
  if (description.length > MAX_DESCRIPTION) {
    const note = `\n\n[Texto cortado na importação: o original tinha ${String(description.length)} caracteres.]`;
    description = `${description.slice(0, MAX_DESCRIPTION - note.length)}${note}`;
    notes.push('descrição cortada');
  }
  const statusKey = (task.status?.status ?? '').trim().toLowerCase();
  let stageNameFound = stages.byStatus.get(statusKey);
  if (stageNameFound === undefined) {
    stageNameFound = stages.drafts[0]?.name ?? 'A fazer';
    notes.push(`status "${task.status?.status ?? ''}" sem etapa: ficou em "${stageNameFound}"`);
  }
  let startDate = day(task.start_date, timeZone);
  const dueDate = day(task.due_date, timeZone);
  if (startDate !== null && dueDate !== null && startDate > dueDate) {
    notes.push('início depois do prazo: ficou só o prazo');
    startDate = null;
  }
  return {
    title,
    description,
    stageName: stageNameFound,
    priority: PRIORITIES[(task.priority?.priority ?? '').toLowerCase()] ?? null,
    startDate,
    dueDate,
    notes,
  };
}

/**
 * The order to create a list's tasks in: each parent before its subtasks. A
 * subtask of a subtask hangs from the top one (the Cérebro has one level).
 */
export function orderTasks(
  tasks: readonly CuTask[],
): { task: CuTask; parent: string | null; flattened: boolean }[] {
  const byId = new Map(tasks.map((task) => [task.id, task]));
  const top = (task: CuTask): { id: string | null; depth: number } => {
    let current = task;
    let depth = 0;
    const seen = new Set<string>([task.id]);
    while (current.parent && byId.has(current.parent) && !seen.has(current.parent)) {
      seen.add(current.parent);
      current = byId.get(current.parent) as CuTask;
      depth += 1;
    }
    return { id: depth === 0 ? null : current.id, depth };
  };
  const roots: { task: CuTask; parent: string | null; flattened: boolean }[] = [];
  const children: { task: CuTask; parent: string | null; flattened: boolean }[] = [];
  for (const task of tasks) {
    const { id, depth } = top(task);
    if (id === null) roots.push({ task, parent: null, flattened: false });
    else children.push({ task, parent: id, flattened: depth > 1 });
  }
  return [...roots, ...children];
}

/** The text of a comment, saying who wrote it in ClickUp and when. */
export function commentBody(
  author: CuUser | null | undefined,
  date: string | null | undefined,
  text: string,
  timeZone: string,
  reply = false,
): string {
  const who = author?.username ?? author?.email ?? 'alguém';
  const head = `${reply ? '↳ Resposta de' : 'De'} ${who}, em ${moment(date, timeZone)} (no ClickUp):`;
  const body = text.trim() === '' ? '(comentário sem texto)' : text.trim();
  const full = `${head}\n\n${body}`;
  return full.length <= 10_000
    ? full
    : `${full.slice(0, 9_950)}\n\n[Comentário cortado na importação.]`;
}
