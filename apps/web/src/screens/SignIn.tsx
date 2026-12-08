import { useCallback, useState, type ReactNode } from 'react';
import { api, ApiError, type SignInResult } from '../api.js';
import { answerWithPasskey, passkeysSupported } from '../passkey.js';
import { solve } from '../proof.js';
import { keepsOffline, setKeepsOffline } from '../offline/store.js';
import { CodeField } from '../ui/Authenticator.js';
import { AuthLayout, SIGN_IN_GATES } from '../ui/AuthLayout.js';
import { Button, Field, Form, Notice, useAction } from '../ui/kit.js';

export function SignIn({
  instanceName,
  notice,
  onPassword,
}: {
  instanceName: string;
  notice?: string | undefined;
  onPassword: (next: 'totp' | 'enroll_totp', passkey: boolean) => void;
}): ReactNode {
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  // Asked before anything is opened: on a shared computer, nothing is ever kept on it.
  const [shared, setShared] = useState(() => !keepsOffline());
  // After a few wrong passwords the server asks for a small proof of work first (D91).
  const [proving, setProving] = useState(false);
  const submit = useAction(
    useCallback(async () => {
      await setKeepsOffline(!shared);
      try {
        const { next, passkey } = await api.signIn({ email, password });
        onPassword(next, passkey === true);
      } catch (failure) {
        if (!(failure instanceof ApiError && failure.code === 'proof_required')) throw failure;
        setProving(true);
        try {
          const proof = await solve(await api.signInPuzzle());
          const { next, passkey } = await api.signIn({ email, password, proof });
          onPassword(next, passkey === true);
        } finally {
          setProving(false);
        }
      }
    }, [email, password, shared, onPassword]),
  );
  return (
    <AuthLayout instanceName={instanceName} title="Entrar" gates={SIGN_IN_GATES} current={0}>
      {notice ? <Notice tone="info">{notice}</Notice> : null}
      <Form onSubmit={submit.run}>
        <Field
          label="E-mail"
          type="email"
          value={email}
          onChange={(event) => {
            setEmail(event.target.value);
          }}
          autoComplete="username"
          autoFocus
          required
        />
        <Field
          label="Senha"
          type="password"
          value={password}
          onChange={(event) => {
            setPassword(event.target.value);
          }}
          autoComplete="current-password"
          required
        />
        <label className="check">
          <input
            type="checkbox"
            checked={shared}
            onChange={(event) => {
              setShared(event.target.checked);
            }}
          />
          Outras pessoas usam este computador
        </label>
        <p className="field-note">
          {shared
            ? 'Nada do que você abrir fica guardado neste navegador; sem conexão, o aplicativo não mostra nada.'
            : 'O que você abrir fica guardado cifrado neste navegador, para ler sem conexão, e some ao sair.'}
        </p>
        {proving ? (
          <p className="field-note" role="status">
            Houve senhas erradas há pouco: confirmando que é uma pessoa, um instante…
          </p>
        ) : null}
        {submit.error ? <Notice tone="error">{submit.error}</Notice> : null}
        <Button type="submit" busy={submit.busy} disabled={email === '' || password === ''}>
          Continuar
        </Button>
      </Form>
      <p className="field-note">
        Esqueceu a senha? Só um Dono ou ADM pode liberar um novo acesso para você.
      </p>
    </AuthLayout>
  );
}

export function SecondFactor({
  instanceName,
  passkey,
  onResult,
  onRestart,
}: {
  instanceName: string;
  /** The person has a passkey that may stand in for the code (D92). */
  passkey: boolean;
  onResult: (result: SignInResult) => void;
  onRestart: () => void;
}): ReactNode {
  const withPasskey = useAction(
    useCallback(async () => {
      const answer = await answerWithPasskey(await api.passkeySignInOptions());
      if (answer === null) return;
      onResult(await api.verify({ passkey: answer }));
    }, [onResult]),
  );
  const [mode, setMode] = useState<'code' | 'recovery'>('code');
  const [code, setCode] = useState('');
  const [recoveryCode, setRecoveryCode] = useState('');
  const submit = useAction(
    useCallback(async () => {
      onResult(
        await api.verify(mode === 'code' ? { code } : { recoveryCode: recoveryCode.trim() }),
      );
    }, [mode, code, recoveryCode, onResult]),
  );
  return (
    <AuthLayout
      instanceName={instanceName}
      title="Confirme que é você"
      gates={SIGN_IN_GATES}
      current={1}
    >
      {passkey && passkeysSupported() ? (
        <div className="actions">
          <Button busy={withPasskey.busy} onClick={withPasskey.run}>
            Entrar com a chave de acesso
          </Button>
          {withPasskey.error ? <Notice tone="error">{withPasskey.error}</Notice> : null}
          <p className="field-note">Ou digite o código do autenticador:</p>
        </div>
      ) : null}
      <Form onSubmit={submit.run}>
        {mode === 'code' ? (
          <CodeField
            value={code}
            onChange={setCode}
            label="Código de 6 dígitos do aplicativo autenticador"
          />
        ) : (
          <Field
            label="Código de recuperação"
            hint="Cada código funciona uma única vez, e os Donos são avisados quando um é usado."
            value={recoveryCode}
            onChange={(event) => {
              setRecoveryCode(event.target.value);
            }}
            className="exact-input"
            autoComplete="off"
            spellCheck={false}
            autoFocus
            required
          />
        )}
        {submit.error ? <Notice tone="error">{submit.error}</Notice> : null}
        <Button
          type="submit"
          busy={submit.busy}
          disabled={mode === 'code' ? code.length !== 6 : recoveryCode.trim().length < 8}
        >
          Entrar
        </Button>
      </Form>
      <div className="actions">
        <Button
          variant="quiet"
          onClick={() => {
            setMode(mode === 'code' ? 'recovery' : 'code');
          }}
        >
          {mode === 'code' ? 'Estou sem o celular' : 'Usar o aplicativo autenticador'}
        </Button>
        <Button variant="quiet" onClick={onRestart}>
          Entrar com outra conta
        </Button>
      </div>
    </AuthLayout>
  );
}
