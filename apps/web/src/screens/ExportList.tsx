import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useCallback, type ReactNode } from 'react';
import { api, type ExportRequest } from '../api.js';
import { useGuard } from '../stepup.js';
import { Button, Notice, useAction } from '../ui/kit.js';

const clock = new Intl.DateTimeFormat('pt-BR', { hour: '2-digit', minute: '2-digit' });

/*
 * Taking the list out as a spreadsheet (D90). Always with the authenticator code; for anyone
 * who is not an owner, and while the installation keeps it so, after an owner approved this
 * one list: the approval is used once, within the hour.
 */
export function ExportList({ listId, listName }: { listId: string; listName: string }): ReactNode {
  const guard = useGuard();
  const queryClient = useQueryClient();
  const status = useQuery({
    queryKey: ['export-status', listId],
    queryFn: () => api.exportStatus(listId),
    refetchInterval: 30_000,
  });
  const refresh = useCallback(
    () => queryClient.invalidateQueries({ queryKey: ['export-status', listId] }),
    [queryClient, listId],
  );
  const download = useAction(
    useCallback(async () => {
      const sheet = await guard(() => api.exportSheet(listId));
      const address = URL.createObjectURL(sheet);
      const link = document.createElement('a');
      link.href = address;
      link.download = `${listName}.csv`;
      link.rel = 'noopener';
      document.body.append(link);
      link.click();
      link.remove();
      setTimeout(() => {
        URL.revokeObjectURL(address);
      }, 10_000);
      await refresh();
    }, [guard, listId, listName, refresh]),
  );
  const ask = useAction(
    useCallback(async () => {
      await guard(() => api.requestExport(listId));
      await refresh();
    }, [guard, listId, refresh]),
  );

  if (status.data === undefined) return null;
  const request = status.data.request;
  const pending = request !== null && request.decision === null;
  const canTake = status.data.free || request?.usable === true;
  const error = download.error ?? ask.error;
  return (
    <section className="space" aria-label="Exportar esta lista">
      <h2>Exportar</h2>
      {canTake ? (
        <>
          <p className="muted">
            {status.data.free
              ? 'Uma planilha (CSV) com o que você vê desta lista. Segredos não saem, só se há um guardado.'
              : 'Um Dono aprovou: baixe uma vez, até uma hora depois da aprovação.'}
          </p>
          <Button variant="quiet" busy={download.busy} onClick={download.run}>
            Baixar planilha
          </Button>
        </>
      ) : (
        <>
          <p className="muted">{describe(request)}</p>
          {pending ? null : (
            <Button variant="quiet" busy={ask.busy} onClick={ask.run}>
              Pedir para exportar
            </Button>
          )}
        </>
      )}
      {error ? <Notice tone="error">{error}</Notice> : null}
    </section>
  );
}

function describe(request: ExportRequest | null): string {
  if (request === null) {
    return 'Exportar esta lista precisa da aprovação de um Dono. Depois de aprovado, você baixa uma vez, em até uma hora.';
  }
  if (request.decision === null) {
    return `Pedido enviado às ${clock.format(new Date(request.requestedAt))}. Um Dono precisa aprovar.`;
  }
  if (request.decision === 'denied')
    return 'Um Dono recusou o último pedido. Você pode pedir de novo.';
  return request.usedAt === null
    ? 'A aprovação passou da hora. Peça de novo.'
    : 'Você já baixou com a última aprovação. Peça de novo para exportar outra vez.';
}
