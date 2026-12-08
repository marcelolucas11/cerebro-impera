# Infraestrutura

`compose.yaml` descreve uma instalação: PostgreSQL, API e o serviço de envios numa rede interna sem
rota para fora e, se ligados, antivírus, atualizador, backup e formulários públicos.

> Para instalar numa empresa, do zero até o primeiro Dono, siga [`docs/INSTALL.md`](../docs/INSTALL.md).
> Este arquivo explica cada serviço e o que protege o quê.

## Subir localmente

```sh
docker build --file apps/api/Dockerfile --tag cerebro-api:local .
CEREBRO_PUBLIC_ORIGIN=https://cerebro.exemplo.test docker compose --file infra/compose.yaml up --detach
```

No primeiro start:

1. `init` gera os segredos da instância no volume `config`, uma pasta por serviço (`api`, `db`,
   `updater`, `backup`, `forms`, `sender`, e `setup` para o token de instalação, a única em que a API
   escreve). Não existe senha padrão, e eles nunca são sobrescritos. Uma instalação de antes das
   pastas tem os arquivos mudados de lugar no próximo start.
2. `postgres` nasce com a senha de administrador lida desse volume.
3. `migrate` aplica as migrações e define as senhas dos quatro papéis de serviço (API, entrada,
   formulários e envios).
4. `api` sobe e, como ainda não há Dono, grava um token de instalação de uso único em
   `/opt/cerebro/config/setup/setup-token`. Sem esse token ninguém consegue reivindicar a instalação:

   ```sh
   docker compose --file infra/compose.yaml exec api cat /opt/cerebro/config/setup/setup-token
   ```

## Anexos e antivírus

Os anexos ficam no volume `files`, cifrados arquivo a arquivo; só a API o monta. Enquanto
`CEREBRO_ANTIVIRUS` estiver vazio, enviar anexos fica desligado. Para ligar com o ClamAV:

```sh
CEREBRO_ANTIVIRUS=clamd://clamav:3310 CEREBRO_PUBLIC_ORIGIN=https://cerebro.exemplo.test \
  docker compose --file infra/compose.yaml --profile antivirus up --detach
```

O ClamAV precisa de 1,2 a 1,5 GB de memória e leva alguns minutos no primeiro start para baixar
as assinaturas; até lá, os arquivos esperam "em verificação". `CEREBRO_ANTIVIRUS=off` liga os
anexos sem antivírus, e cada arquivo aparece como "não verificado pelo antivírus".

## O que protege o quê

| Medida                                                              | Efeito                                                                |
| ------------------------------------------------------------------- | --------------------------------------------------------------------- |
| Rede `db` interna, banco sem `ports`                                | o PostgreSQL não é alcançável de fora nem alcança a internet          |
| Rede `scan` interna, antivírus sem `ports`                          | só a API fala com o antivírus; ele só sai para buscar assinaturas     |
| Volume `files` montado só na API, arquivos cifrados                 | uma cópia do disco não revela o conteúdo dos anexos                   |
| API publicada só em `127.0.0.1`                                     | só o proxy reverso do próprio servidor fala com ela                   |
| `read_only`, `cap_drop: ALL`, `no-new-privileges`, usuário sem root | uma falha na API não altera o código nem ganha privilégio no servidor |
| Segredos só no volume `config`                                      | nada sensível no repositório, na imagem ou em variáveis de ambiente   |
| Cada serviço monta só a sua pasta de `config`                       | a API, exposta à internet, não tem a senha de administrador do banco  |
| Atualizador numa rede de saída só dele                              | nenhum outro serviço alcança a porta dele                             |
| Antivírus sem permissões de root além do mínimo, numa rede só dele  | um arquivo que engane o ClamAV não alcança os outros serviços         |
| Política da página com Trusted Types                                | nenhum texto vira código na página, nem por erro de uma biblioteca    |
| Limites de memória e de processos                                   | um problema aqui não derruba outros sistemas no mesmo servidor        |

## Proxy reverso: endereço de quem chega

Os limites por endereço (tentativas de entrada, requisições por minuto, envios de formulário)
dependem de saber o endereço real de quem chega. A API confia só no número de proxies dito em
`CEREBRO_TRUST_PROXY` (normalmente 1) e lê o `X-Forwarded-For` da direita para a esquerda, então o
que o próprio cliente escrever nesse cabeçalho não conta. O Caddy já faz o certo. No Nginx, use
`proxy_set_header X-Forwarded-For $remote_addr;` (ou `$proxy_add_x_forwarded_for`, que também
funciona com 1 salto). Endereços IPv6 contam por bloco /64. Com dois proxies na frente (uma CDN e
o proxy do servidor, por exemplo), ponha `CEREBRO_TRUST_PROXY=2` no `.env`.

A API fica sozinha na rede da porta dela: os formulários e as cópias têm redes próprias, e de lá
não se chega à API para se fazer passar pelo proxy.

## Proxy reverso: atualizações em tempo real

A rota `/api/events` é um fluxo de eventos que fica aberto enquanto a página está aberta. O proxy
precisa repassar cada evento na hora, sem guardar em memória, e não pode cortar a conexão antes de
um minuto parada (a API manda um sinal a cada 25 segundos). No Nginx: `proxy_buffering off;` e
`proxy_read_timeout 120s;` nessa rota (a API também envia `X-Accel-Buffering: no`). O Caddy já
repassa na hora. Sem isso a página continua funcionando, só sem atualizar sozinha.

## Guardar com cuidado

O volume `config` contém a chave da instância. **Sem ela, os segundos fatores, os campos secretos
e os anexos não podem ser lidos**, e um backup do banco sozinho não basta para restaurar: o volume
`files` precisa ir junto.
Ela precisa de cópia própria, em lugar separado do backup do banco.

## Atualizar pelo aplicativo

O atualizador é opcional e fica no perfil `updater`. Ele é o único serviço com o socket do
Docker. Só a API fala com ele, por requisições assinadas com a chave `updater-key`, que o `init`
gera no volume de configuração. Ele só instala versões publicadas pelo fluxo `release.yml` do
repositório indicado e assinadas por ele. Desenho em `docs/design/atualizador.md`.

1. Neste diretório, o arquivo `.env` (que o compose lê sozinho) diz a imagem e a versão em uso,
   além das configurações da instalação. O atualizador troca só as duas primeiras linhas abaixo:

   ```sh
   CEREBRO_IMAGE=ghcr.io/<dono>/<repositório>/api@sha256:<digest da release>
   CEREBRO_VERSION=1.2.3
   CEREBRO_UPDATER_IMAGE=ghcr.io/<dono>/<repositório>/updater@sha256:<digest da release>
   CEREBRO_UPDATE_REPOSITORY=<dono>/<repositório>
   CEREBRO_UPDATER_URL=http://updater:8080
   CEREBRO_PUBLIC_ORIGIN=https://cerebro.exemplo.com
   ```

2. Suba com o perfil:

   ```sh
   docker compose --file infra/compose.yaml --profile updater up --detach
   ```

3. A seção **Atualizações** aparece para os Donos. "Procurar atualização" lê as releases.
   "Atualizar agora" pede o código do autenticador e faz o resto, nesta ordem:
   - copia o banco para o volume `backups`;
   - confere as assinaturas;
   - troca a imagem;
   - migra;
   - confere a saúde;
   - volta para a versão anterior se algo falhar.

Este diretório precisa pertencer ao root (o atualizador grava o `.env`). Antes de qualquer
mudança no servidor, faça um snapshot da VPS.

### Publicar uma versão (mantenedores)

1. No GitHub, crie o ambiente `release` com aprovação obrigatória de um mantenedor.
2. Publique uma release com a tag da versão (`v1.2.3`). O fluxo `release.yml` espera a aprovação.
   Depois disso:
   - constrói as imagens e as publica no GHCR por digest;
   - assina as imagens sem chave guardada;
   - gera o SBOM;
   - anexa à release o manifesto assinado.
3. `infra/release/min-from` diz a versão mais antiga de onde se pode chegar à nova. Suba esse
   número quando uma migração exigir uma versão intermediária.

## Cópias de segurança

O backup é opcional e fica no perfil `backup`. Todo dia, na hora de `CEREBRO_BACKUP_HOUR` (03h por
padrão, no fuso `TZ`), ele copia o banco, os anexos e a configuração para o repositório do restic
em `CEREBRO_BACKUP_REPOSITORY`. Tudo é cifrado antes de sair do servidor e guardado por um ano. No
dia 1 de cada mês, ele prova que a cópia restaura. Desenho em `docs/design/backup.md`; restauração
em `docs/RESTORE.md`.

```sh
# no .env deste diretório:
CEREBRO_BACKUP_IMAGE=ghcr.io/<dono>/<repositório>/backup@sha256:<digest>   # ou cerebro-backup:local
CEREBRO_BACKUP_STATUS=/opt/cerebro/backup-status/backup.json
CEREBRO_BACKUP_REPOSITORY=rclone:<remoto>:<pasta>   # sem isso, um volume local (só para testar)
TZ=America/Sao_Paulo

docker compose --file infra/compose.yaml --profile backup up --detach
```

- Para o Google Drive, use uma conta exclusiva para backups, com 2FA. Ponha o `rclone.conf` dela
  na pasta `backup` do volume de configuração (`backup/rclone.conf`, dono 1000, permissão 600),
  que só o serviço das cópias monta.
- Copie a chave das cópias para o cofre e para o papel logo depois de instalar (`docs/RESTORE.md`,
  passo 1).
- Para conferir uma instalação nova, `CEREBRO_BACKUP_NOW=backup+test` faz uma cópia e o teste logo
  ao subir.

## Envios: avisos no celular e relatório por e-mail

O serviço `sender` sobe sempre, junto com a API. Ele não publica porta nenhuma: a cada meio minuto
manda os avisos que esperam um celular e, a cada dez minutos, o relatório semanal por e-mail, se os
Donos ligaram o envio e há um relatório novo.

- Monta só a pasta `sender` da configuração: a senha de um papel do banco que não lê tabela
  nenhuma, só chama as cinco funções desses envios, e as duas chaves que eles usam (derivadas da
  chave da instância, que ele não vê).
- A API não chama mais essas funções. Uma API tomada não lê por elas os avisos e os relatórios das
  outras pessoas (D96).
- Sai para os serviços de push (Google, Mozilla, Apple, Microsoft) e para o servidor de e-mail
  por uma rede só dele, e fica numa rede só com o banco: não alcança a API. O e-mail de teste,
  pedido na tela, sai da API.
- Se ele parar, nada se perde: o que não saiu sai quando ele voltar (avisos de até uma hora,
  relatório de até uma semana).

## Importar do ClickUp

Opcional, no perfil `import`, para quem vem do ClickUp. Roda à mão, no servidor, um espaço por vez.
Os dados vão direto do ClickUp para o Cérebro e não passam por nenhum outro computador.

- Pede na hora o token pessoal do ClickUp (começa com `pk_`), que não aparece nem fica guardado.
  Pede também o e-mail, a senha e o código de um Dono do Cérebro.
- Entra pela mesma API da página: tudo o que cria passa pelas mesmas regras, fica no histórico e
  na auditoria em nome desse Dono.
- Na primeira vez, o aparelho da importação precisa ser aprovado na página **Aparelhos**.
- Guarda no volume `import` os ids do que trouxe e o cookie do aparelho. Por isso pode rodar de
  novo: traz só o que faltou, sem duplicar nada. Os relatórios de cada passo também ficam lá.
- Não monta a configuração nem os anexos e não alcança o banco. Sai para o ClickUp por uma rede só
  dela.

```sh
cd infra
# Os espaços que o token vê, com o número de cada um:
docker compose --profile import run --rm import spaces
# 1. A estrutura: espaço, pastas, listas, etapas e campos. Primeiro só simulando:
docker compose --profile import run --rm import structure 901234 --dry-run
docker compose --profile import run --rm import structure 901234
# 2. No Cérebro, dê às pessoas acesso às listas novas (para receberem os itens).
# 3. Os itens: valores, responsáveis, checklist, comentários e anexos.
docker compose --profile import run --rm import items 901234 --dry-run
docker compose --profile import run --rm import items 901234
# 4. Lado a lado: tarefas no ClickUp e itens no Cérebro, lista por lista.
docker compose --profile import run --rm import check 901234
```

Cada passo mostra um relatório e o guarda no volume `import`, com tudo o que ficou de fora e por quê.
O que vira o quê:

- Status viram etapas, com a cor e o tipo.
- Tags viram o campo "Etiquetas".
- Prioridade, início e prazo são datas no fuso `TZ` do `.env`.
- Subtarefas ficam num nível só: uma subtarefa de subtarefa fica debaixo da tarefa de cima.
- Cada comentário começa com quem escreveu e quando, no ClickUp.
- Anexos guardados no ClickUp são baixados e verificados como qualquer envio. Os que ficam em
  outro lugar (Google Drive, por exemplo) viram um comentário com o link.
- Responsáveis e campos de pessoa são ligados pelo e-mail: crie as pessoas no Cérebro antes.
- Campos sem equivalente (votos, botões, progresso automático) ficam de fora e aparecem no
  relatório.

## Formulários públicos

Opcionais, no perfil `forms`. Cada lista pode ter formulários que qualquer pessoa com o endereço
preenche, e a resposta chega como item da lista. Eles ficam num endereço próprio (um subdomínio,
por exemplo `formularios.exemplo.com`), servido por um serviço à parte que só mostra e envia
formulários.

- O serviço monta só a pasta `forms` da configuração. Ela tem a senha de um papel do banco que não
  lê tabela nenhuma, só chama as funções dos formulários, e a chave do carimbo contra robôs.
- Ele não vê a chave da instância, as outras senhas nem os anexos.
- Precisa do Docker 26 ou mais novo (volume com `subpath`).

```sh
# no .env deste diretório:
CEREBRO_FORMS_ORIGIN=https://formularios.exemplo.com

docker compose --file infra/compose.yaml --profile forms up --detach
```

No proxy reverso, o subdomínio dos formulários aponta para `127.0.0.1:3001`, com TLS, e repassa o
`Host` original e o `X-Forwarded-For`. O endereço do aplicativo continua apontando para a porta 3000. Os dois nunca dividem o mesmo nome. Desenho em `docs/design/white-label.md`, seção 3.
