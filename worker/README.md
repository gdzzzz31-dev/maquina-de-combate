# Servidor do Máquina de Combate

`api.js` roda na Cloudflare (Worker `mdc-api`, endereço https://mdc-api.gdzzzz31.workers.dev) e cuida de:

- **Contas:** usuário e senha. A senha é guardada só como resumo criptográfico (PBKDF2), nunca em texto.
- **Sincronização:** os treinos, sessões, metas e atividades de cada pessoa ficam salvos e iguais em qualquer celular.
- **Ranking:** nome de guerra, patente, missões, volume, km e recordes de quem tem conta.
- **IA:** leitura de fichas por foto e busca de ídolos, com limite por dia (8 por conta, 5 por aparelho sem conta e 20 por rede). O dia vira à meia-noite de Brasília.

Usa armazenamento Durable Objects (consistente na hora) e a IA da própria Cloudflare, tudo no plano grátis.
