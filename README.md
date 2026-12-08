# Marés & Lendas

Aplicação de RPG de mesa original com fichas de personagem, rolagens e chat em tempo real. O servidor guarda os dados no próprio diretório `data/`; cada jogador recebe uma conta e os campos de inventário e ouro só são enviados ao dono da ficha e ao mestre.

## Requisitos

- Node.js LTS e npm.
- Para enviar a senha do mestre por e-mail: credenciais SMTP válidas.
- Para gerar imagens: uma chave de API da OpenAI configurada somente no servidor.

## Iniciar

1. Abra o PowerShell na pasta `RPG`.
2. Copie `.env.example` para `.env` com `Copy-Item .env.example .env`.
3. Defina `MASTER_PASSWORD` no `.env` com uma senha fixa e aleatória de pelo menos 12 caracteres.
4. Instale as dependências com `npm.cmd install`.
5. Execute `npm.cmd start` e abra o endereço configurado em `PORT` (nesta instalação, `http://localhost:3013`).

Não publique o arquivo `.env`. Ele está no `.gitignore`.

## E-mail da senha mestre

O servidor envia a senha configurada em `MASTER_PASSWORD` para `MASTER_EMAIL` uma única vez, depois que SMTP estiver configurado. Preencha `SMTP_HOST`, `SMTP_PORT`, `SMTP_USER`, `SMTP_PASSWORD`, `MASTER_EMAIL` e, se necessário, `MAIL_FROM`. A senha não é exibida na interface nem escrita nos logs. Se o envio falhar, o servidor informa o erro no terminal e tenta novamente no próximo início.

O endereço informado no pedido parece conter uma vírgula, que normalmente não é aceita em endereços de e-mail. Confirme o endereço correto com o provedor antes de preencher `MASTER_EMAIL`.

## Integrações opcionais

- **Imagens por IA:** configure `OPENAI_API_KEY` e, se desejar, `OPENAI_IMAGE_MODEL`. A chave permanece no servidor.
- **Acesso fora do computador:** hospede o servidor em uma máquina acessível pela tripulação e use HTTPS. O chat e as alterações são transmitidos por Socket.IO.

## Regras implementadas

- O D20 de criação pode ser girado uma vez por conta; cada um dos seis atributos também tem uma rolagem única de 1D20.
- Senhas de conta aceitam no mínimo 5 caracteres; a senha do mestre exige pelo menos 12.
- A opção “Manter conectado neste dispositivo” guarda a sessão localmente, não a senha. Desmarque-a em aparelhos compartilhados.
- D4 e D6 ficam bloqueados até o D20 de criação. Os comandos de chat são `/roll 1d4`, `/roll 1d6` e `/roll 1d20`.
- Cada ficha tem cinco ataques com rolagens de acerto/dano em D20, roleta de tipo de dano e maestria de determinação/percepção em D6.
- A área do mestre exige senha do servidor. Duas tentativas incorretas retornam o jogador ao painel principal e bloqueiam novas tentativas por dez minutos.
- O inventário e a moeda não são incluídos nas fichas públicas da tripulação.

## Testes

Execute `npm.cmd test` para verificar os testes automatizados no PowerShell.
