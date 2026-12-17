# Como ativar a leitura de fichas por IA

O app chama este servidor (`worker.js`). Ele guarda a chave da IA em segredo e limita o uso:
5 leituras por aparelho por dia e 20 por rede (IP) por dia. O dia vira à meia-noite de Brasília.
Os nomes dos botões nos sites podem mudar um pouco com o tempo.

## 1. Pegar uma chave grátis da IA (Gemini, do Google)
1. Entre em https://aistudio.google.com com uma conta Google.
2. Clique em **Get API key** e depois em **Create API key**.
3. Copie a chave. Não mande essa chave para ninguém.

## 2. Criar o servidor na Cloudflare (grátis)
1. Crie uma conta em https://dash.cloudflare.com.
2. Vá em **Workers & Pages** › **Create** › **Create Worker**, dê o nome `mdc-ia` e clique em **Deploy**.
3. Clique em **Edit code**, apague o código de exemplo, cole todo o conteúdo de `worker.js` e clique em **Deploy**.

## 3. Criar o contador de limites
1. Vá em **Storage & Databases** › **KV** › **Create** e dê o nome `mdc-limites`.
2. Volte no Worker `mdc-ia` › **Settings** › **Bindings** › **Add** › **KV namespace**.
3. Em *Variable name* escreva `LIMITS` e escolha `mdc-limites`. Salve.

## 4. Guardar a chave da IA
1. No Worker `mdc-ia` › **Settings** › **Variables and Secrets** › **Add**.
2. Tipo **Secret**, nome `AI_KEY`, valor: a chave do passo 1. Salve e faça **Deploy** de novo se pedir.

## 5. Ligar no app
Copie o endereço do Worker (algo como `https://mdc-ia.SEU-NOME.workers.dev`) e coloque em
`const AI_URL = '...'` no `index.html`, nos branches `main` e `gh-pages`.

## Ajustes opcionais (Settings › Variables and Secrets, tipo texto)
- `LIMIT_DEVICE`: leituras por aparelho por dia (padrão 5)
- `LIMIT_IP`: leituras por rede por dia (padrão 20)
- `MODEL`: nome do modelo Gemini, se o padrão `gemini-2.5-flash` deixar de existir
- `PROVIDER`: `anthropic` para usar o Claude (aí `AI_KEY` é uma chave da Anthropic, paga por uso)
