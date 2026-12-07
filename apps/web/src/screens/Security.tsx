import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useCallback, useState, type ReactNode } from 'react';
import { api, type AuditEntry } from '../api.js';
import { actionName, ALERT_NAMES, formatBytes, formatWhen } from '../labels.js';
import { describeError } from '../messages.js';
import { useGuard } from '../stepup.js';
import { Button, Notice, useAction } from '../ui/kit.js';

/** What happened, who did it, and whether the record itself is still intact. */
export function Security({
  isOwner,
  canSeePeople,
}: {
  isOwner: boolean;
  canSeePeople: boolean;
}): ReactNode {
  const people = useQuery({ queryKey: ['users'], queryFn: api.users, enabled: canSeePeople });
  const names = new Map((people.data ?? []).map((user) => [user.id, user.name]));
  const nameOf = (id: string | null): string =>
    id === null ? 'Sistema' : (names.get(id) ?? 'Pessoa fora do seu alcance');
  return (
    <>
      <h1>Segurança</h1>
      {isOwner ? <Alerts nameOf={nameOf} /> : null}
      {isOwner ? <ExportRequests /> : null}
      <Backups />
      <Trail nameOf={nameOf} />
    </>
  );
}

function Alerts({ nameOf }: { nameOf: (id: string | null) => string }): ReactNode {
  const queryClient = useQueryClient();
  const alerts = useQuery({ queryKey: ['alerts'], queryFn: api.alerts, refetchInterval: 30_000 });
  const seen = useAction(
    useCallback(
      async (id: string) => {
        await api.acknowledgeAlert(id);
        await queryClient.invalidateQueries({ queryKey: ['alerts'] });
      },
      [queryClient],
    ),
  );
  const open = (alerts.data ?? []).filter((alert) => alert.acknowledgedAt === null);
  return (
    <section className="space">
      <h2>Alertas</h2>
      {alerts.isError ? <Notice tone="error">{describeError(alerts.error)}</Notice> : null}
      {seen.error ? <Notice tone="error">{seen.error}</Notice> : null}
      {alerts.isSuccess && open.length === 0 ? (
        <p className="field-note">Nenhum alerta em aberto.</p>
      ) : null}
      <ul className="rows">
        {open.map((alert) => (
          <li key={alert.id}>
            <span>
              <span className={`state state-${alert.severity}`}>
                {ALERT_NAMES[alert.kind] ?? alert.kind}
              </span>
              <span className="row-detail">
                {formatWhen(alert.at)}, por {nameOf(alert.actorUserId)}
              </span>
            </span>
            <Button
              variant="quiet"
              busy={seen.busy}
              onClick={() => {
                seen.run(alert.id);
              }}
            >
              Marcar como visto
            </Button>
          </li>
        ))}
      </ul>
    </section>
  );
}

function Trail({ nameOf }: { nameOf: (id: string | null) => string }): ReactNode {
  const first = useQuery({ queryKey: ['audit'], queryFn: () => api.audit() });
  const [older, setOlder] = useState<AuditEntry[]>([]);
  const [integrity, setIntegrity] = useState<{
    ok: boolean;
    checked: number;
    brokenSeq: number | null;
  } | null>(null);
  const entries = [...(first.data ?? []), ...older];
  const last = entries.at(-1);

  const more = useAction(
    useCallback(async () => {
      if (!last) return;
      const page = await api.audit(last.seq);
      setOlder((current) => [...current, ...page]);
    }, [last]),
  );
  const verify = useAction(
    useCallback(async () => {
      setIntegrity(await api.verifyAudit());
    }, []),
  );

  return (
    <section className="space">
      <h2>Registro de auditoria</h2>
      <p className="lead">
        Tudo o que muda acessos ou entra no sistema fica registrado aqui. Ninguém consegue editar ou
        apagar uma linha, nem os Donos.
      </p>
      <div className="actions">
        <Button variant="quiet" busy={verify.busy} onClick={verify.run}>
          Verificar se o registro está íntegro
        </Button>
      </div>
      {verify.error ? <Notice tone="error">{verify.error}</Notice> : null}
      {integrity ? (
        integrity.ok ? (
          <Notice tone="ok">
            Registro íntegro: {integrity.checked} entradas conferidas, nenhuma alterada ou removida.
          </Notice>
        ) : (
          <Notice tone="error">
            O registro foi adulterado a partir da entrada {integrity.brokenSeq}. Alguém com acesso
            direto ao banco de dados alterou ou removeu linhas. Trate como incidente de segurança.
          </Notice>
        )
      ) : null}
      {first.isError ? <Notice tone="error">{describeError(first.error)}</Notice> : null}
      <div className="table-wrap">
        <table>
          <thead>
            <tr>
              <th scope="col">Quando</th>
              <th scope="col">Quem</th>
              <th scope="col">O quê</th>
              <th scope="col">De onde</th>
            </tr>
          </thead>
          <tbody>
            {entries.map((entry) => (
              <tr key={entry.seq}>
                <td>{formatWhen(entry.at)}</td>
                <td>{nameOf(entry.actorUserId)}</td>
                <td>{actionName(entry.action)}</td>
                <td className="muted">{entry.ip ?? ''}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      {more.error ? <Notice tone="error">{more.error}</Notice> : null}
      {last && last.seq > 1 ? (
        <Button variant="quiet" busy={more.busy} onClick={more.run}>
          Carregar entradas mais antigas
        </Button>
      ) : null}
    </section>
  );
}

/** The copies: the last one, the next, and the last proof that they restore. */
function Backups(): ReactNode {
  const backups = useQuery({ queryKey: ['backups'], queryFn: api.backups });
  if (backups.isPending) return null;
  if (backups.isError) return <Notice tone="error">{describeError(backups.error)}</Notice>;
  const view = backups.data;
  const last = view.lastBackup;
  const test = view.lastRestoreTest;
  return (
    <section className="panel" aria-label="Cópias de segurança">
      <h2>Cópias de segurança</h2>
      {!view.configured ? (
        <p className="field-note">
          Esta instalação não tem o serviço de backup ligado. Sem ele, nenhuma cópia é feita: veja
          infra/README.md e docs/RESTORE.md.
        </p>
      ) : !view.readable ? (
        <Notice tone="error">
          Não foi possível ler a situação das cópias. Confira se o serviço de backup está rodando.
        </Notice>
      ) : (
        <dl className="backup-facts">
          <div>
            <dt>Última cópia</dt>
            <dd>
              {last === null
                ? 'Nenhuma ainda.'
                : last.ok
                  ? `${formatWhen(last.finishedAt)}, deu certo${last.bytes === null ? '' : ` (${formatBytes(last.bytes)} lidos)`}.`
                  : `${formatWhen(last.finishedAt)}, falhou: ${last.problem ?? 'sem detalhe'}`}
            </dd>
          </div>
          {last !== null && !last.ok ? (
            <div>
              <dt>Última cópia boa</dt>
              <dd>{view.lastSuccessAt === null ? 'Nenhuma.' : formatWhen(view.lastSuccessAt)}</dd>
            </div>
          ) : null}
          <div>
            <dt>Próxima</dt>
            <dd>{view.nextRunAt === null ? 'Ainda não marcada.' : formatWhen(view.nextRunAt)}</dd>
          </div>
          <div>
            <dt>Teste de restauração</dt>
            <dd>
              {test === null
                ? 'O primeiro é no dia 1 do próximo mês.'
                : test.ok
                  ? `${formatWhen(test.at)}: a cópia abriu, com ${String(test.people ?? 0)} ${test.people === 1 ? 'pessoa' : 'pessoas'} e a trilha de auditoria íntegra.`
                  : `${formatWhen(test.at)}, falhou: ${test.problem ?? 'sem detalhe'}`}
            </dd>
          </div>
        </dl>
      )}
    </section>
  );
}

/** Who asked to take a list out, and the owners' say on it (D90). */
function ExportRequests(): ReactNode {
  const queryClient = useQueryClient();
  const guard = useGuard();
  const requests = useQuery({
    queryKey: ['export-requests'],
    queryFn: api.exportRequests,
    refetchInterval: 30_000,
  });
  const settings = useQuery({ queryKey: ['export-settings'], queryFn: api.exportSettings });
  const decide = useAction(
    useCallback(
      async (id: string, approve: boolean) => {
        await guard(() => api.decideExport(id, approve));
        await queryClient.invalidateQueries({ queryKey: ['export-requests'] });
      },
      [guard, queryClient],
    ),
  );
  const change = useAction(
    useCallback(
      async (needsApproval: boolean) => {
        await guard(() => api.setExportSettings(needsApproval));
        await queryClient.invalidateQueries({ queryKey: ['export-settings'] });
      },
      [guard, queryClient],
    ),
  );
  const pending = (requests.data ?? []).filter((request) => request.decision === null);
  const decided = (requests.data ?? []).filter((request) => request.decision !== null);
  const error = decide.error ?? change.error;
  return (
    <section className="space" aria-label="Pedidos de exportação">
      <h2>Pedidos de exportação</h2>
      {settings.data !== undefined ? (
        <label className="check">
          <input
            type="checkbox"
            checked={settings.data.needsApproval}
            disabled={change.busy}
            onChange={(event) => {
              change.run(event.target.checked);
            }}
          />
          Exportar uma lista precisa da aprovação de um Dono (Donos exportam direto)
        </label>
      ) : null}
      {error ? <Notice tone="error">{error}</Notice> : null}
      {requests.isSuccess && pending.length === 0 ? (
        <p className="field-note">Nenhum pedido esperando.</p>
      ) : null}
      <ul className="rows">
        {pending.map((request) => (
          <li key={request.id}>
            <span>
              {request.requesterName ?? 'Alguém'} quer exportar{' '}
              <strong>{request.listName ?? 'uma lista'}</strong>
              <span className="row-detail">{formatWhen(request.requestedAt)}</span>
            </span>
            <span className="actions">
              <Button
                variant="quiet"
                busy={decide.busy}
                onClick={() => {
                  decide.run(request.id, true);
                }}
              >
                Aprovar
              </Button>
              <Button
                variant="quiet"
                busy={decide.busy}
                onClick={() => {
                  decide.run(request.id, false);
                }}
              >
                Recusar
              </Button>
            </span>
          </li>
        ))}
      </ul>
      {decided.length > 0 ? (
        <>
          <h3>Decididos nas últimas 24 horas</h3>
          <ul className="rows">
            {decided.map((request) => (
              <li key={request.id}>
                <span>
                  {request.requesterName ?? 'Alguém'}, {request.listName ?? 'uma lista'}:{' '}
                  {request.decision === 'approved'
                    ? request.usedAt === null
                      ? 'aprovado, ainda não baixado'
                      : 'aprovado e baixado'
                    : 'recusado'}
                </span>
              </li>
            ))}
          </ul>
        </>
      ) : null}
    </section>
  );
}
