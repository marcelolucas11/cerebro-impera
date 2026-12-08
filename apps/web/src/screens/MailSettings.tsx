import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useCallback, useState, type ReactNode } from 'react';
import { api, type MailSettings as Settings } from '../api.js';
import { describeError } from '../messages.js';
import { useGuard } from '../stepup.js';
import { Button, Field, Form, Notice, Select, useAction } from '../ui/kit.js';

const EMPTY: Settings = {
  host: '',
  port: 587,
  security: 'starttls',
  username: '',
  hasPassword: false,
  fromAddress: '',
  extraRecipients: [],
  weeklyReport: false,
};

/**
 * The weekly report by e-mail (D95), for owners: the company's mail server and who else gets
 * it. The password is kept sealed and never shown again; sensitive lists stay out of the e-mail.
 */
export function MailSettings(): ReactNode {
  const settings = useQuery({ queryKey: ['mail-settings'], queryFn: api.mailSettings });
  if (settings.isPending) return null;
  if (settings.isError) return <Notice tone="error">{describeError(settings.error)}</Notice>;
  return <MailForm initial={settings.data ?? EMPTY} />;
}

function MailForm({ initial }: { initial: Settings }): ReactNode {
  const queryClient = useQueryClient();
  const guard = useGuard();
  const [draft, setDraft] = useState(initial);
  const [password, setPassword] = useState('');
  const [extra, setExtra] = useState(initial.extraRecipients.join(', '));
  const [done, setDone] = useState<string | null>(null);
  const save = useAction(
    useCallback(async () => {
      const saved = await guard(() =>
        api.setMailSettings({
          host: draft.host.trim(),
          port: draft.port,
          security: draft.security,
          username: draft.username.trim(),
          ...(password === '' ? {} : { password }),
          fromAddress: draft.fromAddress.trim(),
          extraRecipients: extra
            .split(/[,;\s]+/)
            .map((address) => address.trim())
            .filter((address) => address !== ''),
          weeklyReport: draft.weeklyReport,
        }),
      );
      setPassword('');
      if (saved !== null) setDraft(saved);
      setDone('Salvo.');
      await queryClient.invalidateQueries({ queryKey: ['mail-settings'] });
    }, [guard, draft, password, extra, queryClient]),
  );
  const test = useAction(
    useCallback(async () => {
      await guard(() => api.testMail());
      setDone('E-mail de teste enviado para você.');
    }, [guard]),
  );
  const error = save.error ?? test.error;
  return (
    <section className="panel" aria-label="Relatório por e-mail">
      <h2>Relatório por e-mail</h2>
      <p className="field-note">
        Toda segunda-feira o relatório da semana vai para os Donos e para os endereços abaixo, pelo
        servidor de e-mail da empresa. Listas sensíveis ficam fora do e-mail. O servidor é dado pelo
        nome (por exemplo smtp.suaempresa.com.br). Trocar o servidor, a porta ou o usuário pede a
        senha de novo.
      </p>
      <Form onSubmit={save.run}>
        <Field
          label="Servidor de e-mail (SMTP)"
          value={draft.host}
          onChange={(event) => {
            setDraft({ ...draft, host: event.target.value });
          }}
          autoComplete="off"
          required
        />
        <Select
          label="Porta"
          value={String(draft.port) as '25' | '465' | '587' | '2525'}
          options={[
            { value: '587', label: '587' },
            { value: '465', label: '465' },
            { value: '25', label: '25' },
            { value: '2525', label: '2525' },
          ]}
          onChange={(value) => {
            setDraft({ ...draft, port: Number(value) });
          }}
        />
        <Select
          label="Segurança"
          value={draft.security}
          options={[
            { value: 'starttls', label: 'STARTTLS (normalmente na porta 587)' },
            { value: 'tls', label: 'TLS direto (normalmente na porta 465)' },
          ]}
          onChange={(value) => {
            setDraft({ ...draft, security: value === 'tls' ? 'tls' : 'starttls' });
          }}
        />
        <Field
          label="Usuário"
          value={draft.username}
          onChange={(event) => {
            setDraft({ ...draft, username: event.target.value });
          }}
          autoComplete="off"
        />
        <Field
          label="Senha"
          type="password"
          hint={
            draft.hasPassword
              ? 'Já guardada, cifrada. Deixe em branco para manter a mesma.'
              : 'Guardada cifrada; não aparece de novo.'
          }
          value={password}
          onChange={(event) => {
            setPassword(event.target.value);
          }}
          autoComplete="new-password"
        />
        <Field
          label="Remetente"
          type="email"
          value={draft.fromAddress}
          onChange={(event) => {
            setDraft({ ...draft, fromAddress: event.target.value });
          }}
          required
        />
        <Field
          label="Também recebem (até 5, separados por vírgula)"
          hint="Por exemplo, um gerente que não usa o aplicativo. Os Donos recebem um alerta quando alguém novo entra aqui."
          value={extra}
          onChange={(event) => {
            setExtra(event.target.value);
          }}
          autoComplete="off"
        />
        <label className="check">
          <input
            type="checkbox"
            checked={draft.weeklyReport}
            onChange={(event) => {
              setDraft({ ...draft, weeklyReport: event.target.checked });
            }}
          />
          Enviar o relatório semanal por e-mail
        </label>
        {error ? (
          <Notice tone="error">{error}</Notice>
        ) : done ? (
          <Notice tone="ok">{done}</Notice>
        ) : null}
        <div className="actions">
          <Button type="submit" busy={save.busy}>
            Salvar
          </Button>
          <Button
            variant="quiet"
            busy={test.busy}
            onClick={test.run}
            disabled={!initial.hasPassword && initial.host === ''}
          >
            Enviar um teste para mim
          </Button>
        </div>
      </Form>
    </section>
  );
}
