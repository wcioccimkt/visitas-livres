# Visitas Livres

Medidor de visitas **gratuito e de código aberto** para os seus sites, rodando
inteiro na **Cloudflare gratuita**: um Worker + um banco D1. Sem mensalidade,
sem cookie e **sem identificar a pessoa** — o IP do visitante nunca é guardado.

É uma alternativa enxuta e honesta às ferramentas de estatísticas: mostra o
essencial para saber como seus sites estão, com os dados na **sua** conta.

## O que ele mostra

- Visitas (páginas vistas) e visitantes por dia
- Gráfico do período: hoje, 7, 30 ou 90 dias
- Páginas mais vistas
- De onde as visitas vieram (Google, Instagram, direto…)
- Aparelho (celular, tablet, computador), navegador, sistema e país
- Visitas nos últimos 30 minutos
- **Sem limite de sites** — todos os seus no mesmo painel

## Privacidade

- **Sem cookie** e sem rastreamento entre sites.
- O **IP nunca é guardado**. Para contar visitantes únicos do dia, o sistema
  gera um código (hash) que muda todo dia e não permite identificar ninguém.
- Robôs de busca e pré-visualizações não entram na conta.
- Se o navegador pedir "não rastrear" (Do Not Track), a visita não é registrada.

## Como instalar na sua Cloudflare (grátis)

Você precisa de uma conta gratuita na [Cloudflare](https://dash.cloudflare.com/sign-up)
e do [Node.js](https://nodejs.org) no computador.

```bash
git clone https://github.com/wcioccimkt/visitas-livres.git
cd visitas-livres
npm install
npx wrangler login
npx wrangler d1 create visitas-livres
```

O último comando mostra o **id do banco**. Cole esse id em `wrangler.jsonc`,
no lugar de `COLE_AQUI_O_ID_DO_D1`. Aproveite e preencha no mesmo arquivo:

- `APP_NAME`: o nome que aparece no painel (pode ser a sua marca);
- `ADMIN_EMAIL`: o seu e-mail — só ele poderá criar a senha no primeiro acesso.

Depois, publique:

```bash
npm run deploy
```

Abra o endereço que aparecer (algo como
`https://visitas-livres.SEU-USUARIO.workers.dev`), crie sua senha no primeiro
acesso e adicione o primeiro site. O painel mostra o código de medição para
colar no seu site, antes do fechamento da página:

```html
<script defer src="https://visitas-livres.SEU-USUARIO.workers.dev/script.js" data-site="ID-DO-SITE"></script>
```

Pronto: as visitas começam a aparecer no painel.

### Recuperação de senha por e-mail (opcional)

Com uma conta gratuita no [Resend](https://resend.com) e um domínio verificado
lá, defina o segredo e o remetente:

```bash
npx wrangler secret put RESEND_API_KEY
```

E preencha `RESEND_FROM` no `wrangler.jsonc` (ex.: `Visitas Livres <alerta@seudominio.com.br>`)
antes de publicar de novo. Sem isso, o botão "Esqueci minha senha" avisa que a
recuperação ainda não foi ativada — o resto funciona normalmente.

## Limites honestos

- É uma versão **enxuta**: sem funis, sem eventos personalizados, sem
  relatórios avançados. Para saber quantas visitas seus sites recebem, de onde
  vêm e quais páginas são mais vistas, ele resolve.
- Roda no plano gratuito da Cloudflare, que tem limites generosos de uso
  (requisições do Worker e leituras/gravações do D1). Para sites pequenos e
  médios, sobra. Se um site ficar muito grande, pode ser preciso o plano pago
  da Cloudflare — você decide, sem surpresa.
- Visitantes únicos são contados **por dia** (o código muda diariamente, por
  privacidade). No período, o painel soma os visitantes de cada dia.

## Desenvolvimento

```bash
npm test        # testes das funções de leitura (aparelho, origem, datas)
npm run dev     # roda local com o Wrangler
```

## Licença

[MIT](LICENSE) — use, copie e adapte livremente.
