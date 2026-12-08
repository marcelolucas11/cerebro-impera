import type { FieldValue } from '@cerebro/shared';
import { requireCapability, requireOwner, requireStepUp, type Actor } from '../actor.js';
import { one, rows, run, sql, type Tx } from '../db.js';
import { HttpError, notFound } from '../http/errors.js';
import { listFields, type FieldView } from './fields.js';
import { listStages } from './stages.js';
import { listItems, openList, type ItemView } from './structure.js';

/*
 * A list taken out as a spreadsheet (CSV), D90. A critical action: the "export"
 * capability, a recent authenticator code and, unless the person is an owner or
 * the installation turned it off, an owner's approval of that one list, used
 * once within the hour. The database checks all of it again (0052).
 */

export interface ExportRequestView {
  id: string;
  listId: string;
  listName: string | null;
  requestedBy: string;
  requesterName: string | null;
  requestedAt: Date;
  decision: 'approved' | 'denied' | null;
  decidedAt: Date | null;
  usedAt: Date | null;
  /** Approved, not used, and still within its hour. */
  usable: boolean;
}

export interface ExportStatus {
  /** Whether this person may take the list out now without asking. */
  free: boolean;
  /** The latest request for this list, while it still means something. */
  request: ExportRequestView | null;
}

export const needsApproval = (): HttpError => new HttpError(403, 'export_needs_approval');

async function checks(tx: Tx, actor: Actor, listId: string): Promise<void> {
  requireCapability(actor, 'export');
  await openList(tx, actor, listId, 'view');
  requireStepUp(actor);
}

const REQUEST_COLUMNS = `r.id, r.list_id, l.name AS list_name, r.requested_by, u.name AS requester_name,
  r.requested_at, r.decision, r.decided_at, r.used_at,
  (r.decision = 'approved' AND r.used_at IS NULL
   AND r.decided_at > now() - interval '1 hour') AS usable`;

interface RequestRow {
  id: string;
  list_id: string;
  list_name: string | null;
  requested_by: string;
  requester_name: string | null;
  requested_at: Date;
  decision: 'approved' | 'denied' | null;
  decided_at: Date | null;
  used_at: Date | null;
  usable: boolean;
}

const toRequest = (row: RequestRow): ExportRequestView => ({
  id: row.id,
  listId: row.list_id,
  listName: row.list_name,
  requestedBy: row.requested_by,
  requesterName: row.requester_name,
  requestedAt: row.requested_at,
  decision: row.decision,
  decidedAt: row.decided_at,
  usedAt: row.used_at,
  usable: row.usable,
});

export async function exportStatus(tx: Tx, actor: Actor, listId: string): Promise<ExportStatus> {
  requireCapability(actor, 'export');
  await openList(tx, actor, listId, 'view');
  const free = await one<{ free: boolean }>(tx, sql`SELECT app.export_free(${listId}) AS free`);
  const latest = await one<RequestRow>(tx, {
    text: `SELECT ${REQUEST_COLUMNS}
           FROM app.export_requests r
           LEFT JOIN app.lists l ON l.id = r.list_id
           LEFT JOIN app.users u ON u.id = r.requested_by
           WHERE r.requested_by = $1 AND r.list_id = $2 AND r.requested_at > now() - interval '1 day'
           ORDER BY r.requested_at DESC LIMIT 1`,
    values: [actor.userId, listId],
  });
  return { free: free?.free === true, request: latest ? toRequest(latest) : null };
}

export async function requestExport(tx: Tx, actor: Actor, listId: string): Promise<ExportStatus> {
  await checks(tx, actor, listId);
  await run(tx, sql`SELECT app.request_export(${listId})`);
  return exportStatus(tx, actor, listId);
}

/** For owners: what waits for a decision, and what was decided in the last day. */
export async function listExportRequests(tx: Tx, actor: Actor): Promise<ExportRequestView[]> {
  requireOwner(actor);
  const found = await rows<RequestRow>(tx, {
    text: `SELECT ${REQUEST_COLUMNS}
           FROM app.export_requests r
           LEFT JOIN app.lists l ON l.id = r.list_id
           LEFT JOIN app.users u ON u.id = r.requested_by
           WHERE r.requested_at > now() - interval '1 day'
           ORDER BY r.decision IS NOT NULL, r.requested_at DESC
           LIMIT 100`,
    values: [],
  });
  return found.map(toRequest);
}

export async function decideExport(
  tx: Tx,
  actor: Actor,
  requestId: string,
  approve: boolean,
): Promise<void> {
  requireOwner(actor);
  requireStepUp(actor);
  const found = await one<{ id: string }>(
    tx,
    sql`SELECT id FROM app.export_requests WHERE id = ${requestId}`,
  );
  if (!found) throw notFound();
  await run(tx, sql`SELECT app.decide_export(${requestId}, ${approve})`);
}

export async function exportSettings(tx: Tx, actor: Actor): Promise<{ needsApproval: boolean }> {
  requireOwner(actor);
  const row = await one<{ export_needs_approval: boolean }>(
    tx,
    sql`SELECT export_needs_approval FROM app.instance_settings`,
  );
  return { needsApproval: row?.export_needs_approval !== false };
}

export async function setExportSettings(
  tx: Tx,
  actor: Actor,
  needsApproval: boolean,
): Promise<{ needsApproval: boolean }> {
  requireOwner(actor);
  requireStepUp(actor);
  await run(tx, sql`SELECT app.set_export_needs_approval(${needsApproval})`);
  return exportSettings(tx, actor);
}

/** The spreadsheet itself. Null when the person needs an approval they do not have. */
export async function exportList(
  tx: Tx,
  actor: Actor,
  listId: string,
): Promise<{ name: string; csv: string } | null> {
  await checks(tx, actor, listId);
  const allowed = await one<{ ok: boolean }>(tx, sql`SELECT app.take_export(${listId}) AS ok`);
  if (allowed?.ok !== true) return null;
  const { list } = await openList(tx, actor, listId, 'view');
  const [items, stages, fields] = await Promise.all([
    listItems(tx, actor, listId),
    listStages(tx, actor, listId),
    listFields(tx, actor, listId, { includeArchived: false }),
  ]);
  const people = new Set<string>();
  for (const item of items) {
    for (const id of item.assignees) people.add(id);
    for (const field of fields) {
      const value = item.fields[field.id];
      if (field.kind === 'people' && Array.isArray(value)) for (const id of value) people.add(id);
    }
  }
  // Names as this person may see them; anyone else is "outra pessoa".
  const named = await rows<{ id: string; name: string }>(
    tx,
    sql`SELECT id, name FROM app.users WHERE id = ANY(${[...people]}::uuid[])`,
  );
  const names = new Map(named.map((row) => [row.id, row.name]));
  const stageNames = new Map(stages.map((stage) => [stage.id, stage.name]));
  return { name: list.name, csv: toCsv(items, fields, stageNames, names) };
}

const HEADERS = ['Título', 'Etapa', 'Responsáveis', 'Prioridade', 'Início', 'Prazo', 'Criado em'];

export function toCsv(
  items: ItemView[],
  fields: FieldView[],
  stageNames: ReadonlyMap<string, string>,
  names: ReadonlyMap<string, string>,
): string {
  const nameOf = (id: string): string => names.get(id) ?? 'outra pessoa';
  const lines = [[...HEADERS, ...fields.map((field) => field.name)]];
  for (const item of items) {
    lines.push([
      item.title,
      stageNames.get(item.stageId) ?? '',
      item.assignees.map(nameOf).join(', '),
      item.priority === null ? '' : String(item.priority),
      item.startDate ?? '',
      item.dueDate ?? '',
      item.createdAt.toISOString(),
      ...fields.map((field) => fieldText(field, item.fields[field.id], item, nameOf)),
    ]);
  }
  // A BOM so spreadsheet programs read the accents right; `;` between cells and a comma
  // before the decimals, as spreadsheets in Portuguese expect; CRLF as RFC 4180 asks.
  return `\uFEFF${lines.map((line) => line.map(cell).join(';')).join('\r\n')}\r\n`;
}

function fieldText(
  field: FieldView,
  value: FieldValue | undefined,
  item: ItemView,
  nameOf: (id: string) => string,
): string {
  // A secret never leaves, not even through here: only whether it holds a value.
  if (field.kind === 'secret') return item.secrets.includes(field.id) ? 'guardado' : '';
  if (value === undefined) return '';
  const optionName = (id: string): string =>
    field.config.options?.find((option) => option.id === id)?.name ?? '';
  switch (field.kind) {
    case 'select':
      return typeof value === 'string' ? optionName(value) : '';
    case 'labels':
      return Array.isArray(value) ? value.map(optionName).join(', ') : '';
    case 'people':
      return Array.isArray(value) ? value.map(nameOf).join(', ') : '';
    case 'files':
      return Array.isArray(value) ? `${value.length} arquivo(s)` : '';
    case 'checkbox':
      return value === true ? 'sim' : 'não';
    case 'number':
      return typeof value === 'number' ? String(value).replace('.', ',') : '';
    case 'money':
      return typeof value === 'number' ? (value / 100).toFixed(2).replace('.', ',') : '';
    default:
      return Array.isArray(value) ? value.join(', ') : String(value);
  }
}

/**
 * One cell, always between quotes: a spreadsheet in Portuguese splits on `;` and reads
 * quotes only at the start of a cell, so a value with `;` inside could otherwise open a new
 * cell in the middle of it (D98). A value that a spreadsheet would take as a formula
 * (starting with =, +, -, @, a tab or a line break) is kept as text with a leading
 * apostrophe, so opening the file never runs anything someone typed into an item. A plain
 * number stays a number.
 */
export function cell(value: string): string {
  const number = /^-?\d+(,\d+)?$/.test(value);
  const safe = !number && /^[=+\-@\t\r\n]/.test(value) ? `'${value}` : value;
  return `"${safe.replace(/"/g, '""')}"`;
}
