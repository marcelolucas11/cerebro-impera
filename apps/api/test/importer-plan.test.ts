import { describe, expect, it } from 'vitest';
import type { CuField, CuTask } from '../src/importer/clickup.js';
import {
  color,
  commentBody,
  convertValue,
  cut,
  day,
  orderTasks,
  planFields,
  planItem,
  planStages,
  type FieldPlan,
  type ValueContext,
} from '../src/importer/plan.js';
import { printable, Report } from '../src/importer/run.js';

/*
 * How ClickUp's shapes become the Cérebro's (D97), decided before anything is
 * written: stages, fields, values, items and comments.
 */

const SP = 'America/Sao_Paulo';

describe('stages from statuses', () => {
  it('keep the order, the colour and what each one means, named as people read them', () => {
    const plan = planStages([
      { status: 'em curso', color: '#4194F6', type: 'custom', orderindex: 1 },
      { status: 'novo', color: '#ddd', type: 'open', orderindex: 0 },
      { status: 'parado', color: 'vermelho', type: 'closed', orderindex: 2 },
      { status: 'feito', color: '#6bc950', type: 'done', orderindex: 3 },
      { status: 'Em curso', color: '#000000', type: 'custom', orderindex: 4 },
    ]);
    expect(plan.drafts).toEqual([
      { name: 'Novo', color: '#dddddd', kind: 'open' },
      { name: 'Em curso', color: '#4194f6', kind: 'active' },
      { name: 'Parado', color: '#9ba6b8', kind: 'closed' },
      { name: 'Feito', color: '#6bc950', kind: 'done' },
    ]);
    expect(plan.byStatus.get('em curso')).toBe('Em curso');
  });

  it('stop at the limit and never leave a list without one', () => {
    const many = Array.from({ length: 45 }, (_, n) => ({
      status: `etapa ${String(n)}`,
      orderindex: n,
    }));
    const plan = planStages(many);
    expect(plan.drafts).toHaveLength(40);
    expect(plan.dropped).toHaveLength(5);
    expect(planStages([]).drafts).toEqual([{ name: 'A fazer', color: '#9ba6b8', kind: 'open' }]);
  });
});

describe('names and colours', () => {
  it('are cut with an ellipsis and made unique without case', () => {
    expect(cut('  um   nome\nlongo  ', 7)).toBe('um nom…');
    expect(color('#ABC')).toBe('#aabbcc');
    expect(color(null)).toBe('#9ba6b8');
  });
});

const field = (over: Partial<CuField> & { type: string }): CuField => ({
  id: over.id ?? `f-${over.type}`,
  name: over.name ?? over.type,
  ...over,
});

describe('fields', () => {
  it('map each kind ClickUp has to the nearest one, and say what stays out', () => {
    const plan = planFields(
      [
        field({ type: 'short_text', name: 'Nome' }),
        field({ type: 'text', name: 'Notas' }),
        field({
          type: 'drop_down',
          name: 'Categoria',
          type_config: {
            options: [
              { id: 'o2', name: 'Beta', color: '#ff0000', orderindex: 1 },
              { id: 'o1', name: 'Alfa', color: null, orderindex: 0 },
              { id: 'o3', name: 'alfa', orderindex: 2 },
            ],
          },
        }),
        field({
          type: 'labels',
          name: 'Canais',
          type_config: { options: [{ id: 'l1', label: 'Meta' }] },
        }),
        field({ type: 'currency', name: 'Valor', type_config: { currency_type: 'usd' } }),
        field({ type: 'emoji', name: 'Nota', type_config: { count: 20 } }),
        field({ type: 'users', name: 'Equipe' }),
        field({ type: 'attachment', name: 'Arquivos' }),
        field({ type: 'formula', name: 'Total' }),
        field({ type: 'votes', name: 'Votos' }),
        field({ type: 'short_text', name: 'nome' }),
      ],
      ['urgente', 'Revisão'],
    );
    expect(plan.fields.map((f) => [f.name, f.kind])).toEqual([
      ['Nome', 'text'],
      ['Notas', 'long_text'],
      ['Categoria', 'select'],
      ['Canais', 'labels'],
      ['Valor', 'money'],
      ['Nota', 'rating'],
      ['Equipe', 'people'],
      ['Arquivos', 'files'],
      ['Total', 'text'],
      ['nome (2)', 'text'],
      ['Etiquetas', 'labels'],
    ]);
    const supplier = plan.fields[2];
    expect(supplier?.options).toEqual([
      { source: 'o1', order: '0', name: 'Alfa', color: '#9ba6b8' },
      { source: 'o2', order: '1', name: 'Beta', color: '#ff0000' },
      { source: 'o3', order: '2', name: 'alfa (2)', color: '#9ba6b8' },
    ]);
    expect(plan.fields[4]?.config).toEqual({ currency: 'USD' });
    expect(plan.fields[5]?.config).toEqual({ max: 10 });
    expect(plan.fields[8]?.note).toContain('fórmula');
    expect(plan.fields[10]?.options.map((o) => o.name)).toEqual(['Revisão', 'urgente']);
    expect(plan.skipped).toEqual([
      { name: 'Votos', type: 'votes', reason: 'tipo sem equivalente' },
    ]);
  });

  it('stop at the limit of fields a list may have, keeping room for the tags', () => {
    const many = Array.from({ length: 65 }, (_, n) =>
      field({ id: `f${String(n)}`, type: 'number', name: `N${String(n)}` }),
    );
    const plan = planFields(many, ['x']);
    expect(plan.fields).toHaveLength(60);
    expect(plan.fields[59]?.name).toBe('Etiquetas');
    expect(plan.skipped).toHaveLength(6);
  });
});

describe('values', () => {
  const context: ValueContext = {
    timeZone: SP,
    people: new Map([['ana@exemplo.test', '11111111-1111-4111-8111-111111111111']]),
    options: new Map([
      ['f-drop_down:o1', 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'],
      ['f-drop_down#0', 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'],
      ['f-labels:l1', 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'],
      ['tags:urgente', 'cccccccc-cccc-4ccc-8ccc-cccccccccccc'],
    ]),
    files: new Map([['a1', 'dddddddd-dddd-4ddd-8ddd-dddddddddddd']]),
  };
  const plans = planFields(
    [
      'short_text',
      'text',
      'number',
      'currency',
      'date',
      'checkbox',
      'url',
      'email',
      'phone',
      'emoji',
      'users',
      'attachment',
      'location',
      'manual_progress',
      'formula',
      'tasks',
    ]
      .map((type) => field({ type }))
      .concat([
        field({
          type: 'drop_down',
          type_config: { options: [{ id: 'o1', name: 'Alfa', orderindex: 0 }] },
        }),
        field({ type: 'labels', type_config: { options: [{ id: 'l1', label: 'Meta' }] } }),
      ]),
    ['urgente'],
  ).fields;
  const plan = (type: string): FieldPlan => {
    const found = plans.find((p) => p.sourceType === type);
    if (!found) throw new Error(type);
    return found;
  };
  const config = (type: string) => {
    const p = plan(type);
    if (p.kind === 'select' || p.kind === 'labels') {
      return {
        options: [
          { id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', name: 'Alfa', color: '#9ba6b8' },
          { id: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb', name: 'Meta', color: '#9ba6b8' },
          { id: 'cccccccc-cccc-4ccc-8ccc-cccccccccccc', name: 'urgente', color: '#9ba6b8' },
        ],
      };
    }
    return p.config ?? {};
  };
  const value = (type: string, raw: unknown) =>
    convertValue(plan(type), config(type), raw, context);

  it('become what each field keeps', () => {
    expect(value('short_text', ' Olá ')).toEqual({ value: 'Olá' });
    expect(value('number', '12.5')).toEqual({ value: 12.5 });
    expect(value('currency', '1234.567')).toEqual({ value: 123457 });
    expect(value('date', String(Date.UTC(2026, 2, 10, 2)))).toEqual({ value: '2026-03-09' });
    expect(value('checkbox', 'true')).toEqual({ value: true });
    expect(value('checkbox', false)).toBeNull();
    expect(value('url', 'https://exemplo.test/a')).toEqual({ value: 'https://exemplo.test/a' });
    expect(value('phone', '+55 (55) 9 9999-0000 ramal')).toEqual({ value: '+55 (55) 9 9999-0000' });
    expect(value('emoji', 4)).toEqual({ value: 4 });
    expect(value('users', [{ id: 1, email: 'ANA@exemplo.test' }])).toEqual({
      value: ['11111111-1111-4111-8111-111111111111'],
    });
    expect(value('attachment', [{ id: 'a1' }, { id: 'a2' }])).toEqual({
      value: ['dddddddd-dddd-4ddd-8ddd-dddddddddddd'],
    });
    expect(value('location', { formatted_address: 'Rua A, 1' })).toEqual({ value: 'Rua A, 1' });
    expect(value('manual_progress', { percent_complete: 40 })).toEqual({ value: 40 });
    expect(value('formula', 99)).toEqual({ value: '99' });
    expect(value('tasks', [{ name: 'Uma' }, { name: 'Outra' }])).toEqual({ value: 'Uma\nOutra' });
    expect(value('drop_down', 'o1')).toEqual({ value: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa' });
    expect(value('drop_down', 0)).toEqual({ value: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa' });
    expect(value('labels', ['l1', 'l1', 'sumiu'])).toEqual({
      value: ['bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'],
    });
    expect(value('tags', ['Urgente'])).toEqual({ value: ['cccccccc-cccc-4ccc-8ccc-cccccccccccc'] });
  });

  it('stay out, with the reason, when the Cérebro would refuse them', () => {
    expect(value('url', 'exemplo.test sem esquema')).toEqual({
      skip: 'valor recusado (invalid_url)',
    });
    expect(value('email', 'não é e-mail')).toEqual({ skip: 'valor recusado (invalid_email)' });
    expect(value('emoji', 9)).toEqual({ skip: 'valor recusado (out_of_range)' });
    expect(value('users', [{ id: 2, email: 'fora@exemplo.test' }])).toEqual({
      skip: 'pessoa sem conta no Cérebro: fora@exemplo.test',
    });
    expect(value('drop_down', 'apagada')).toEqual({ skip: 'opção que não existe mais no ClickUp' });
    expect(value('drop_down', { id: 'o1' })).toEqual({ skip: 'valor em formato inesperado' });
    expect(value('labels', 'l1')).toEqual({ skip: 'valor em formato inesperado' });
    expect(value('text', '')).toBeNull();
    expect(value('number', 'abc')).toBeNull();
    expect(value('labels', ['sumiu'])).toBeNull();
  });
});

describe('items', () => {
  const stages = planStages([
    { status: 'a fazer', type: 'open', orderindex: 0 },
    { status: 'feito', type: 'done', orderindex: 1 },
  ]);
  const task = (over: Partial<CuTask>): CuTask => ({ id: 't', name: 'Tarefa', ...over });

  it('keep title, description, stage, priority and dates', () => {
    const plan = planItem(
      task({
        name: '  Separar   pedidos ',
        markdown_description: '**Sim**',
        text_content: 'Sim',
        status: { status: 'FEITO' },
        priority: { priority: 'urgent' },
        start_date: String(Date.UTC(2026, 2, 1, 12)),
        due_date: String(Date.UTC(2026, 2, 11, 2)),
      }),
      stages,
      SP,
    );
    expect(plan).toEqual({
      title: 'Separar pedidos',
      description: '**Sim**',
      stageName: 'Feito',
      priority: 1,
      startDate: '2026-03-01',
      dueDate: '2026-03-10',
      notes: [],
    });
  });

  it('say what they could not keep as it was', () => {
    const plan = planItem(
      task({
        name: '',
        text_content: 'x'.repeat(60_000),
        status: { status: 'sumiu' },
        start_date: String(Date.UTC(2026, 5, 1, 12)),
        due_date: String(Date.UTC(2026, 4, 1, 12)),
      }),
      stages,
      SP,
    );
    expect(plan.title).toBe('(sem título)');
    expect(plan.description).toHaveLength(50_000);
    expect(plan.description).toContain('o original tinha 60000 caracteres');
    expect(plan.stageName).toBe('A fazer');
    expect(plan.startDate).toBeNull();
    expect(plan.dueDate).toBe('2026-05-01');
    expect(plan.notes).toHaveLength(3);
  });

  it('come parents first; a subtask of a subtask hangs from the top one', () => {
    const order = orderTasks([
      task({ id: 'neta', parent: 'filha' }),
      task({ id: 'filha', parent: 'mae' }),
      task({ id: 'mae' }),
      task({ id: 'orfa', parent: 'de-outra-lista' }),
    ]);
    expect(order.map((entry) => [entry.task.id, entry.parent, entry.flattened])).toEqual([
      ['mae', null, false],
      ['orfa', null, false],
      ['neta', 'mae', true],
      ['filha', 'mae', false],
    ]);
  });

  it('turn a comment into one that says who wrote it and when', () => {
    const body = commentBody(
      { id: 1, username: 'Ana' },
      String(Date.UTC(2026, 0, 2, 13, 5)),
      ' oi ',
      SP,
    );
    expect(body).toBe('De Ana, em 02/01/2026, 10:05 (no ClickUp):\n\noi');
    expect(commentBody(null, null, '', SP, true)).toBe(
      '↳ Resposta de alguém, em data desconhecida (no ClickUp):\n\n(comentário sem texto)',
    );
    expect(commentBody(null, null, 'y'.repeat(20_000), SP).length).toBeLessThanOrEqual(10_000);
    expect(day('não', SP)).toBeNull();
  });
});

describe('what is shown and kept of names from ClickUp', () => {
  it('has no control characters that could move or hide what the terminal shows', () => {
    const report = new Report();
    report.line('Lista "\u001b[2J\u001b[31mapagou\u0007" e ‮oculto');
    report.warn('aviso\r\ncom quebra');
    // Control characters are exactly what this looks for.
    // eslint-disable-next-line no-control-regex
    expect(report.text()).not.toMatch(/[\u0000-\u0009\u000b-\u001f\u007f-\u009f‪-‮]/);
    expect(printable('normal, com acentuação')).toBe('normal, com acentuação');
  });
});
