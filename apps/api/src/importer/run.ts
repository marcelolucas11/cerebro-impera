import { safeFileName } from '@cerebro/shared';
import { CerebroError, type Cerebro, type Field } from './cerebro.js';
import { discard } from './http.js';
import {
  ClickUpError,
  isClickUpFile,
  type ClickUp,
  type CuAttachment,
  type CuField,
  type CuList,
  type CuTask,
} from './clickup.js';
import {
  commentBody,
  convertValue,
  cut,
  orderTasks,
  planFields,
  planItem,
  planStages,
  TAGS_SOURCE,
  type FieldPlan,
  type StagePlan,
} from './plan.js';
import type { ImportState } from './state.js';

/*
 * One space of ClickUp at a time, in two steps the maintainer runs one after
 * the other: the structure (space, folders, lists, stages, fields), then the
 * items (with values, people, checklists, comments and attachments). Between
 * the two, access is given to the people in the Cérebro, so the items can be
 * assigned to them. Every step can run again: what was brought over is skipped.
 */

export interface ImportContext {
  clickup: ClickUp;
  /** Null for a dry run: nothing is written, nothing is asked of the Cérebro. */
  cerebro: Cerebro | null;
  state: ImportState;
  timeZone: string;
  say: (line: string) => void;
}

/**
 * Text that came from ClickUp, made safe to show on a terminal and keep in a file: no
 * control characters, so a name cannot move the cursor, hide a line or change colours.
 */
export function printable(text: string): string {
  // Control characters are exactly what this removes.
  // eslint-disable-next-line no-control-regex
  return text.replace(/[\u0000-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/g, ' ');
}

export class Report {
  readonly lines: string[] = [];
  readonly warnings: string[] = [];

  line(text: string): void {
    this.lines.push(printable(text));
  }

  warn(text: string): void {
    this.warnings.push(printable(text));
  }

  text(): string {
    const out = [...this.lines];
    if (this.warnings.length > 0) {
      out.push('', `Avisos (${String(this.warnings.length)}):`);
      for (const warning of this.warnings) out.push(`- ${warning}`);
    }
    return `${out.join('\n')}\n`;
  }
}

interface ListShape {
  list: CuList;
  path: string;
  folder: string | null;
  stages: StagePlan;
  fields: CuField[];
  tasks: CuTask[];
  tags: string[];
}

interface SpaceShape {
  id: string;
  name: string;
  folders: { id: string; name: string }[];
  lists: ListShape[];
}

/** Reads a whole space from ClickUp: its folders, lists, statuses, fields and tasks. */
async function readSpace(context: ImportContext, spaceId: string): Promise<SpaceShape> {
  const { clickup, say } = context;
  const space = await clickup.space(spaceId);
  const folders = (await clickup.folders(spaceId)).filter((folder) => folder.archived !== true);
  const found: { list: CuList; folder: { id: string; name: string } | null }[] = [];
  for (const folder of folders) {
    for (const list of await clickup.folderLists(folder.id)) {
      if (list.archived !== true)
        found.push({ list, folder: folder.hidden === true ? null : folder });
    }
  }
  for (const list of await clickup.spaceLists(spaceId)) {
    if (list.archived !== true) found.push({ list, folder: null });
  }
  const lists: ListShape[] = [];
  for (const { list, folder } of found) {
    say(`Lendo a lista "${list.name}" no ClickUp…`);
    const full = list.statuses === undefined ? await clickup.list(list.id) : list;
    const tasks = (await clickup.tasks(list.id)).filter((task) => task.archived !== true);
    const tags = new Map<string, string>();
    for (const task of tasks) {
      for (const tag of task.tags ?? []) {
        if (tag.name.trim() !== '') tags.set(tag.name.trim().toLowerCase(), tag.name.trim());
      }
    }
    lists.push({
      list,
      path: folder === null ? list.name : `${folder.name} › ${list.name}`,
      folder: folder?.id ?? null,
      stages: planStages(full.statuses ?? []),
      fields: await clickup.fields(list.id),
      tasks,
      tags: [...tags.values()],
    });
  }
  return {
    id: space.id,
    name: space.name,
    folders: folders.filter((folder) => folder.hidden !== true),
    lists,
  };
}

const title = (name: string): string => cut(name, 200) || 'Sem nome';

/** Keys of what each ClickUp object became, in the importer's state. */
const key = {
  space: (id: string) => `space:${id}`,
  folder: (id: string) => `folder:${id}`,
  list: (id: string) => `list:${id}`,
  field: (list: string, source: string) => `field:${list}:${source}`,
  option: (list: string, source: string) => `option:${list}:${source}`,
  task: (id: string) => `task:${id}`,
  done: (what: string, task: string) => `done:${what}:${task}`,
  check: (id: string) => `check:${id}`,
  comment: (id: string) => `comment:${id}`,
  attachment: (id: string) => `attachment:${id}`,
};

/** The structure of one space: created (or, in a dry run, only described). */
export async function importStructure(context: ImportContext, spaceId: string): Promise<Report> {
  const { cerebro, state } = context;
  const report = new Report();
  const shape = await readSpace(context, spaceId);
  const dry = cerebro === null;
  report.line(
    `${dry ? 'Simulação da estrutura' : 'Estrutura'} do espaço "${shape.name}" (ClickUp ${shape.id})`,
  );

  let space = state.get(key.space(shape.id));
  if (!dry && space === undefined) {
    space = (await cerebro.createSpace(title(shape.name))).id;
    state.set(key.space(shape.id), space);
  }
  const folders = new Map<string, string>();
  for (const folder of shape.folders) {
    let id = state.get(key.folder(folder.id));
    if (!dry && id === undefined && space !== undefined) {
      id = (await cerebro.createFolder(space, title(folder.name))).id;
      state.set(key.folder(folder.id), id);
    }
    if (id !== undefined) folders.set(folder.id, id);
  }
  report.line(`Pastas: ${String(shape.folders.length)}. Listas: ${String(shape.lists.length)}.`);

  for (const shapeList of shape.lists) {
    const { list, stages } = shapeList;
    const planned = planFields(shapeList.fields, shapeList.tags);
    report.line('');
    report.line(
      `Lista "${shapeList.path}" (ClickUp ${list.id}): ${String(shapeList.tasks.length)} tarefas`,
    );
    report.line(
      `  Etapas: ${stages.drafts.map((stage) => `${stage.name} (${stage.kind})`).join(', ')}`,
    );
    for (const name of stages.dropped)
      report.warn(`"${shapeList.path}": status "${name}" além do limite de etapas`);
    report.line(
      `  Campos: ${
        planned.fields.map((field) => `${field.name} (${field.kind})`).join(', ') || 'nenhum'
      }`,
    );
    for (const field of planned.fields) {
      if (field.note !== undefined) report.line(`  - ${field.name}: ${field.note}`);
    }
    for (const skipped of planned.skipped) {
      report.warn(
        `"${shapeList.path}": campo "${skipped.name}" (${skipped.type}) não importado: ${skipped.reason}`,
      );
    }
    if (dry || space === undefined) continue;

    let listId = state.get(key.list(list.id));
    if (listId === undefined) {
      const folderId = shapeList.folder === null ? null : (folders.get(shapeList.folder) ?? null);
      listId = (await cerebro.createList(space, folderId, title(list.name), stages.drafts)).id;
      state.set(key.list(list.id), listId);
    }
    for (const field of planned.fields) {
      if (state.get(key.field(list.id, field.source)) !== undefined) continue;
      const config: object | undefined =
        field.kind === 'select' || field.kind === 'labels'
          ? { options: field.options.map((option) => ({ name: option.name, color: option.color })) }
          : field.config;
      const made = await cerebro.createField(listId, field.name, field.kind, config);
      for (const option of field.options) {
        const createdOption = made.config.options?.find(
          (candidate) => candidate.name.toLowerCase() === option.name.toLowerCase(),
        );
        if (createdOption === undefined) continue;
        state.set(key.option(list.id, `${field.source}:${option.source}`), createdOption.id);
        if (option.order !== undefined) {
          state.set(key.option(list.id, `${field.source}#${option.order}`), createdOption.id);
        }
      }
      state.set(key.field(list.id, field.source), made.id);
    }
  }
  report.line('');
  report.line(
    dry
      ? 'Nada foi criado. Rode sem --dry-run para criar a estrutura.'
      : 'Estrutura pronta. Dê acesso às pessoas no Cérebro e então importe os itens.',
  );
  return report;
}

interface ListContext {
  shape: ListShape;
  listId: string;
  stageIds: Map<string, string>;
  fieldPlans: { plan: FieldPlan; field: Field }[];
  options: Map<string, string>;
}

function nameOf(file: CuAttachment): string {
  const base = (file.title ?? '').trim() || `anexo-${file.id}`;
  const extension = (file.extension ?? '').replace(/[^A-Za-z0-9]/g, '').slice(0, 10);
  const named =
    extension !== '' && !base.toLowerCase().endsWith(`.${extension.toLowerCase()}`)
      ? `${base}.${extension}`
      : base;
  return safeFileName(named);
}

/** Brings one file over; answers the attachment's id in the Cérebro, or why it did not. */
async function bringFile(
  context: ImportContext,
  itemId: string,
  file: CuAttachment,
): Promise<{ id: string } | { link: string } | { problem: string }> {
  const { clickup, cerebro, state } = context;
  const known = state.get(key.attachment(file.id));
  if (known !== undefined) return { id: known };
  const url = file.url ?? '';
  if (file.is_folder === true || !isClickUpFile(url)) {
    return url === '' ? { problem: 'anexo sem endereço' } : { link: url };
  }
  if (cerebro === null) return { problem: 'simulação' };
  const download = await clickup.download(url);
  const declared = Number(file.size ?? download.header('content-length') ?? NaN);
  if (!Number.isInteger(declared) || declared <= 0) {
    await discard(download);
    return { problem: 'tamanho desconhecido' };
  }
  const made = await cerebro.upload(
    itemId,
    {
      name: nameOf(file),
      size: declared,
      type: (file.mimetype ?? download.header('content-type') ?? 'application/octet-stream').slice(
        0,
        200,
      ),
    },
    download.body,
  );
  state.set(key.attachment(file.id), made.id);
  return { id: made.id };
}

async function importTask(
  context: ImportContext,
  list: ListContext,
  entry: { task: CuTask; parent: string | null; flattened: boolean },
  people: Map<string, string>,
  report: Report,
  counts: Record<string, number>,
): Promise<void> {
  const { clickup, cerebro, state, timeZone } = context;
  const { task } = entry;
  const where = `"${list.shape.path}", tarefa ${task.id}`;
  const plan = planItem(task, list.shape.stages, timeZone);
  for (const note of plan.notes) report.warn(`${where}: ${note}`);
  if (entry.flattened) {
    report.warn(`${where}: subtarefa de subtarefa, ficou debaixo da tarefa de cima`);
    counts.flattened = (counts.flattened ?? 0) + 1;
  }
  if (cerebro === null) return;

  // The item itself.
  let itemId = state.get(key.task(task.id));
  if (itemId === undefined) {
    const stageId = list.stageIds.get(plan.stageName.toLowerCase());
    if (stageId === undefined) throw new Error(`etapa "${plan.stageName}" não existe na lista`);
    const parentId = entry.parent === null ? undefined : state.get(key.task(entry.parent));
    if (entry.parent !== null && parentId === undefined) {
      throw new Error('a tarefa de cima não foi importada');
    }
    itemId = (
      await cerebro.createItem(list.listId, {
        title: plan.title,
        ...(plan.description === '' ? {} : { description: plan.description }),
        stageId,
        ...(parentId === undefined ? {} : { parentId }),
      })
    ).id;
    state.set(key.task(task.id), itemId);
    counts.created = (counts.created ?? 0) + 1;
  } else {
    counts.again = (counts.again ?? 0) + 1;
  }

  // Attachments first: a field of files names them.
  const files = new Map<string, string>();
  if (state.get(key.done('files', task.id)) === undefined) {
    const detail = await clickup.task(task.id);
    const wanted: CuAttachment[] = [...(detail.attachments ?? [])];
    for (const value of task.custom_fields ?? []) {
      if (value.type === 'attachment' && Array.isArray(value.value)) {
        wanted.push(...(value.value as CuAttachment[]));
      }
    }
    const seen = new Set<string>();
    for (const file of wanted) {
      if (seen.has(file.id)) continue;
      seen.add(file.id);
      try {
        const brought = await bringFile(context, itemId, file);
        if ('id' in brought) {
          files.set(file.id, brought.id);
          counts.files = (counts.files ?? 0) + 1;
        } else if ('link' in brought) {
          if (state.get(key.attachment(file.id)) === undefined) {
            const made = await cerebro.addComment(
              itemId,
              `Anexo que ficou fora do ClickUp (não foi baixado): ${cut(file.title ?? '', 200)}\n${brought.link.slice(0, 2000)}`,
            );
            state.set(key.attachment(file.id), `link:${made.id}`);
          }
          counts.links = (counts.links ?? 0) + 1;
        } else {
          report.warn(
            `${where}: anexo "${file.title ?? file.id}" não importado: ${brought.problem}`,
          );
        }
      } catch (error) {
        report.warn(`${where}: anexo "${file.title ?? file.id}" não importado: ${describe(error)}`);
      }
    }
    state.set(key.done('files', task.id), '1');
  } else {
    for (const value of task.custom_fields ?? []) {
      if (value.type !== 'attachment' || !Array.isArray(value.value)) continue;
      for (const file of value.value as CuAttachment[]) {
        const id = state.get(key.attachment(file.id));
        if (id !== undefined && !id.startsWith('link:')) files.set(file.id, id);
      }
    }
  }

  // Priority, dates, values and the people on it.
  if (state.get(key.done('details', task.id)) === undefined) {
    const values: Record<string, unknown> = {};
    const raw = new Map((task.custom_fields ?? []).map((value) => [value.id, value.value]));
    for (const { plan: fieldPlan, field } of list.fieldPlans) {
      const source =
        fieldPlan.source === TAGS_SOURCE
          ? (task.tags ?? []).map((tag) => tag.name.trim())
          : raw.get(fieldPlan.source);
      const converted = convertValue(fieldPlan, field.config, source, {
        timeZone,
        people,
        options: list.options,
        files,
      });
      if (converted === null) continue;
      if ('skip' in converted) {
        report.warn(`${where}: campo "${field.name}": ${converted.skip}`);
        continue;
      }
      values[field.id] = converted.value;
    }
    const change: Record<string, unknown> = {};
    if (plan.priority !== null) change.priority = plan.priority;
    if (plan.startDate !== null) change.startDate = plan.startDate;
    if (plan.dueDate !== null) change.dueDate = plan.dueDate;
    if (Object.keys(values).length > 0) change.fields = values;
    if (Object.keys(change).length > 0) await cerebro.updateItem(itemId, change);

    const assignees: string[] = [];
    for (const person of task.assignees ?? []) {
      const id = people.get((person.email ?? '').toLowerCase());
      if (id === undefined) {
        report.warn(`${where}: responsável sem conta ativa no Cérebro: ${person.email ?? '?'}`);
      } else if (!assignees.includes(id)) {
        assignees.push(id);
      }
    }
    if (assignees.length > 0) {
      try {
        await cerebro.setAssignees(itemId, assignees);
      } catch (error) {
        report.warn(
          `${where}: responsáveis não definidos (${describe(error)}); a pessoa tem acesso à lista?`,
        );
      }
    }
    state.set(key.done('details', task.id), '1');
  }

  // The checklist, as one list of lines.
  if (state.get(key.done('checklist', task.id)) === undefined) {
    const checklists = [...(task.checklists ?? [])].sort(
      (a, b) => Number(a.orderindex ?? 0) - Number(b.orderindex ?? 0),
    );
    let lines = 0;
    for (const checklist of checklists) {
      const items = [...(checklist.items ?? [])].sort(
        (a, b) => Number(a.orderindex ?? 0) - Number(b.orderindex ?? 0),
      );
      for (const check of items) {
        lines += 1;
        if (state.get(key.check(check.id)) !== undefined) continue;
        if (lines > 100) {
          report.warn(`${where}: checklist com mais de 100 linhas; o resto ficou de fora`);
          break;
        }
        const text = checklists.length > 1 ? `${checklist.name}: ${check.name}` : check.name;
        const made = await cerebro.addCheck(itemId, cut(text, 500) || '(sem texto)');
        if (check.resolved === true) await cerebro.checkDone(made.id);
        state.set(key.check(check.id), made.id);
      }
    }
    state.set(key.done('checklist', task.id), '1');
  }

  // Comments, oldest first, each saying who wrote it and when.
  if (state.get(key.done('comments', task.id)) === undefined) {
    for (const comment of await clickup.comments(task.id)) {
      if (state.get(key.comment(comment.id)) === undefined) {
        const made = await cerebro.addComment(
          itemId,
          commentBody(comment.user, comment.date, comment.comment_text ?? '', timeZone),
        );
        state.set(key.comment(comment.id), made.id);
        counts.comments = (counts.comments ?? 0) + 1;
      }
      if (Number(comment.reply_count ?? 0) > 0) {
        for (const reply of await clickup.replies(comment.id)) {
          if (state.get(key.comment(reply.id)) !== undefined) continue;
          const made = await cerebro.addComment(
            itemId,
            commentBody(reply.user, reply.date, reply.comment_text ?? '', timeZone, true),
          );
          state.set(key.comment(reply.id), made.id);
          counts.comments = (counts.comments ?? 0) + 1;
        }
      }
    }
    state.set(key.done('comments', task.id), '1');
  }
}

function describe(error: unknown): string {
  if (error instanceof CerebroError || error instanceof ClickUpError) return error.message;
  return error instanceof Error ? error.message : 'erro desconhecido';
}

/** Stops the whole run: a sign-in that ended or a token refused will not get better. */
function fatal(error: unknown): boolean {
  return (
    (error instanceof CerebroError && error.status === 401) ||
    (error instanceof ClickUpError && error.status === 401)
  );
}

/** The items of one space, into the structure made before. */
export async function importItems(context: ImportContext, spaceId: string): Promise<Report> {
  const { cerebro, state, say } = context;
  const report = new Report();
  const shape = await readSpace(context, spaceId);
  const dry = cerebro === null;
  report.line(
    `${dry ? 'Simulação dos itens' : 'Itens'} do espaço "${shape.name}" (ClickUp ${shape.id})`,
  );
  if (!dry && state.get(key.space(shape.id)) === undefined) {
    throw new Error('a estrutura deste espaço ainda não foi importada: rode "structure" antes');
  }
  const people = new Map<string, string>();
  if (!dry) {
    for (const person of await cerebro.people()) {
      if (person.status === 'active') people.set(person.email.toLowerCase(), person.id);
    }
  }

  for (const shapeList of shape.lists) {
    const counts: Record<string, number> = {};
    const ordered = orderTasks(shapeList.tasks);
    const subtasks = ordered.filter((entry) => entry.parent !== null).length;
    report.line('');
    report.line(
      `Lista "${shapeList.path}": ${String(shapeList.tasks.length)} tarefas no ClickUp (${String(subtasks)} subtarefas)`,
    );
    let list: ListContext | null = null;
    if (!dry) {
      const listId = state.get(key.list(shapeList.list.id));
      if (listId === undefined) {
        report.warn(`"${shapeList.path}": lista nova no ClickUp; rode "structure" de novo antes`);
        continue;
      }
      const stageIds = new Map(
        (await cerebro.stages(listId)).map((stage) => [stage.name.toLowerCase(), stage.id]),
      );
      const fields = new Map((await cerebro.fields(listId)).map((field) => [field.id, field]));
      const options = new Map<string, string>();
      const fieldPlans: ListContext['fieldPlans'] = [];
      for (const plan of planFields(shapeList.fields, shapeList.tags).fields) {
        const id = state.get(key.field(shapeList.list.id, plan.source));
        const field = id === undefined ? undefined : fields.get(id);
        if (field === undefined) continue;
        fieldPlans.push({ plan, field });
        for (const option of plan.options) {
          for (const suffix of [
            `:${option.source}`,
            ...(option.order === undefined ? [] : [`#${option.order}`]),
          ]) {
            const optionId = state.get(key.option(shapeList.list.id, `${plan.source}${suffix}`));
            if (optionId !== undefined) options.set(`${plan.source}${suffix}`, optionId);
          }
        }
      }
      list = { shape: shapeList, listId, stageIds, fieldPlans, options };
    }
    const placeholder: ListContext = list ?? {
      shape: shapeList,
      listId: '',
      stageIds: new Map(),
      fieldPlans: [],
      options: new Map(),
    };
    let n = 0;
    for (const entry of ordered) {
      n += 1;
      if (n % 25 === 0)
        say(`"${shapeList.path}": ${String(n)} de ${String(ordered.length)} tarefas`);
      try {
        await importTask(context, placeholder, entry, people, report, counts);
      } catch (error) {
        if (fatal(error)) throw error;
        report.warn(
          `"${shapeList.path}", tarefa ${entry.task.id}: não importada (${describe(error)})`,
        );
        counts.failed = (counts.failed ?? 0) + 1;
      }
    }
    if (!dry) {
      report.line(
        `  Itens criados agora: ${String(counts.created ?? 0)}; já existiam: ${String(counts.again ?? 0)}; com erro: ${String(counts.failed ?? 0)}`,
      );
      report.line(
        `  Comentários: ${String(counts.comments ?? 0)}; anexos: ${String(counts.files ?? 0)}; links de anexos de fora: ${String(counts.links ?? 0)}`,
      );
    }
    if ((counts.flattened ?? 0) > 0) {
      report.line(
        `  Subtarefas de subtarefas que subiram um nível: ${String(counts.flattened ?? 0)}`,
      );
    }
  }
  report.line('');
  report.line(
    dry
      ? 'Nada foi criado. Comentários e anexos são lidos só na importação de verdade.'
      : 'Confira lado a lado com o ClickUp; rodar de novo só traz o que faltou.',
  );
  return report;
}

/** Side by side: tasks in ClickUp and items in the Cérebro, list by list. */
export async function compare(context: ImportContext, spaceId: string): Promise<Report> {
  const { cerebro, state } = context;
  if (cerebro === null) throw new Error('a conferência precisa entrar no Cérebro');
  const shape = await readSpace(context, spaceId);
  const report = new Report();
  report.line(`Conferência do espaço "${shape.name}" (ClickUp ${shape.id})`);
  for (const shapeList of shape.lists) {
    const listId = state.get(key.list(shapeList.list.id));
    if (listId === undefined) {
      report.line(
        `- "${shapeList.path}": ${String(shapeList.tasks.length)} no ClickUp, lista não importada`,
      );
      continue;
    }
    const items = await cerebro.items(listId);
    const mark = items.length === shapeList.tasks.length ? 'ok' : 'DIFERENTE';
    report.line(
      `- "${shapeList.path}": ${String(shapeList.tasks.length)} no ClickUp, ${String(items.length)} no Cérebro (${mark})`,
    );
  }
  return report;
}
