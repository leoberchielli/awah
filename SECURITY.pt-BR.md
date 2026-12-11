# Política de segurança

*[English](SECURITY.md)*

## Reportar uma vulnerabilidade

**Não abra issue pública.** Use o
[relato privado de vulnerabilidade do GitHub](https://github.com/leoberchielli/awah/security/advisories/new)
— ele notifica o mantenedor direto e mantém a conversa fechada até haver
correção.

Inclua o que der: versão, passos para reproduzir, impacto que você enxerga.
Prova de conceito ajuda muito, mas relato sem PoC também é bem-vindo.

Resposta em até 72 horas. O projeto é mantido por uma pessoa em tempo parcial —
se a correção for demorar, você fica sabendo por que.

Crédito no changelog e no advisory, salvo se você preferir anonimato.

## Versões suportadas

O projeto ainda não teve release estável. Até o v1.0, só a `main` recebe
correção de segurança.

## O modelo de ameaça

O que o AWAH assume e o que ele não protege — ler isto evita relatar como falha
o que é decisão consciente.

### O que é protegido

- **Credenciais de sessão em repouso.** O auth state do Baileys e o token da
  Cloud API vivem cifrados em AES-256-GCM no Postgres. Acesso de leitura ao banco
  não revela nem um nem outro.
- **Segredos de chave de API.** Guardados só como SHA-256. O banco não permite
  reconstruir a chave.
- **Senhas.** argon2id com os parâmetros recomendados pela OWASP.
- **Isolamento entre organizações.** Todo acesso a dados passa por repositórios
  com escopo de tenant, que se recusam a consultar sem `orgId`.
- **Escopo de chave.** Uma chave com `sessionScope` responde **404**, não 403, a
  sessões fora do escopo — 403 confirmaria que a sessão existe.
- **Separação entre credenciais.** Chave de API nunca administra identidade: não
  cria outras chaves, não promove membros, não altera a organização. Quando uma
  chave vazar, o estrago deve ser "mandaram mensagem no meu nome", não tomada de
  conta.
- **Replay de webhook.** A assinatura cobre `timestamp.corpo`. Entrega capturada
  não pode ser reenviada depois da janela, e mudar o timestamp invalida a
  assinatura.
- **Falsificação de evento da Meta.** O callback é o único endpoint público, e o
  `appSecret` é obrigatório justamente por isso. A conferência é HMAC sobre os
  bytes crus.
- **A rede do próprio servidor.** Cinco recursos aceitam uma URL do usuário e
  fazem o servidor buscá-la: assinatura de webhook, os endereços base do
  Chatwoot e do Typebot, o conector HTTP — cujo botão de teste devolve o corpo
  da resposta na tela — e o `media.url` de um envio, cujos bytes saem de novo
  pelo WhatsApp. Todos, e também o webhook de bootstrap, passam por uma função
  só (`safeFetch`) na hora de cada requisição, não só quando a URL foi salva.
  Ela resolve o nome uma vez, recusa qualquer endereço de loopback, faixa
  privada, link-local (inclusive `169.254.169.254` e `fd00:ec2::254`, onde os
  provedores guardam credencial de instância), CGNAT, multicast ou IPv6 fora do
  unicast global — IPv4 escrito dentro de IPv6 (`[::ffff:7f00:1]`,
  `[::127.0.0.1]`, 6to4, NAT64) é julgado pelo IPv4 que carrega, e `0x7f.1`,
  `2130706433` e `127.1` são loopback como `127.0.0.1` — e então **conecta no
  endereço que julgou**, sem resolver o nome de novo, o que fecha o DNS
  rebinding. Redirects são seguidos à mão, no máximo três, cada salto julgado
  igual; um salto para outra origem descarta todo cabeçalho de credencial. A
  resposta é lida até um teto de tamanho e um prazo. A recusa cita o host,
  nunca o endereço resolvido, e o que o outro lado respondeu não fica no
  `lastError` nem no registro de entregas de webhook.

  **Destino privado é nomeado, não liberado.** Quando o receptor é mesmo
  interno — o app do ICSIS ao lado do gateway, um Chatwoot na mesma rede Docker
  — liste-o em `PRIVATE_TARGET_ALLOWLIST` como `host:porta` exato
  (`PRIVATE_TARGET_ALLOWLIST=app:3000,chatwoot:3000`). Sem curinga, sem CIDR: um
  endereço privado só passa quando o host da URL (sem diferenciar maiúsculas) e
  a porta (explícita ou a padrão do esquema) casam com uma entrada. A lista vale
  para webhooks, integrações e o webhook de bootstrap; **nunca** para o
  `media.url`, que só alcança endereço público — arquivo em servidor interno vai
  em base64. `ALLOW_PRIVATE_INTEGRATION_TARGETS=true`, que abria todo endereço
  privado, virou atalho de desenvolvimento: em produção o boot recusa.

### O que não é protegido

- **Acesso de escrita ao Postgres.** Quem escreve no banco controla o gateway.
  Não há defesa contra isso, e não deveria haver — trate-o como parte da
  superfície de confiança.
- **Acesso de escrita ao Redis, em parte.** O que as réplicas dizem umas às
  outras pelo Redis — comandos de sessão (parar, deslogar, código de pareamento,
  operações do motor), as respostas e o QR de pareamento em cache — vai selado
  com HMAC sob `CLUSTER_SECRET` (ou uma chave derivada da `ENCRYPTION_KEY` por
  HKDF), amarrado à sessão, ao id do comando e a um carimbo de tempo, recusado
  se repetido, e uma resposta só vale se vier do nó que a lease aponta. Assim,
  quem escreve no Redis não executa comando, não forja resposta e não põe o
  próprio QR na tela do operador. O que fica no Redis sem selo é contabilidade
  cujo pior caso é disponibilidade ou ritmo, não acesso: as leases das sessões
  (apagar uma faz o dono largar a sessão e outro nó assumi-la), os contadores do
  rate limit e o orçamento de envio do motor de risco (zerá-los deixa passar
  mais tráfego e aumenta a chance de bloqueio no WhatsApp, mas não dá permissão
  nenhuma). Mantenha o Redis em rede privada e com senha; não o exponha.
- **A chave de cifragem.** `ENCRYPTION_KEY` fica em variável de ambiente. Quem lê
  o ambiente do processo decifra as sessões. Se isso não for aceitável no seu
  cenário, o lugar de resolver é um KMS, e o projeto ainda não integra nenhum.
- **Bloqueio pelo WhatsApp.** O motor de risco reduz a probabilidade. Ele não
  garante nada, e nenhuma configuração dele torna a engine não oficial segura sob
  os termos de uso da plataforma.
- **Conteúdo das mensagens em trânsito para o seu webhook.** É HTTPS até o seu
  endpoint; a partir dali é com você.
- **Negação de serviço distribuída.** Há rate limit por chave e por IP, e teto de
  corpo. Isso segura abuso comum, não um ataque coordenado — para isso, ponha um
  proxy ou CDN na frente.
- **Se um e-mail tem conta aqui, para um admin.** Adicionar membro só cria
  conta nova: um e-mail que já tem conta — nesta org, em outra ou em nenhuma —
  recebe a mesma recusa, então nenhuma conta é anexada sem o dono e nada sobre
  ela aparece. O que um admin ainda percebe é que o e-mail existe na instância.
  Tirar isso exigiria convite aceito pela pessoa, que o projeto ainda não tem.
- **O próprio destino da lista.** Pôr `app:3000` em `PRIVATE_TARGET_ALLOWLIST`
  confia em quem responder ali: um admin que define a URL de um webhook ou do
  conector HTTP alcança esse serviço, e o botão de teste mostra a resposta dele.
  Liste só os receptores que o gateway deve chamar.

## Antes de expor uma instância

Lista mínima. As três primeiras o processo cobra sozinho; as outras não.

1. **Gere os seus segredos.** Em `NODE_ENV=production` a API se recusa a subir
   com os valores de desenvolvimento deste repositório — eles estão no
   `docker-compose.yml` e no `.env.example`, e quem os lê forja um cookie de
   sessão e decifra as sessões.

   ```bash
   openssl rand -base64 32   # ENCRYPTION_KEY
   openssl rand -base64 48   # COOKIE_SECRET
   ```

2. **Defina `METRICS_TOKEN`.** Sem ele, `/metrics` entrega volume de mensagens,
   número de sessões e saúde da operação a quem alcançar a porta. Com
   `NODE_ENV=production` a API não sobe sem ele.

3. **Configure `TRUST_PROXY` conforme a sua topologia.** O padrão é `false`.
   Ligar sem proxy na frente deixa qualquer cliente escolher o próprio IP por
   `X-Forwarded-For` e escapar do rate limit. Atrás de proxy, prefira a lista de
   CIDRs à confiança irrestrita.

4. **Use `NODE_ENV=production`** — o padrão do compose. É o que liga a flag
   `secure` do cookie de sessão e as recusas acima. Fora de produção o cookie
   viaja sem ela.

5. **Termine o TLS antes da API.** O AWAH fala HTTP; quem fala HTTPS é o proxy
   ou o balanceador na frente dele.

6. **Não exponha Postgres nem Redis.** O `docker-compose.yml` deste repositório
   não publica nenhum dos dois e tira as duas senhas do `.env`; mantenha assim
   no que você usar para implantar.

7. **Feche o registro.** `POST /v1/auth/register` já fecha sozinho quando existe
   uma organização, mas confira que ela existe antes de abrir a porta.

8. **Nomeie os destinos internos, não abra a rede.** Em produção o boot recusa
   `ALLOW_PRIVATE_INTEGRATION_TARGETS=true`. Um receptor interno entra em
   `PRIVATE_TARGET_ALLOWLIST` como `host:porta` exato, e nada mais privado é
   alcançável.

## Divulgação

Correções de segurança saem em release própria, com advisory publicado. Se a
falha permitir exploração remota sem autenticação, o advisory vem antes dos
detalhes técnicos.
