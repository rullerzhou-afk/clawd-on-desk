<p align="center">
  <img src="assets/icon.png" width="128" alt="Clawd">
</p>

<div align="center">
  <h1>Clawd on Desk</h1>
  <p><b>Um pet de desktop em pixel art que reage em tempo real ao seu agente de IA para programação.</b></p>
  <p><a href="README.md">English</a> · <a href="README.zh-CN.md">简体中文</a> · <a href="README.zh-TW.md">繁體中文</a> · <a href="README.ko-KR.md">한국어</a> · <a href="README.ja-JP.md">日本語</a> · <a href="README.es.md">Español</a> · Português (Brasil) · <a href="README.ar.md">العربية</a></p>
  <a href="https://github.com/rullerzhou-afk/clawd-on-desk/stargazers"><img src="https://img.shields.io/github/stars/rullerzhou-afk/clawd-on-desk?style=flat-square" alt="Stars"></a>
  <a href="https://github.com/rullerzhou-afk/clawd-on-desk/releases"><img src="https://img.shields.io/github/v/release/rullerzhou-afk/clawd-on-desk?label=version&style=flat-square" alt="Version"></a>
  <img src="https://img.shields.io/badge/platform-Windows%20%7C%20macOS%20%7C%20Linux-lightgrey?style=flat-square" alt="Platform">
  <a href="LICENSE"><img src="https://img.shields.io/badge/license-AGPL--3.0-blue?style=flat-square" alt="License"></a>
  <a href="https://github.com/hesreallyhim/awesome-claude-code"><img src="https://awesome.re/mentioned-badge-flat.svg" alt="Mentioned in Awesome Claude Code"></a>
  <a href="https://discord.gg/VQsQZbZCPx"><img src="https://img.shields.io/badge/Discord-Join%20us-5865F2?style=flat-square&amp;logo=discord&amp;logoColor=white" alt="Discord"></a>
</div>

<p align="center">
  <img src="assets/hero.gif" alt="Clawd on Desk: um pet de desktop em pixel art que reage em tempo real ao seu agente de IA para programação. Demonstração animada: o caranguejo aparece dormindo, pensando enquanto o modelo lê o código, digitando enquanto as ferramentas de edição e bash rodam, curtindo uma música quando há um subagente, fazendo malabarismo quando vários subagentes rodam, mostrando um balão de permissão e comemorando quando 14 arquivos e 312 testes são concluídos. Funciona com Claude Code, Codex, Cursor, Copilot, Gemini, Antigravity, Qwen, CodeWhale, Pi, OMP, OpenClaw e outros.">
</p>

Comece uma tarefa longa, vá fazer outra coisa e volte quando o caranguejo avisar que terminou. O Clawd pensa enquanto você escreve o prompt, digita enquanto as ferramentas rodam, faz malabarismo quando os subagentes se acumulam, mostra um cartão quando uma ferramenta precisa da sua aprovação e cochila quando você se afasta.

## Recursos

- **Status do agente ao vivo**: 12 estados animados, guiados pelos hooks e logs do agente, além de olhos que seguem o cursor, uma sequência de sono, reações a cliques e um modo mini que espia da borda da tela
- **Funciona com as suas ferramentas**: Claude Code, Codex, Copilot, Gemini, Cursor, opencode, Kiro, Qwen e mais de 20 outras, com todas as sessões acompanhadas lado a lado
- **Balões de permissão**: permita ou negue pedidos de ferramenta num cartão flutuante ou com um atalho global, ou mude para a aprovação automática
- **Visão geral das sessões**: um HUD ao lado do pet, um painel com todas as sessões ativas e acesso em um clique ao terminal de cada uma, anéis de cota e os Rastros, um registro local e privado da sua atividade
- **Longe do computador**: aprove pelo Telegram ou pelo Feishu/Lark, receba notificações no Slack ou acompanhe as sessões no celular com o PWA somente leitura
- **Do seu jeito**: Clawd, Calico e Cloudling já vêm incluídos; baixe temas oficiais, importe um Codex Pet ou crie o seu próprio tema
- **Roda onde você programa**: Windows (x64 e ARM64), macOS e Linux, além de SSH remoto e WSL, com a interface em 7 idiomas

Todos os recursos em detalhes (em inglês): **[docs/guides/features.md](docs/guides/features.md)**

## Primeiros passos

Baixe o instalador mais recente em **[GitHub Releases](https://github.com/rullerzhou-afk/clawd-on-desk/releases/latest)**:

| Plataforma | Download |
|---|---|
| Windows | `Clawd-on-Desk-Setup-<version>-x64.exe` ou `-arm64.exe` |
| macOS | `.dmg`, ou `brew install --cask clawd-on-desk` |
| Linux | `.AppImage` (atualização pelo próprio app), ou `.deb` com a [configuração / migração do APT](docs/guides/apt-setup.md) (em inglês; o Homebrew também funciona em x86_64) |

Abra o Clawd e ele já começa a reagir: o Claude Code e o Codex são conectados na primeira execução. Qualquer outro agente está a um clique, em **Configurações → Ferramentas de IA para código**.

<details>
<summary><strong>Executar a partir do código-fonte</strong></summary>
<br/>

Só é necessário para contribuir, testar código ainda não lançado ou depurar integrações. A instalação a partir do código baixa o Electron e as ferramentas de build, então o `node_modules` fica grande.

```bash
# Clone o repositório
git clone https://github.com/rullerzhou-afk/clawd-on-desk.git
cd clawd-on-desk

# Instale as dependências
npm install

# Inicie o Clawd (registra os hooks do Claude Code e do Codex automaticamente ao abrir)
npm start
```

Pré-requisitos, SSH remoto, WSL e observações sobre macOS / Linux: **[guia de instalação](docs/guides/setup-guide.md)** (em inglês)

</details>

## Agentes compatíveis

> **Claude Code** · **Codex CLI** · **Copilot CLI** · **Gemini CLI** · **Antigravity CLI (agy)** · **Cursor Agent** · **CodeBuddy** · **WorkBuddy** · **Grok Build** · **Kiro CLI** · **KiroCrew** · **Kiro IDE** · **Kimi Code CLI (Kimi-CLI)** · **Qwen Code** · **ZCode** · **CodeWhale** · **opencode** · **MiMo Code** · **Pi** · **OMP** · **OpenClaw** · **Hermes Agent** · **Qoder** · **QoderWork** · **QwenWork (千问办公)** · **Reasonix CLI** · **DeepSeek Harness** · **TraeCode (Trae CN)** · **MiniMax Code**

O Claude Code e o Codex CLI são configurados na primeira execução; instale qualquer outra integração em **Configurações → Ferramentas de IA para código** e o Clawd a mantém sincronizada. Outras ferramentas locais podem enviar o status pelo endpoint de [agente HTTP personalizado](docs/guides/custom-agent-http.md). Os detalhes de cada agente estão em **[agentes compatíveis](docs/guides/supported-agents.md)**, e as lacunas, como agentes sem balões de permissão, estão em **[limitações conhecidas](docs/guides/known-limitations.md)**. Esses três guias estão em inglês.

## Temas

<table>
  <tr>
    <td align="center"><img src="assets/gif/clawd-idle.gif" width="100"><br><sub>Ocioso</sub></td>
    <td align="center"><img src="assets/gif/clawd-thinking.gif" width="100"><br><sub>Balão de pensamento</sub></td>
    <td align="center"><img src="assets/gif/clawd-typing.gif" width="100"><br><sub>Digitando</sub></td>
    <td align="center"><img src="assets/gif/clawd-building.gif" width="100"><br><sub>Construindo</sub></td>
    <td align="center"><img src="assets/gif/clawd-headphones-groove.gif" width="100"><br><sub>1 subagente</sub></td>
    <td align="center"><img src="assets/gif/clawd-juggling.gif" width="100"><br><sub>2+ subagentes</sub></td>
  </tr>
  <tr>
    <td align="center"><img src="assets/gif/calico-idle.gif" width="80"><br><sub>Calico ocioso</sub></td>
    <td align="center"><img src="assets/gif/calico-thinking.gif" width="80"><br><sub>Calico pensando</sub></td>
    <td align="center"><img src="assets/gif/calico-typing.gif" width="80"><br><sub>Calico digitando</sub></td>
    <td align="center"><img src="assets/gif/calico-building.gif" width="80"><br><sub>Calico construindo</sub></td>
    <td align="center"><img src="assets/gif/calico-juggling.gif" width="80"><br><sub>Calico fazendo malabarismo</sub></td>
    <td align="center"><img src="assets/gif/calico-conducting.gif" width="80"><br><sub>Calico regendo</sub></td>
  </tr>
  <tr>
    <td align="center"><img src="assets/gif/cloudling-idle.gif" width="120"><br><sub>Cloudling ocioso</sub></td>
    <td align="center"><img src="assets/gif/cloudling-thinking.gif" width="120"><br><sub>Cloudling pensando</sub></td>
    <td align="center"><img src="assets/gif/cloudling-typing.gif" width="120"><br><sub>Cloudling digitando</sub></td>
    <td align="center"><img src="assets/gif/cloudling-building.gif" width="120"><br><sub>Cloudling construindo</sub></td>
    <td align="center"><img src="assets/gif/cloudling-juggling.gif" width="120"><br><sub>Cloudling fazendo malabarismo</sub></td>
    <td align="center"><img src="assets/gif/cloudling-conducting.gif" width="120"><br><sub>Cloudling regendo</sub></td>
  </tr>
</table>

O Clawd vem com **Clawd** (caranguejo em pixel art), **Calico** (三花猫) e **Cloudling** (云宝). **Hash Sage** (哈希仙人) e **Whale-chan** (鲸鱼娘) são temas oficiais opcionais em **Configurações → Tema**, onde você também pode importar um zip de Codex Pet. Para desenhar o seu, rode `npm run create-theme -- my-theme` e siga o **[guia de criação de temas](docs/guides/guide-theme-creation.md)**. Que evento dispara cada animação: [mapeamento de estados](docs/guides/state-mapping.md). Os dois guias estão em inglês.

Ferramenta da comunidade: [Live2Pet](https://github.com/receyuki/live2pet), de @receyuki, transforma modelos Live2D em temas do Clawd.

## Guias

Os guias abaixo estão em inglês.

| Guia | Conteúdo |
|---|---|
| [Recursos](docs/guides/features.md) | Todos os recursos em detalhes |
| [Guia de instalação](docs/guides/setup-guide.md) | Build a partir do código, configuração dos agentes, observações sobre Windows / macOS / Linux |
| [Tratamento de permissões](docs/guides/setup-guide.md#permission-handling-automation) | “Perguntar sempre”, “Somente perguntas” ou “Aprovar automaticamente” |
| [SSH remoto](docs/guides/guide-remote-ssh.md) | Status e balões de permissão de agentes rodando num servidor remoto |
| [Codex + WSL](docs/guides/codex-wsl-clarification.md) | O que funciona com o Codex dentro do WSL |
| [Aprovação remota](docs/guides/telegram-approval.md) | Telegram, além de [Feishu / Lark](docs/guides/feishu-lark-remote-approval.md) e [notificações no Slack](docs/guides/slack-notifications.md) |
| [Rastros](docs/guides/recap.md) | Retrospectiva local e privada da sua atividade |
| [Agentes HTTP personalizados](docs/guides/custom-agent-http.md) | Conecte uma ferramenta que ainda não tem integração com o Clawd |
| [Limitações conhecidas](docs/guides/known-limitations.md) | Recursos que faltam em cada agente |
| [Criação de temas](docs/guides/guide-theme-creation.md) | Crie e valide o seu próprio tema |
| [Contribuição de temas](docs/guides/contributing-themes.md) | Envio, licenças, revisão para o catálogo e atualizações |

## Comunidade

Entre na nossa [comunidade no Discord](https://discord.gg/VQsQZbZCPx) para pedir ajuda, compartilhar temas e setups de desktop ou discutir ideias. Você pode participar em inglês ou chinês. Por favor, relate bugs pelas [issues do GitHub](https://github.com/rullerzhou-afk/clawd-on-desk/issues) para que possamos acompanhá-los.

<table>
  <tr>
    <th align="center">Conta oficial no WeChat</th>
    <th align="center">Grupo no WeChat</th>
  </tr>
  <tr>
    <td align="center" valign="top"><img src="assets/readme/wechat-official-account.jpg" width="200" height="200" alt="QR code da conta oficial 鹿鹿的学习笔记 no WeChat"><br><b>鹿鹿的学习笔记</b><br>Escaneie para seguir no WeChat</td>
    <td align="center" valign="top"><img src="assets/readme/wechat-group-contact.png" width="200" height="200" alt="QR code de contato no WeChat para receber o convite do grupo"><br><b>Entre no grupo do WeChat</b><br>Escaneie para adicionar 云宝.bot no WeChat<br>Quando o pedido de amizade for aceito,<br>vamos convidar você para o grupo</td>
  </tr>
</table>

## Como contribuir

O Clawd on Desk é um projeto movido pela comunidade. Relatos de bugs, ideias de recursos e pull requests são todos bem-vindos: abra uma [issue](https://github.com/rullerzhou-afk/clawd-on-desk/issues) para discutir ou envie um PR diretamente. Veja o [CONTRIBUTING.md](CONTRIBUTING.md) (em inglês) para saber como executar a partir do código-fonte, adicionar uma tradução ou integrar um novo agente.

### Mantenedores

<p align="center">
  <img src="assets/readme/maintainers.svg" width="660" alt="Mantenedores: @rullerzhou-afk (criador), @YOIMIYA66, @Bynlk (Mobile / PWA)">
</p>

### Contribuidores

Obrigado a todas as pessoas que ajudaram a tornar o Clawd melhor:

<a href="https://github.com/rullerzhou-afk/clawd-on-desk/graphs/contributors">
  <img src="assets/readme/contributors.svg" width="900" alt="Contribuidores do Clawd on Desk">
</a>

## Agradecimentos

- Referência da pixel art do Clawd: [clawd-tank](https://github.com/marciogranzotto/clawd-tank), de [@marciogranzotto](https://github.com/marciogranzotto)
- Divulgado na comunidade [LINUX DO](https://linux.do/)

## Licença

O código-fonte é licenciado sob a [GNU Affero General Public License v3.0](LICENSE) (AGPL-3.0).

**A arte e os assets dos temas incluídos (inclusive `assets/` e `themes/*/assets/`) NÃO são cobertos pela AGPL-3.0.** Todos os direitos reservados aos respectivos titulares dos direitos autorais. Veja [assets/LICENSE](assets/LICENSE) e os avisos abaixo para mais detalhes.

- O personagem **Clawd** é propriedade da [Anthropic](https://www.anthropic.com). Este é um projeto não oficial, feito por fãs, que não é afiliado à Anthropic nem endossado por ela.
- Arte do **gato Calico (三花猫)** por 鹿鹿 ([@rullerzhou-afk](https://github.com/rullerzhou-afk)). Todos os direitos reservados.
- Arte do **Cloudling (云宝)** por 鹿鹿 ([@rullerzhou-afk](https://github.com/rullerzhou-afk)). Todos os direitos reservados. A direção visual do Cloudling inclui uma homenagem ao logotipo do OpenAI Codex; as marcas Codex/OpenAI continuam sendo propriedade da OpenAI, e este projeto não é afiliado à OpenAI nem endossado por ela.
- **Hash Sage (哈希仙人)** é distribuído como tema oficial opcional pelo repositório [`rullerzhou-afk/clawd-themes`](https://github.com/rullerzhou-afk/clawd-themes). Os direitos autorais da arte pertencem a 鹿鹿 ([@rullerzhou-afk](https://github.com/rullerzhou-afk)); a licença e a atribuição completa estão no pacote do tema. Ele não é coberto pela licença AGPL-3.0 do código-fonte deste projeto.
- **Whale-chan (鲸鱼娘)** é distribuída como tema oficial opcional pelo repositório [`rullerzhou-afk/clawd-themes`](https://github.com/rullerzhou-afk/clawd-themes). Os direitos sobre o design original da personagem, a ambientação e os materiais de origem permanecem com os respectivos criadores; o tema dá crédito a ZipZipPipe e 上善无形, conforme indicado por [Neko3000/deepseek-whalechan](https://github.com/Neko3000/deepseek-whalechan). As novas animações e os novos efeitos criados por 鹿鹿 ([@rullerzhou-afk](https://github.com/rullerzhou-afk)) estão licenciados sob a CC BY-NC-SA 4.0; os termos completos estão no pacote do tema. É uma obra de fãs não oficial e não comercial, não afiliada à DeepSeek nem endossada por ela, e não é coberta pela licença AGPL-3.0 do código-fonte deste projeto.
- **Contribuições de terceiros**: os direitos autorais permanecem com os respectivos artistas.

**Sem criptomoedas.** Este projeto não tem token, moeda, NFT nem airdrop, e não é afiliado a nenhum projeto de criptomoeda.
