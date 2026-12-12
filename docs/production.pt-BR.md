# Levar para produção

*[English](production.md)*

O README ensina a subir. Este documento é sobre subir e não se arrepender.

## Antes de abrir a porta

A API cobra as três primeiras sozinha. As demais não têm como cobrar.

**Segredos próprios.** Em `NODE_ENV=production` o processo se recusa a nascer com
os valores de desenvolvimento deste repositório — eles estão no
`docker-compose.yml` e no `.env.example`, e quem os lê forja um cookie de sessão e
decifra o auth state de todas as sessões.

```bash
openssl rand -base64 32
```

```bash
openssl rand -base64 48
```

**`METRICS_TOKEN` definido.** Sem ele, `/metrics` entrega volume de mensagens,
número de sessões e saúde da operação a quem alcançar a porta. A API avisa no
boot quando falta.

**`TRUST_PROXY` conforme a topologia.** O padrão é `false`, e é o certo quando
não há proxy. Com proxy na frente, prefira a lista de CIDRs:

```bash
TRUST_PROXY=10.0.0.0/8,172.16.0.0/12
```

`TRUST_PROXY=true` funciona, mas confia em `X-Forwarded-For` vindo de qualquer
lugar. Se alguém alcançar a porta da aplicação sem passar pelo proxy, escolhe o
próprio IP a cada requisição e nunca bate no rate limit. Contagem de saltos
(`TRUST_PROXY=2`) é recusada no boot: não distingue o proxy de um cliente
direto, e o fastify deixou de aceitá-la.

**Postgres e Redis fora da internet.** O `docker-compose.yml` não publica
nenhum dos dois, e ambos exigem senha vinda do `.env` (`POSTGRES_PASSWORD`,
`REDIS_PASSWORD`). Só o override de desenvolvimento os publica, em 127.0.0.1.
Uma instância criada antes disso usava a senha fixa `awah`: o Postgres mantém a
senha com que foi inicializado, então defina `POSTGRES_PASSWORD=awah` para esse
volume ou troque-a com `ALTER USER awah PASSWORD '…'` antes de atualizar.

**Receptores internos nomeados com exatidão.** Webhooks e integrações só
alcançam endereço público, conferido a cada requisição e com a conexão presa ao
endereço conferido. Quando o receptor é interno — o sistema que você integra,
na mesma rede Docker — nomeie-o como `host:porta` exato:

```bash
PRIVATE_TARGET_ALLOWLIST=app:3000
```

Sem curinga, sem CIDR; o mesmo host em outra porta é recusado, e o `media.url`
nunca alcança endereço privado, diga a lista o que disser (arquivo interno vai
em base64). `ALLOW_PRIVATE_INTEGRATION_TARGETS=true` abria todo endereço
privado; em produção o boot recusa.

**`ALLOW_OPEN_REGISTRATION` fechado depois do setup.** Ele vem ligado por
padrão, e precisa vir: sem isso a tela de setup recusa a única organização que
alguém poderia criar, e instância que nunca foi inicializada não tem convite
para onde recuar. O que fica aberto é uma janela — entre abrir a porta e existir
a primeira organização, quem chegar primeiro vira o owner. A rota se fecha
sozinha assim que a organização existe, então pôr `false` depois não muda nada
na operação; ponha mesmo assim, e a janela não reabre se o banco um dia for
restaurado vazio.

```bash
ALLOW_OPEN_REGISTRATION=false
```

**Os dados vivem em volumes nomeados** (`awah_awah-postgres`, `awah_awah-redis`),
e não em pastas do repositório — quem baixou só o compose não tem repositório
nenhum. É de `awah_awah-postgres` que sai o backup, e é ele que precisa
sobreviver a qualquer `docker compose down`. **Nunca use `down -v`**: a flag
apaga os volumes, e com eles o auth state de todas as sessões.

## A perda que dói

Backup do Postgres não é sobre mensagens — é sobre **`session_auth` e
`session_signal_keys`**. Perder essas duas tabelas significa reparear todos os
números na mão, com um aparelho por vez.

```bash
docker compose exec -T postgres pg_dump -U awah --format=custom awah > awah-$(date +%F).dump
```

Restaure num banco vazio de vez em quando e suba a API apontando para ele. Backup
que nunca foi restaurado é hipótese, não backup.

**`ENCRYPTION_KEY` faz parte do backup.** O dump traz o auth state cifrado; sem a
chave, ele é ruído. Guarde a chave onde o dump não está, e não a rotacione sem
plano — não há reencriptação automática hoje, e trocar a chave torna todas as
sessões ilegíveis.

Redis não precisa de backup. Ele guarda leases, orçamentos e QR — tudo
reconstruível. Perder o Redis custa um failover, não uma sessão.

## TLS e proxy

O AWAH fala HTTP. Quem fala HTTPS é o que está na frente.

```nginx
server {
  listen 443 ssl http2;
  server_name awah.suaempresa.com;

  # O QR e o painel toleram bem; o que não tolera é timeout curto no webhook.
  proxy_read_timeout 65s;

  location / {
    proxy_pass http://127.0.0.1:2900;
    proxy_set_header Host $host;
    proxy_set_header X-Real-IP $remote_addr;
    proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
    proxy_set_header X-Forwarded-Proto $scheme;
  }
}
```

Com isso no lugar, defina no ambiente da API:

```bash
PUBLIC_URL=https://awah.suaempresa.com
TRUST_PROXY=127.0.0.1
NODE_ENV=production
```

`PUBLIC_URL` não é cosmético: é dele que sai a URL absoluta que a Meta precisa
cadastrar como webhook, e o endereço que a documentação interativa usa.

## Várias réplicas

Aponte todas para o mesmo Postgres e o mesmo Redis. Não há nó primário, e todas
rodam o mesmo código.

```yaml
services:
  api:
    image: awah-api
    environment:
      NODE_ID: ${HOSTNAME}
      # ... o resto igual em todas
    deploy:
      replicas: 3
```

**`NODE_ID` único por réplica.** Vazio, ele vem do hostname — o que já é único em
Kubernetes e no Swarm, e não é em `docker compose up --scale` sem cuidado. Duas
réplicas com o mesmo `NODE_ID` disputam o mesmo lease e uma acha que já é dona
quando não é.

**O balanceador não precisa de sticky session.** Comandos que exigem socket vivo
viajam até o nó dono por pub/sub; o QR é publicado no Redis e lido por qualquer
réplica.

**Dimensione pelo número de sessões, não pelo tráfego HTTP.** Cada sessão do
Baileys é um WebSocket aberto com estado de criptografia em memória. A conta que
importa é essa.

## Atualizar

```bash
docker compose pull && docker compose up -d
```

O serviço `migrate` roda antes da API e é ele que aplica as migrations — a API
só sobe depois de ele terminar com sucesso. As migrations são aditivas e o código
novo tolera schema velho por uma versão; o contrário não vale, então nunca rode
uma imagem antiga contra um banco já migrado.

**Fixe a versão em produção.** O padrão do compose é `latest`, que é conveniente
para experimentar e ruim para operar — um `docker compose pull` pode trazer uma
versão que você não revisou.

```bash
AWAH_IMAGE=ghcr.io/leoberchielli/awah:1.0.0
```

`GET /health` devolve a versão e o commit que estão rodando, para não haver
dúvida sobre o que está no ar.

**Atualizar passando pelas migrações 0009–0013 (versão de segurança).** Elas
mudam as chaves únicas em que o código grava, então, nesta atualização:

1. **Pare todas as réplicas antes de o `migrate` rodar.** Uma réplica antiga
   ainda de pé depois de 0009/0012 grava com `ON CONFLICT` em chaves que não
   existem mais e falha com `42P10` — toda mensagem recebida e todo envio que
   ela tratar se perde até ela ser substituída. Atualização rolante não vale
   aqui.
2. **Reserve janela de manutenção em bancos grandes.** A 0009 cria dois
   índices únicos e um comum em `messages` e preenche `from_jid`; a 0010
   também atualiza `messages`. As duas travam a tabela enquanto rodam.
3. **A 0010 não desfaz o que o bug antigo já fez.** Antes dela, uma cópia
   reentregue podia trazer de volta o descritor de mídia de uma mensagem cujo
   conteúdo a retenção apagou, sem prazo. A migração não distingue com
   certeza essa linha de uma gravada com "guardar para sempre"
   (`retention_days = -1`) e não mexe nelas. Para organizações com retenção
   diferente de -1, linha com mídia, sem prazo e sem corpo só pode vir desse
   bug — isto as limpa (uma org que trocou de -1 para retenção finita guarda
   linhas antigas sem prazo legitimamente; exclua-a):

```sql
-- Rows the old purge erased (body gone, expiry cleared) whose media
-- descriptor a redelivered copy brought back. Review the count first.
SELECT count(*) FROM messages m JOIN orgs o ON o.id = m.org_id
WHERE m.media_ref IS NOT NULL AND m.content_expires_at IS NULL
  AND m.body IS NULL AND m.direction = 'inbound' AND o.retention_days >= 0;

UPDATE messages m SET media_ref = NULL, media_file_name = NULL,
       content_purged_at = coalesce(m.content_purged_at, now())
FROM orgs o
WHERE o.id = m.org_id AND m.media_ref IS NOT NULL AND m.content_expires_at IS NULL
  AND m.body IS NULL AND m.direction = 'inbound' AND o.retention_days >= 0;
```

Com várias réplicas, atualize uma por vez. Enquanto uma reinicia, o lease das
sessões dela expira em 15 s e outra assume — a janela é a mesma do failover.

Desligamento é ordenado: `SIGTERM` para de aceitar conexão nova, drena o que está
em voo, solta os leases e só então fecha Postgres e Redis. Dê ao orquestrador ao
menos 30 s de `terminationGracePeriod`.

### Confira de onde veio a imagem

```bash
gh attestation verify oci://ghcr.io/leoberchielli/awah:1.0.0 --owner leoberchielli
```

A attestation prova que aquela imagem saiu daquele commit, por aquele workflow.
Quem roda um gateway com as credenciais dos próprios clientes dentro tem motivo
de sobra para conferir isso antes de subir.

## Limites por tenant

Uma organização não pode esgotar o que as outras precisam. As vagas de envio,
as de entrega de webhook e as vezes nas integrações seguem as mesmas três
regras:

- **Teto fixo por organização**: uma fração das vagas do nó, igual qualquer
  que seja a ordem de chegada dos tenants.
- **Reserva**: uma fração das vagas que só uma organização sem nada em
  andamento pode tomar, um item por vez. Uma sessão sem nada em andamento,
  numa organização já atendida, também pode tomar uma vaga reservada enquanto
  mais da metade da reserva estiver livre: uma empresa (sessão) nova numa
  instalação de um tenant só sai no ciclo seguinte.
- **Vez**: vai primeiro a organização com menos em andamento, depois a
  atendida há mais tempo; a vaga liberada não volta para quem a liberou. Dentro
  da organização, item novo vem antes de retentativa, a sessão com menos em
  andamento vai primeiro, e uma sessão cheia nunca esconde as outras.

Para envios e webhooks, "em andamento" é lido do banco (`sending` /
`delivering` com claim válido) e o claim roda sob trava consultiva, então os
tetos valem entre réplicas; um claim que não consegue a trava em 2 s pula o
ciclo em vez de esperar atrás de uma transação parada. Uma organização nova com um item é atendida no
ciclo seguinte enquanto houver vaga reservada livre. O limite aritmético: com
os padrões, cerca de 14 organizações coordenadas (4 enchendo sua parte das
vagas gerais e 10 tomando uma vaga reservada cada) ocupam as 50 vagas de envio
de um nó; a organização nova pega então a primeira vaga que liberar, à frente
de todas as já atendidas, e a espera fica limitada pelo prazo dos itens em
andamento (`MEDIA_FETCH_TIMEOUT_MS`, `WEBHOOK_TIMEOUT_MS`).

| Variável | Padrão | O que limita |
| --- | --- | --- |
| `OUTBOX_MAX_CONCURRENT` | 50 | Vagas de envio no nó |
| `OUTBOX_ORG_SHARE` | 0.2 | Fração dessas vagas que uma organização pode ocupar, somando réplicas (10 de 50) |
| `OUTBOX_RESERVE_SHARE` | 0.2 | Fração reservada a organizações sem nada em andamento (10 de 50) |
| `OUTBOX_MAX_INFLIGHT_PER_SESSION` | 10 | Envios de uma sessão em andamento, somando réplicas |
| `MEDIA_FETCH_TIMEOUT_MS` | 15000 | Download de um `media.url` no envio; ocupa uma vaga, por isso é curto |
| `WEBHOOK_BATCH_SIZE` | 20 | Vagas de entrega de webhook no nó |
| `WEBHOOK_ORG_SHARE` / `WEBHOOK_RESERVE_SHARE` | 0.2 / 0.2 | As mesmas regras para webhooks (4 de 20 cada). Instalação de um tenant só pode usar `WEBHOOK_ORG_SHARE=1` |
| `WEBHOOK_MAX_PER_ORG` | 25 | Webhooks cadastrados por organização |
| `INTEGRATION_MAX_INFLIGHT` | 32 | Chamadas às integrações (Chatwoot, Typebot, HTTP) ao mesmo tempo no nó |
| `INTEGRATION_MAX_INFLIGHT_PER_ORG` | 8 | O mesmo, por organização |
| `INTEGRATION_RESERVE_SHARE` | 0.2 | Fração das vezes nas integrações reservada a organizações sem nada em andamento |
| `INTEGRATION_QUEUE_MAX` / `INTEGRATION_QUEUE_MAX_PER_ORG` | 1000 / 100 | Chamadas esperando a vez. Com a fila cheia, uma organização abaixo da sua parte justa ainda entra e sai a chamada mais nova da organização que mais ocupa; encaminhamento descartado vai para o log (`integrations busy`) — a mensagem em si continua gravada e anunciada |
| `INTEGRATION_TIMEOUT_MS` | 10000 | Prazo de cada chamada a uma integração; limita o `timeoutMs` do conector HTTP. Uma nova tentativa espera o backoff sem ocupar vez |

## O que monitorar

Alertas que valem a pena, em ordem de urgência:

| Sinal | Onde | Por que importa |
| --- | --- | --- |
| Sessão com `desired_state=running` que não está rodando | painel, aba Operação | A fila continua aceitando e nada sai. Custa dinheiro em silêncio. |
| `awah_outbox_depth` crescendo sem parar | `/metrics` | Ou a sessão caiu, ou o risco está segurando, ou a vazão não dá conta. |
| `awah_outbox_depth{status="dead"}` > 0 | `/metrics` | Mensagem que esgotou as tentativas. Não some sozinha. |
| Score de risco acima de 70 | `GET /v1/sessions/:id/risk` | A sessão está com comportamento que costuma preceder bloqueio. |
| Quedas por hora subindo numa sessão | painel, MTBF | `440` repetido é credencial aberta em dois lugares. |
| Webhooks na fila morta | `GET /v1/webhooks/deliveries?status=dead` | Seu endpoint está rejeitando ou fora do ar. |

O painel responde as três primeiras de relance. O Prometheus é para o que precisa
acordar alguém.

## Retenção e LGPD

`retentionDays` na organização controla por quanto tempo o **corpo** das mensagens
é preservado. Padrão 30 dias.

- `0` nunca persiste conteúdo — só metadados. É a configuração para quem não quer
  a conversa do cliente no seu banco.
- `-1` retém para sempre. Saiba o que está fazendo.

Expirado o prazo, a linha degrada para metadados: os KPIs de volume e latência
continuam funcionando, o texto some. A varredura roda a cada `RETENTION_SWEEP_MS`
(padrão 10 min).

Conteúdo de mensagem de WhatsApp é dado pessoal. Se você opera no Brasil, o prazo
que você configura aqui é parte do que precisa estar no seu registro de
tratamento.

## Escolher a engine em produção

Para carga comercial séria, `cloud_api`. É oficial, não tem risco de bloqueio, e
custa por conversa.

`baileys` é a escolha de quem aceita o risco em troca de custo zero — e, se for o
caso, use número dedicado. Nunca o pessoal, nunca o número crítico da empresa. O
motor de risco reduz a probabilidade de bloqueio; ele não garante nada, e nenhuma
configuração dele torna a engine não oficial compatível com os termos de uso da
plataforma.

A migração de uma para outra é uma linha, porque as duas estão atrás do mesmo
`EngineAdapter`. O que muda está em `GET /v1/engines`.
