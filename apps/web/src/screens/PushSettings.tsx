import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useCallback, useEffect, useState, type ReactNode } from 'react';
import { api, ApiError } from '../api.js';
import { describeError } from '../messages.js';
import { Button, Notice, useAction } from '../ui/kit.js';

const KINDS: [string, string][] = [
  ['assigned', 'Quando um item passa para mim'],
  ['mentioned', 'Quando alguém me menciona'],
  ['commented', 'Comentários nos meus itens'],
  ['due_today', 'Itens que vencem hoje'],
  ['overdue', 'Itens atrasados'],
  ['automation', 'Avisos de regras'],
];

const supported = (): boolean =>
  'serviceWorker' in navigator && 'PushManager' in window && 'Notification' in window;

function keyBytes(text: string): Uint8Array<ArrayBuffer> {
  const base64 = text.replace(/-/g, '+').replace(/_/g, '/');
  const binary = atob(base64 + '='.repeat((4 - (base64.length % 4)) % 4));
  const bytes = new Uint8Array(new ArrayBuffer(binary.length));
  for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

async function currentSubscription(): Promise<PushSubscription | null> {
  const registration = await navigator.serviceWorker.getRegistration();
  return registration ? registration.pushManager.getSubscription() : null;
}

/**
 * Notices on the phone (D93): turned on per device, for the kinds each person chooses. The
 * text is sealed for this browser; an item of a sensitive list arrives with no title.
 */
export function PushSettings(): ReactNode {
  const queryClient = useQueryClient();
  const settings = useQuery({ queryKey: ['push'], queryFn: api.pushSettings });
  const [here, setHere] = useState<string | null>(null);
  const [kinds, setKinds] = useState<Set<string> | null>(null);
  const [saved, setSaved] = useState(false);

  useEffect(() => {
    if (!supported()) return;
    void currentSubscription().then((subscription) => {
      setHere(subscription?.endpoint ?? null);
    });
  }, []);

  const refresh = useCallback(
    () => queryClient.invalidateQueries({ queryKey: ['push'] }),
    [queryClient],
  );
  const turnOn = useAction(
    useCallback(async () => {
      if (settings.data === undefined) return;
      if ((await Notification.requestPermission()) !== 'granted') {
        throw new ApiError(0, 'push_blocked');
      }
      const registration = await navigator.serviceWorker.ready;
      const subscription = await registration.pushManager.subscribe({
        userVisibleOnly: true,
        applicationServerKey: keyBytes(settings.data.publicKey),
      });
      await api.subscribePush(subscription.toJSON());
      setHere(subscription.endpoint);
      await refresh();
    }, [settings.data, refresh]),
  );
  const turnOff = useAction(
    useCallback(async () => {
      const subscription = await currentSubscription();
      if (subscription) {
        await api.unsubscribePush(subscription.endpoint);
        await subscription.unsubscribe();
      }
      setHere(null);
      await refresh();
    }, [refresh]),
  );
  const save = useAction(
    useCallback(async () => {
      if (kinds === null) return;
      await api.setPushKinds([...kinds]);
      setSaved(true);
      await refresh();
    }, [kinds, refresh]),
  );

  const chosen = kinds ?? new Set(settings.data?.kinds ?? []);
  const on = here !== null && (settings.data?.endpoints.includes(here) ?? false);
  const error = turnOn.error ?? turnOff.error ?? save.error;
  return (
    <section className="panel" aria-label="Avisos no celular">
      <h2>Avisos no celular</h2>
      {!supported() ? (
        <p className="field-note">
          Este navegador não recebe avisos. No iPhone e no iPad (iOS 16.4 ou mais novo), adicione o
          aplicativo à Tela de Início e abra por lá.
        </p>
      ) : (
        <>
          <p className="field-note">
            {on
              ? 'Este aparelho recebe avisos, mesmo com o aplicativo fechado.'
              : 'Ligue para receber avisos neste aparelho, mesmo com o aplicativo fechado.'}{' '}
            Itens de listas sensíveis chegam sem o título.
          </p>
          {on ? (
            <Button variant="quiet" busy={turnOff.busy} onClick={turnOff.run}>
              Parar os avisos neste aparelho
            </Button>
          ) : (
            <Button busy={turnOn.busy} onClick={turnOn.run} disabled={settings.data === undefined}>
              Receber avisos neste aparelho
            </Button>
          )}
        </>
      )}
      {settings.isError ? <Notice tone="error">{describeError(settings.error)}</Notice> : null}
      <fieldset className="checks">
        <legend>Quais avisos (vale para todos os seus aparelhos)</legend>
        {KINDS.map(([kind, label]) => (
          <label className="check" key={kind}>
            <input
              type="checkbox"
              checked={chosen.has(kind)}
              onChange={(event) => {
                const next = new Set(chosen);
                if (event.target.checked) next.add(kind);
                else next.delete(kind);
                setKinds(next);
                setSaved(false);
              }}
            />
            {label}
          </label>
        ))}
      </fieldset>
      {error ? (
        <Notice tone="error">{error}</Notice>
      ) : saved ? (
        <Notice tone="ok">Salvo.</Notice>
      ) : null}
      <Button variant="quiet" busy={save.busy} disabled={kinds === null} onClick={save.run}>
        Salvar quais avisos
      </Button>
    </section>
  );
}
